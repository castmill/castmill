defmodule Castmill.Devices.HistorySchedule do
  @moduledoc "Configured power windows, not a record of timer execution."
  alias Castmill.{Devices, Repo}

  @weekdays ~w(MON TUE WED THU FRI SAT SUN)

  def report(id, zone, offset, mode) do
    device_id = Ecto.UUID.dump!(id)
    fallback = zone in [nil, "UTC", "Etc/UTC", "GMT"]

    Repo.transaction(fn ->
      stored_zone =
        case Repo.query!("SELECT timezone FROM devices WHERE id=$1 FOR UPDATE", [device_id]).rows do
          [[stored]] -> stored
          [] -> nil
        end

      # Legacy players can report UTC even in a named zone. Prefer a matching
      # stored zone so future DST changes still apply to timers and automations.
      candidate = if fallback, do: stored_zone, else: zone

      timezone =
        case is_binary(candidate) && DateTime.shift_zone(DateTime.utc_now(), candidate) do
          {:ok, dt} when dt.utc_offset + dt.std_offset == offset * 60 ->
            candidate

          _ when fallback and rem(offset, 60) == 0 ->
            # Etc/GMT uses the POSIX sign, opposite to the offset east of UTC.
            hours = div(-offset, 60)
            if hours == 0, do: "UTC", else: "Etc/GMT#{if hours > 0, do: "+"}#{hours}"

          _ ->
            nil
        end

      # Only verified named zones should change the automation clock.
      # Invalid named reports leave the previous timer evidence untouched.
      canonical = if fallback, do: stored_zone, else: timezone || stored_zone
      override = if fallback and timezone != stored_zone, do: timezone || ""
      update_timer = fallback or not is_nil(timezone)

      result =
        Repo.query!(
          """
          UPDATE devices SET timezone = $2,
            timer_timezone_override = CASE WHEN $4 THEN $5::text ELSE timer_timezone_override END,
            timer_mode = coalesce($3, timer_mode)
          WHERE id = $1 AND (timezone IS DISTINCT FROM $2
            OR ($4 AND timer_timezone_override IS DISTINCT FROM $5)
            OR ($3::text IS NOT NULL AND timer_mode IS DISTINCT FROM $3))
          """,
          [device_id, canonical, mode, update_timer, override]
        )

      stored_zone != canonical and result.num_rows == 1
    end)
  end

  def prune do
    Repo.query!("""
    DELETE FROM device_schedule_history h
    WHERE EXISTS (
      SELECT 1 FROM device_schedule_history newer
      WHERE newer.device_id = h.device_id AND newer.id > h.id
        AND newer.effective_ms <= extract(epoch FROM now() - interval '30 days') * 1000
    )
    """)

    :ok
  end

  def read(device_id, from, to) do
    result =
      Repo.query!(
        """
        SELECT effective_ms, timezone, schedule, timer_mode FROM device_schedule_history
        WHERE device_id = $1 AND effective_ms < $2
        ORDER BY effective_ms, id
        """,
        [Ecto.UUID.dump!(device_id), to]
      )

    expand(result.rows, from, to)
  end

  def expand(versions, from, to) do
    (versions ++ [[to, nil, nil, nil]])
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.flat_map(fn
      [[start, zone, schedule, mode], [stop, _, _, _]]
      when stop > from and stop > start and start < to ->
        a = max(start, from)
        b = min(stop, to)

        case schedule do
          empty when empty in [nil, %{"entries" => []}] ->
            [%{from: a, to: b, on: true, always: true}]

          %{"entries" => [_ | _] = entries} when is_binary(zone) ->
            windows(entries, zone, mode, a, b)
            |> Enum.map(&Map.put(&1, :mode, mode))

          _ ->
            []
        end

      _ ->
        []
    end)
  end

  # Software timers follow whichever resolved ON/OFF event happened last (OFF
  # wins ties), so a skipped hour can reorder them instead of emptying a window.
  defp windows(entries, zone, "software" = mode, from, to) do
    with {:ok, first} <- DateTime.shift_zone(DateTime.from_unix!(from, :millisecond), zone),
         {:ok, last} <- DateTime.shift_zone(DateTime.from_unix!(to, :millisecond), zone) do
      timers =
        entries
        |> Enum.filter(
          &match?(%{"days" => d, "startHour" => _, "endHour" => _} when is_list(d), &1)
        )
        |> Devices.schedule_to_timers()

      # A weekly event preceding the range decides its initial state.
      events =
        for date <- Date.range(Date.add(DateTime.to_date(first), -8), DateTime.to_date(last)),
            {list, on} <- [{timers.on, true}, {timers.off, false}],
            %{hours: h, minutes: m, weekDays: days} <- list,
            Enum.at(@weekdays, Date.day_of_week(date) - 1) in days,
            at = boundary(date, h, m, zone, mode, :start),
            is_integer(at) and at < to,
            do: {at, on}

      {cursor, on, acc} =
        events
        |> Enum.sort_by(fn {at, on} -> {at, not on} end)
        |> Enum.reduce({from, true, []}, fn {at, next}, {cursor, on, acc} ->
          {max(cursor, at), next, segment(acc, cursor, at, on)}
        end)

      segment(acc, cursor, to, on) |> Enum.reverse()
    else
      _ -> []
    end
  end

  defp windows(entries, zone, mode, from, to) do
    with {:ok, first} <- DateTime.shift_zone(DateTime.from_unix!(from, :millisecond), zone),
         {:ok, last} <- DateTime.shift_zone(DateTime.from_unix!(to, :millisecond), zone) do
      spans =
        for date <- Date.range(DateTime.to_date(first), DateTime.to_date(last)),
            %{"days" => days, "startHour" => h1, "endHour" => h2} = e <- entries,
            is_list(days) and (Date.day_of_week(date) - 1) in days,
            a = boundary(date, h1, e["startMinute"] || 0, zone, mode, :start),
            b = boundary(date, h2, e["endMinute"] || 0, zone, mode, :stop),
            is_integer(a) and is_integer(b) and a < b,
            b > from and a < to,
            do: {max(a, from), min(b, to)}

      {cursor, acc} =
        spans
        |> Enum.sort()
        |> Enum.reduce({from, []}, fn {a, b}, {cursor, acc} ->
          acc = segment(acc, cursor, a, false)
          {max(cursor, b), segment(acc, max(a, cursor), b, true)}
        end)

      segment(acc, cursor, to, false) |> Enum.reverse()
    else
      _ -> []
    end
  end

  defp segment(acc, a, b, _) when a >= b, do: acc
  defp segment([%{on: on, to: a} = head | tail], a, b, on), do: [%{head | to: b} | tail]
  defp segment(acc, a, b, on), do: [%{from: a, to: b, on: on} | acc]

  defp boundary(date, 24, _, zone, mode, side),
    do: boundary(Date.add(date, 1), 0, 0, zone, mode, side)

  defp boundary(date, h, m, zone, mode, side) when h in 0..23 and m in 0..59 do
    time = Time.new!(h, m, 0)

    case DateTime.new(date, time, zone) do
      {:ok, dt} ->
        dt

      {:ambiguous, first, last} ->
        if mode == "software" or side == :start, do: first, else: last

      {:gap, before, _} when mode == "software" ->
        # JS Date.setHours uses the pre-transition offset throughout the gap.
        DateTime.add(DateTime.new!(date, time), -(before.utc_offset + before.std_offset))

      {:gap, _, next} ->
        next
    end
    |> DateTime.to_unix(:millisecond)
  end

  defp boundary(_, _, _, _, _, _), do: nil
end
