defmodule Castmill.Devices.HistoryTest do
  use Castmill.DataCase, async: true

  alias Castmill.Devices.{History, HistorySchedule, HistoryStore}
  alias Castmill.Devices
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  @minute 60_000

  test "last contact is independent of chart range and excludes expired days" do
    org = organization_fixture(%{network_id: network_fixture().id})
    device = device_fixture(%{organization_id: org.id})
    now = div(System.system_time(:millisecond), @minute) * @minute
    last = now - 36 * 60 * @minute
    assert :ok = HistoryStore.contact(device.id, now - 31 * 24 * 60 * @minute)
    no_contact = History.read(device, "24h")
    assert no_contact.lastContact == nil
    assert [%{state: "unknown", connected: nil}] = no_contact.activity

    assert :ok = HistoryStore.contact(device.id, last - @minute)
    assert :ok = HistoryStore.contact(device.id, last)
    for range <- ["24h", "7d", "30d"], do: assert(History.read(device, range).lastContact == last)

    history = History.read(device, "24h")
    assert [%{state: "disconnected", connected: false, from: from, to: to}] = history.activity
    assert from == history.from
    assert to == history.to
  end

  test "an earlier retained contact does not override synced gaps or observed playback" do
    data = %{
      contacts: [],
      records: [%{"at" => 2 * @minute, "activity" => "c"}],
      through: 3 * @minute
    }

    assert [
             %{state: "unknown", connected: false},
             %{state: "offline_cached", connected: false},
             %{state: "disconnected", connected: false}
           ] = History.activity(data, [], @minute, 5 * @minute, 0)
  end

  test "actual timer standby is distinct from both connectivity and scheduled intent" do
    data = %{contacts: [0], records: [%{"at" => 0, "activity" => "tt"}], through: nil}

    assert [%{state: "off", connected: true}, %{state: "off", connected: false}] =
             History.activity(data, [], 0, 2 * @minute)
  end

  test "old devices have no inferred playback; late evidence fills disconnected minutes" do
    data = %{contacts: [@minute, 5 * @minute], records: [], through: nil}

    states = fn data ->
      History.activity(data, [], 0, 6 * @minute) |> Enum.map(& &1.state)
    end

    assert states.(data) == ~w(unknown online disconnected online)
    records = [%{"at" => @minute, "activity" => "pccsi"}]

    assert states.(%{data | records: records}) ==
             ~w(unknown playing offline_cached offline_stalled idle)
  end

  test "contact preserves observed playback independently of connectivity" do
    data = %{
      contacts: [0, @minute, 2 * @minute],
      records: [%{"at" => 0, "activity" => "cis"}],
      through: nil
    }

    assert [
             %{state: "playing", connected: true},
             %{state: "idle", connected: true},
             %{state: "stalled", connected: true}
           ] =
             History.activity(data, [], 0, 3 * @minute)
  end

  test "estimated downtime needs a synced clean boundary, not just schedule or reboot" do
    stop = 10 * @minute
    schedule = [%{from: @minute, to: stop, on: false}]
    start = %{"at" => stop, "start" => true, "boot" => stop}
    before = %{"at" => 0, "activity" => "p"}
    data = %{contacts: [0, stop], through: stop, records: [before, start]}
    gap = fn data, schedule -> Enum.at(History.activity(data, schedule, 0, stop + @minute), 1) end
    assert %{state: "likely_off", reason: "scheduled_restart"} = gap.(data, schedule)
    assert gap.(data, [Map.put(hd(schedule), :mode, "software")]).state == "unknown"

    no_hardware = %{
      data
      | records: [Map.put(before, "shutdown", true), Map.delete(start, "boot")]
    }

    assert gap.(no_hardware, schedule).state == "likely_off"
    assert gap.(%{no_hardware | contacts: [stop]}, schedule).state == "likely_off"
    assert gap.(no_hardware, []).state == "unknown"
    assert gap.(data, []).state == "unknown"
    assert gap.(%{data | through: nil}, schedule).state == "disconnected"

    assert gap.(%{data | records: [before, %{start | "boot" => 0}]}, schedule).state ==
             "unknown"

    assert gap.(%{data | records: [before, Map.put(start, "incomplete", true)]}, schedule).state ==
             "unknown"

    assert gap.(%{data | records: [Map.put(before, "shutdown", true), start]}, []).reason ==
             "shutdown"
  end

  test "trend aggregation weights samples and preserves zero, extrema and gaps" do
    records = [
      %{"at" => 0, "minutes" => 5, "metrics" => %{"cpu" => [0, 1, 0, 0]}},
      %{"at" => 5 * @minute, "minutes" => 5, "metrics" => %{"cpu" => [60, 2, 10, 50]}},
      %{"at" => 120 * @minute, "minutes" => 60, "metrics" => %{"cpu" => [9, 1, 9, 9]}}
    ]

    assert %{"cpu" => [%{at: 0, avg: 20.0, count: 3, min: 0, max: 50}, %{avg: 9.0}]} =
             History.trends(records, 0, 180 * @minute, 60)
  end

  test "historical windows follow local DST, versions, removal and midnight" do
    from = DateTime.to_unix(~U[2026-03-28 23:00:00Z], :millisecond)
    hour = 60 * @minute
    entry = %{"days" => [6], "startHour" => 1, "endHour" => 24}

    versions = [
      [from, "Europe/Stockholm", %{"entries" => [entry]}, "software"],
      [from + 24 * hour, "UTC", %{"entries" => []}, nil]
    ]

    assert [
             %{on: false, mode: "software"},
             %{on: true, from: a, to: b},
             %{on: false, to: c},
             %{always: true, on: true, from: c}
           ] =
             HistorySchedule.expand(versions, from, from + 25 * hour)

    assert a == from + hour
    assert b == from + 23 * hour
    assert c == from + 24 * hour

    assert [] ==
             HistorySchedule.expand(
               [[from, "invalid", %{"entries" => [entry]}, nil]],
               from,
               from + hour
             )
  end

  test "software timers shift skipped times by the gap while hardware starts at the gap end" do
    from = DateTime.to_unix(~U[2026-03-29 00:00:00Z], :millisecond)
    entry = %{"days" => [6], "startHour" => 2, "startMinute" => 30, "endHour" => 4}

    for {mode, minutes} <- [{"software", 90}, {"hardware", 60}] do
      versions = [[from, "Europe/Stockholm", %{"entries" => [entry]}, mode]]
      start = from + minutes * @minute
      stop = from + 120 * @minute

      assert [%{on: false, to: ^start}, %{on: true, from: ^start, to: ^stop}] =
               HistorySchedule.expand(versions, from, stop)
    end
  end

  test "software windows collapsed by a skipped hour follow the latest resolved event" do
    from = DateTime.to_unix(~U[2026-03-29 00:00:00Z], :millisecond)
    to = from + 120 * @minute
    on_at = from + 90 * @minute

    entry = %{
      "days" => [6],
      "startHour" => 2,
      "startMinute" => 30,
      "endHour" => 3,
      "endMinute" => 0
    }

    versions = [[from, "Europe/Stockholm", %{"entries" => [entry]}, "software"]]

    assert [%{on: false, from: ^from, to: ^on_at}, %{on: true, from: ^on_at, to: ^to}] =
             HistorySchedule.expand(versions, from, to)

    # The preceding ON event still applies to a range starting after it.
    later = on_at + @minute

    assert [%{on: true, from: ^later, to: ^to}] = HistorySchedule.expand(versions, later, to)
  end

  test "software timers stop on the first repeated time while hardware spans both" do
    from = DateTime.to_unix(~U[2026-10-25 00:00:00Z], :millisecond)
    entry = %{"days" => [6], "startHour" => 1, "endHour" => 2, "endMinute" => 30}

    for {mode, minutes} <- [{"software", 30}, {"hardware", 90}] do
      versions = [[from, "Europe/Stockholm", %{"entries" => [entry]}, mode]]
      stop = from + minutes * @minute

      assert [%{on: true, to: ^stop}, %{on: false, from: ^stop}] =
               HistorySchedule.expand(versions, from, from + 120 * @minute)
    end
  end

  test "placeholder reports preserve matching named zones and update the timer mode" do
    org = organization_fixture(%{network_id: network_fixture().id})

    for zone <- ["Asia/Kolkata", "Europe/Stockholm", "Europe/London"] do
      device = device_fixture(%{organization_id: org.id, timezone: zone})
      local = DateTime.shift_zone!(DateTime.utc_now(), zone)
      offset = div(local.utc_offset + local.std_offset, 60)

      for placeholder <- [nil, "UTC", "GMT", "Etc/UTC"] do
        HistorySchedule.report(device.id, placeholder, offset, "software")
        assert %{timezone: ^zone, timer_mode: "software"} = Repo.reload!(device)
      end
    end
  end

  test "conflicting offsets affect timer history but not the automation clock" do
    org = organization_fixture(%{network_id: network_fixture().id})
    device = device_fixture(%{organization_id: org.id, timezone: "Europe/Stockholm"})
    assert {:ok, false} = HistorySchedule.report(device.id, "UTC", -60, "software")
    entry = %{"days" => [0], "startHour" => 12, "endHour" => 15}
    {:ok, _} = Devices.set_device_schedule(device.id, [entry])
    saved = Repo.reload!(device)
    assert saved.timezone == "Europe/Stockholm"
    assert History.read(saved, "24h").timezone == "Etc/GMT+1"

    assert [["Etc/GMT+1"]] =
             Repo.query!(
               "SELECT timezone FROM device_schedule_history WHERE device_id=$1 ORDER BY id DESC LIMIT 1",
               [Ecto.UUID.dump!(device.id)]
             ).rows

    assert {:ok, false} = HistorySchedule.report(device.id, nil, 330, "software")
    assert Repo.reload!(device).timezone == "Europe/Stockholm"
    assert History.read(Repo.reload!(device), "24h").timezone == ""
    {:ok, _} = Devices.update_device(saved, %{timezone: "Asia/Kolkata"})
    assert History.read(Repo.reload!(device), "24h").timezone == "Asia/Kolkata"
  end

  test "a fractional offset contradicting UTC marks configured windows unknown until a valid report" do
    org = organization_fixture(%{network_id: network_fixture().id})
    device = device_fixture(%{organization_id: org.id, timezone: "UTC"})
    entry = %{"days" => [0], "startHour" => 12, "endHour" => 15}
    {:ok, _} = Devices.set_device_schedule(device.id, [entry])
    HistorySchedule.report(device.id, "UTC", 330, "software")

    assert %{timezone: "UTC", timer_timezone_override: "", timer_mode: "software"} =
             Repo.reload!(device)

    future = System.system_time(:millisecond) + @minute
    assert HistorySchedule.read(device.id, future, future + @minute) == []

    HistorySchedule.report(device.id, "Asia/Kolkata", 330, nil)
    HistorySchedule.report(device.id, "invalid", 330, "hardware")

    assert %{timezone: "Asia/Kolkata", timer_timezone_override: nil, timer_mode: "hardware"} =
             Repo.reload!(device)

    assert [%{mode: "hardware"} | _] = HistorySchedule.read(device.id, future, future + @minute)
  end

  test "schedule and zone revisions are captured atomically and pruned with a baseline" do
    org = organization_fixture(%{network_id: network_fixture().id})
    device = device_fixture(%{organization_id: org.id})
    entry = %{"days" => [0], "startHour" => 12, "endHour" => 15}
    {:ok, saved} = Devices.set_device_schedule(device.id, [entry])
    {:ok, _} = Devices.update_device(saved, %{timezone: "UTC"})
    {:ok, _} = Devices.set_device_schedule(device.id, [])
    id = Ecto.UUID.dump!(device.id)
    sql = "SELECT timezone, schedule FROM device_schedule_history WHERE device_id=$1 ORDER BY id"

    assert [
             [_, nil],
             [_, %{"entries" => [^entry]}],
             ["UTC", %{"entries" => [^entry]}],
             ["UTC", %{"entries" => []}]
           ] =
             Repo.query!(sql, [id]).rows

    # Frequent edits must not evict revisions that are still within retention.
    for n <- 1..600 do
      Repo.query!("UPDATE devices SET timezone=$2 WHERE id=$1", [id, "zone-#{n}"])
    end

    assert length(Repo.query!(sql, [id]).rows) == 604
    Repo.query!("UPDATE devices SET timezone='UTC' WHERE id=$1", [id])

    Repo.query!("UPDATE device_schedule_history SET effective_ms=0 WHERE device_id=$1", [id])
    assert :ok = HistorySchedule.prune()
    assert [["UTC", %{"entries" => []}]] = Repo.query!(sql, [id]).rows
  end
end
