defmodule Castmill.Devices.HistoryStoreTest do
  use Castmill.DataCase

  alias Castmill.Devices.HistoryStore
  alias Castmill.Workers.DeviceHistoryMaintenance
  import Castmill.DevicesFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  @minute 60_000
  @hour 60 * @minute
  @day 24 * @hour

  setup do
    org = organization_fixture(%{network_id: network_fixture().id})
    device = device_fixture(%{organization_id: org.id})
    now = System.system_time(:millisecond)
    %{device: device, id: device.id, day: now - rem(now, @day) - @day, now: now}
  end

  defp send_records(id, records), do: HistoryStore.ingest(id, %{"v" => 1, "records" => records})
  defp sync(id, at), do: HistoryStore.ingest(id, %{"v" => 1, "records" => [], "through" => at})

  defp metric(at, width, stats),
    do: %{"at" => at, "minutes" => width, "metrics" => %{"cpu" => stats}}

  @tag capture_log: true
  test "history scheduling retries database failures and periodically rechecks after recovery" do
    for failure <- [
          fn -> {:error, :unavailable} end,
          fn -> exit(:timeout) end,
          fn -> raise "offline" end
        ] do
      assert {:noreply, ^failure, 60_000} =
               DeviceHistoryMaintenance.handle_info(:timeout, failure)
    end

    register = &DeviceHistoryMaintenance.ensure_scheduled/0

    assert {:noreply, ^register, 900_000} =
             DeviceHistoryMaintenance.handle_info(:timeout, register)
  end

  test "unions server minutes across midnight independently of device states and late markers", %{
    id: id,
    day: day
  } do
    at = day - 2 * @minute

    for t <- [at, day + 7 * @minute, day + @minute, day, day + 1, at + 10_000] do
      assert :ok = HistoryStore.contact(id, t)
    end

    r = %{"at" => at, "minutes" => 5, "activity" => "pcisu", "start" => true, "boot" => at}
    assert :ok = send_records(id, [r, r])

    assert :ok =
             send_records(id, [
               %{"at" => at, "minutes" => 1, "activity" => "u", "shutdown" => true}
             ])

    assert :ok = send_records(id, [%{"at" => day, "minutes" => 5, "incomplete" => true}])

    assert :ok =
             send_records(id, [%{"at" => day + 3 * @minute, "minutes" => 1, "activity" => "t"}])

    data = HistoryStore.read(id, at + 6 * @hour, day + 7 * @minute)
    assert data.contacts == [at, day, day + @minute]
    assert data.through == nil
    assert [%{"start" => true, "boot" => ^at, "shutdown" => true} | _] = data.records
    assert Enum.map_join(data.records, & &1["activity"]) == "pcisut"
    assert Enum.count(data.records, & &1["incomplete"]) == 5
    assert :ok = sync(id, day)
    assert :ok = sync(id, at)
    assert HistoryStore.read(id, day, day + @hour).through == day
  end

  test "retains bounded sensor names across older clients and late syncs", %{
    device: device,
    id: id,
    day: day
  } do
    labels = %{"temp0" => "soc-thermal", "temp1" => "gpu-thermal", "fan0" => "Chassis"}
    batch = %{"v" => 1, "records" => [], "through" => day, "sensor_labels" => labels}
    assert :ok = HistoryStore.ingest(id, batch)
    assert :ok = sync(id, day + @minute)
    assert :ok = HistoryStore.ingest(id, %{batch | "sensor_labels" => %{"temp0" => "old"}})
    assert Castmill.Devices.History.read(device, "7d").sensorLabels == labels

    for invalid <- [
          nil,
          [],
          %{"cpu" => "CPU"},
          %{"temp4" => "extra"},
          %{"temp0" => String.duplicate("x", 65)},
          %{"temp0" => "bad\0name"}
        ] do
      assert {:error, :invalid} = HistoryStore.ingest(id, %{batch | "sensor_labels" => invalid})
    end
  end

  test "rejects malformed or oversized uploads atomically", %{id: id, day: day, now: now} do
    valid = metric(day, 5, [0, 1, 0, 0])

    invalid = [
      nil,
      %{},
      Map.put(valid, "device_id", id),
      Map.put(valid, "activity", "ppppX"),
      Map.put(valid, "activity", "p"),
      Map.put(valid, "start", false),
      Map.put(valid, "boot", day),
      Map.put(valid, "boot", now),
      Map.put(valid, "at", now + @hour),
      Map.put(valid, "at", day - 31 * @day),
      Map.put(valid, "at", day + @minute),
      Map.put(valid, "metrics", %{"fan2" => [0, 1, 0, 0]}),
      metric(day, 5, [200, 1, 100, 200]),
      metric(day, 5, [0, 0, 0, 0]),
      metric(day, 5, [100, 1, 0, 10]),
      metric(day, 5, [1, 2]),
      metric(day, 1, [1, 1, 1, 1]),
      metric(day, 7, [1, 1, 1, 1])
    ]

    for r <- invalid, do: assert({:error, :invalid} = send_records(id, [valid, r]))
    oversized = List.duplicate(Map.put(valid, "activity", "ppppp"), 512)
    assert {:error, :invalid} = send_records(id, oversized)
    assert {:error, :invalid} = send_records(id, [])
    assert {:error, :invalid} = sync(id, now + @hour)
    assert {:error, :invalid} = HistoryStore.ingest(id, %{"v" => 2, "records" => [valid]})
    assert HistoryStore.read(id, day, now).records == []
  end

  test "replays and coarse backfill never duplicate finer per-sensor coverage", %{
    id: id,
    day: day,
    now: now
  } do
    coarse = put_in(metric(day, 360, [30, 2, 10, 20]), ["metrics", "temp0"], [-3, 1, -3, -3])
    fine = metric(day + @hour, 5, [0, 1, 0, 0])
    assert :ok = send_records(id, [coarse])
    assert :ok = send_records(id, [fine, fine])
    assert :ok = send_records(id, [coarse, fine])

    assert HistoryStore.read(id, day, now).records == [
             update_in(coarse["metrics"], &Map.delete(&1, "cpu")),
             fine
           ]

    assert {:ok, job} = DeviceHistoryMaintenance.ensure_scheduled()
    assert :ok = DeviceHistoryMaintenance.process(job)
    assert length(HistoryStore.read(id, day, now).records) == 2
  end

  test "compaction preserves weights and extrema across late and replayed slots", %{
    id: id,
    day: day,
    now: now
  } do
    at = day - 3 * @day + 5 * @hour
    a = metric(at, 5, [12, 2, 5, 7])
    b = metric(at + 55 * @minute, 5, [0, 1, 0, 0])
    late = metric(at + 5 * @minute, 5, [9, 1, 9, 9])
    assert :ok = send_records(id, [a, b])
    HistoryStore.maintain()
    assert HistoryStore.read(id, at, now).records == [metric(at, 60, [12, 3, 0, 7])]
    assert :ok = send_records(id, [a, b, late])
    HistoryStore.maintain()
    assert :ok = send_records(id, [a, b, late])
    assert HistoryStore.read(id, at, now).records == [metric(at, 60, [21, 4, 0, 9])]
    assert :ok = sync(id, at)
    assert :ok = HistoryStore.contact(id, at)
    assert :ok = HistoryStore.contact(id, now - 31 * @day)
    assert HistoryStore.read(id, now - 31 * @day, now).contacts == [at]
    HistoryStore.maintain(now + 31 * @day)

    assert HistoryStore.read(id, at, now) == %{
             records: [],
             contacts: [],
             through: nil,
             sensor_labels: %{}
           }
  end

  test "device deletion cascades to contacts, metrics and watermark", %{
    id: id,
    day: day,
    device: device,
    now: now
  } do
    assert :ok = HistoryStore.contact(id, day)
    assert :ok = send_records(id, [metric(day, 5, [10, 1, 10, 10])])
    assert :ok = sync(id, day)
    Repo.delete!(device)

    assert HistoryStore.read(id, day, now) == %{
             records: [],
             contacts: [],
             through: nil,
             sensor_labels: %{}
           }

    assert {:error, :retry} = send_records(id, [metric(day, 5, [10, 1, 10, 10])])
  end
end
