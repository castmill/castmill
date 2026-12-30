defmodule Castmill.Devices.History do
  @moduledoc "Combines server contact with delayed device observations, never schedule alone."
  alias Castmill.Devices.{HistorySchedule, HistoryStore}

  @minute 60_000
  @day 1440 * @minute
  @days %{"24h" => 1, "7d" => 7, "30d" => 30}
  @offline %{
    ?c => "offline_cached",
    ?p => "offline_playing",
    ?i => "offline_idle",
    ?s => "offline_stalled"
  }

  def read(device, range) do
    now = System.system_time(:millisecond)
    from = now - Map.fetch!(@days, range) * @day
    data = HistoryStore.read(device.id, from, now)
    schedule = HistorySchedule.read(device.id, from, now)
    last_contact = List.last(data.contacts) || HistoryStore.last_contact(device.id, now)

    # The first heartbeat in the current minute may still be due.
    data =
      if device.online && device.last_online &&
           DateTime.to_unix(device.last_online, :millisecond) > now - @minute do
        %{data | contacts: [floor_time(now, 1) | data.contacts]}
      else
        data
      end

    %{
      from: from,
      to: now,
      timezone: device.timer_timezone_override || device.timezone || "",
      timerMode: device.timer_mode,
      alwaysOn: device.schedule in [nil, %{"entries" => []}],
      through: data.through,
      sensorLabels: data.sensor_labels,
      lastContact: last_contact,
      connectionOnly: is_nil(data.through) and data.records == [],
      activity: activity(data, schedule, from, now, last_contact),
      schedule: schedule,
      trends: trends(data.records, from, now, if(range == "24h", do: 5, else: 60))
    }
  end

  def trends(records, from, to, resolution) do
    for %{"at" => at, "minutes" => width, "metrics" => metrics} <- records,
        at >= from and at < to,
        {key, [sum, count, low, high]} <- metrics,
        count > 0,
        reduce: %{} do
      acc ->
        minutes = max(width, resolution)
        bucket = floor_time(at, minutes)
        point = {sum, count, low, high}

        Map.update(acc, {key, bucket, minutes}, point, fn {s, n, l, h} ->
          {s + sum, n + count, min(l, low), max(h, high)}
        end)
    end
    |> Enum.group_by(
      fn {{key, _, _}, _} -> key end,
      fn {{_, at, minutes}, {sum, count, low, high}} ->
        %{at: at, minutes: minutes, avg: sum / count, count: count, min: low, max: high}
      end
    )
    |> Map.new(fn {key, points} -> {key, Enum.sort_by(points, & &1.at)} end)
  end

  def activity(data, schedule, from, to, last_contact \\ nil) do
    contacts = MapSet.new(data.contacts)
    {samples, markers} = index_records(data.records)
    # The whole preceding session may have run from cache before the first join.
    first_contact = min(last_contact || to, Enum.min(data.contacts, fn -> to end))

    first =
      Enum.reduce(samples, first_contact, fn {at, _}, acc ->
        min(at, acc)
      end)

    floor_time(from, 1)..(to - 1)//@minute
    |> Enum.reduce([], fn at, acc ->
      connected = if at >= first, do: MapSet.member?(contacts, at)

      state =
        cond do
          samples[at] == ?t -> "off"
          connected && samples[at] in [?p, ?c] -> "playing"
          connected && samples[at] == ?i -> "idle"
          connected && samples[at] == ?s -> "stalled"
          connected -> "online"
          samples[at] -> Map.get(@offline, samples[at], "unknown")
          at >= first -> "disconnected"
          true -> "unknown"
        end

      case acc do
        [%{state: ^state, connected: ^connected} = head | tail] ->
          [%{head | to: min(at + @minute, to)} | tail]

        _ ->
          [
            %{from: max(at, from), to: min(at + @minute, to), state: state, connected: connected}
            | acc
          ]
      end
    end)
    |> Enum.reverse()
    |> Enum.flat_map(fn span ->
      case estimate(span, markers, data.through, schedule, samples) do
        %{state: "disconnected", from: a, to: b}
        when is_integer(data.through) and a < data.through ->
          unknown = %{span | state: "unknown", to: min(b, data.through)}
          if b > data.through, do: [unknown, %{span | from: data.through}], else: [unknown]

        result ->
          [result]
      end
    end)
  end

  defp index_records(records) do
    Enum.reduce(records, {%{}, %{}}, fn %{"at" => at} = record, {samples, markers} ->
      markers =
        if record["start"] || record["shutdown"] || record["incomplete"] || record["boot"] do
          Map.update(markers, at, record, &Map.merge(&1, record))
        else
          markers
        end

      samples =
        (record["activity"] || "")
        |> :binary.bin_to_list()
        |> Enum.with_index()
        |> Enum.reduce(samples, fn {code, offset}, acc ->
          Map.put(acc, at + offset * @minute, code)
        end)

      {samples, markers}
    end)
  end

  # Both ends must be observed. A reboot near the end alone says nothing
  # about when the device lost power, and a missing upload is not a shutdown.
  defp estimate(
         %{state: "disconnected", from: a, to: b} = span,
         markers,
         through,
         schedule,
         samples
       )
       when is_integer(through) and through >= b and b - a >= 5 * @minute do
    before = markers[a - @minute] || %{}
    after_gap = markers[b] || %{}
    boot = after_gap["boot"]

    cond do
      after_gap["start"] != true or (is_integer(boot) and abs(b - boot) > 2 * @minute) ->
        span

      Enum.any?((a - @minute)..b//@minute, fn at ->
        samples[at] == ?u or get_in(markers, [at, "incomplete"]) == true
      end) ->
        span

      before["shutdown"] == true and is_integer(boot) ->
        %{span | state: "likely_off"} |> Map.put(:reason, "shutdown")

      (is_integer(boot) or before["shutdown"] == true) && samples[a - @minute] &&
          Enum.any?(schedule, fn window ->
            not window.on and window[:mode] != "software" and abs(window.from - a) <= 2 * @minute and
                abs(window.to - b) <= 2 * @minute
          end) ->
        %{span | state: "likely_off"} |> Map.put(:reason, "scheduled_restart")

      true ->
        span
    end
  end

  defp estimate(span, _, _, _, _), do: span

  defp floor_time(at, minutes), do: at - rem(at, minutes * @minute)
end
