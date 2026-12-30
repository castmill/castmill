defmodule Castmill.Devices.HistoryStore.Metrics do
  @moduledoc false
  import Bitwise
  alias Castmill.Repo

  @minute 60_000
  @hour 60 * @minute
  @block 6 * @hour

  # Each sensor has independent coverage. Compare the whole six-hour window
  # so a coarse offline upload and a finer retry cannot both count a sample.
  def store(id, records) do
    incoming =
      for %{"metrics" => metrics, "at" => at, "minutes" => width} <- records,
          {key, values} <- metrics do
        {key, [at, width, values, nil]}
      end

    if incoming != [] do
      hours =
        incoming
        |> Enum.map(fn {_, [at | _]} -> at - rem(at, @block) end)
        |> Enum.uniq()
        |> Enum.flat_map(fn base -> for i <- 0..5, do: base + i * @hour end)

      rows =
        Repo.query!(
          """
          SELECT hour_ms, samples FROM device_history_hours
          WHERE device_id = $1 AND hour_ms = ANY($2::bigint[]) ORDER BY hour_ms FOR UPDATE
          """,
          [id, hours]
        ).rows

      previous = Map.new(rows, fn [hour, samples] -> {hour, unpack(samples)} end)

      existing =
        for {_, samples} <- previous, {key, points} <- samples, point <- points, do: {key, point}

      updated =
        (existing ++ incoming)
        |> Enum.group_by(fn {key, [at | _]} -> {key, at - rem(at, @block)} end, &elem(&1, 1))
        |> Enum.flat_map(fn {{key, _}, points} -> for p <- reconcile(points), do: {key, p} end)
        |> Enum.group_by(fn {_, [at | _]} -> at - rem(at, @hour) end)
        |> Map.new(fn {hour, entries} ->
          {hour, Enum.group_by(entries, &elem(&1, 0), &elem(&1, 1))}
        end)

      removed = Map.keys(previous) -- Map.keys(updated)

      if removed != [] do
        Repo.query!(
          "DELETE FROM device_history_hours WHERE device_id=$1 AND hour_ms=ANY($2::bigint[])",
          [id, removed]
        )
      end

      changed =
        for {hour, samples} <- updated, previous[hour] != samples, do: row(id, hour, samples)

      save(changed)
    end
  end

  defp row(id, hour, samples) do
    detailed =
      Enum.any?(samples, fn {_, points} ->
        Enum.any?(points, fn [_, width | _] -> width < 60 end)
      end)

    %{
      device_id: id,
      hour_ms: hour,
      samples: :erlang.term_to_binary(samples, compressed: 1),
      detailed: detailed
    }
  end

  # Only the server's bounded, validated per-hour maps are serialized.
  defp unpack(bytes), do: :erlang.binary_to_term(bytes, [:safe])

  defp save(rows) do
    Repo.insert_all("device_history_hours", rows,
      conflict_target: [:device_id, :hour_ms],
      on_conflict: {:replace, [:samples, :detailed]}
    )
  end

  # A locally compacted hour keeps its original coverage mask, allowing
  # late, disjoint slots to be added without adding a replay twice.
  defp reconcile(points) do
    points
    |> Enum.sort_by(fn [at, width, [_, n | _], mask] ->
      {if(mask, do: 0, else: width), at, -n}
    end)
    |> Enum.reduce({[], 0}, fn point, {kept, used} = acc ->
      bits = coverage(point)
      if (used &&& bits) == 0, do: {[point | kept], used ||| bits}, else: acc
    end)
    |> elem(0)
    |> Enum.sort()
  end

  defp coverage([at, width, _, mask]) do
    (mask || (1 <<< width) - 1) <<< div(rem(at, @block), @minute)
  end

  def decode(rows, first, last) do
    points =
      for [samples] <- rows,
          {key, values} <- unpack(samples),
          [at, width, stats, _] <- values,
          at >= first and at < last do
        {{at, width}, {key, stats}}
      end

    points
    |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
    |> Enum.map(fn {{at, width}, entries} ->
      %{"at" => at, "minutes" => width, "metrics" => Map.new(entries)}
    end)
  end

  def compact_batch(cutoff) do
    {:ok, count} =
      Repo.transaction(fn ->
        rows =
          Repo.query!(
            """
            SELECT device_id, hour_ms, samples FROM device_history_hours
            WHERE detailed AND hour_ms <= $1 ORDER BY hour_ms LIMIT 200 FOR UPDATE SKIP LOCKED
            """,
            [cutoff - @hour]
          ).rows

        changed =
          for [id, hour, samples] <- rows do
            compacted =
              Map.new(unpack(samples), fn {key, points} -> {key, compact(hour, points)} end)

            row(id, hour, compacted)
          end

        save(changed)
        length(rows)
      end)

    count
  end

  defp compact(_, [[_, width | _]] = points) when width >= 60, do: points

  defp compact(hour, points) do
    {stats, mask} =
      Enum.reduce(points, {nil, 0}, fn [_, _, values, _] = point, {stats, mask} ->
        {combine(stats, values), mask ||| coverage(point)}
      end)

    [[hour, 60, stats, mask >>> div(rem(hour, @block), @minute)]]
  end

  defp combine(nil, values), do: values
  defp combine([sum, n, lo, hi], [s, c, l, h]), do: [sum + s, n + c, min(lo, l), max(hi, h)]
end
