defmodule Castmill.Devices.HistoryStore.Validation do
  @moduledoc false
  @minute 60_000
  @keys ~w(at minutes activity metrics start shutdown boot incomplete)

  def valid?(%{"v" => 1, "records" => records} = payload, cutoff, now)
      when is_list(records) and length(records) <= 512 do
    latest = now + 2 * @minute

    valid =
      case records do
        [] ->
          map_size(Map.delete(payload, "sensor_labels")) == 3 and
            timestamp?(payload["through"], cutoff, latest) and
            sensor_labels?(Map.get(payload, "sensor_labels", %{}))

        _ ->
          map_size(payload) == 2 and Enum.all?(records, &record?(&1, cutoff, latest))
      end

    valid and byte_size(Jason.encode!(payload)) <= 32_768
  end

  def valid?(_, _, _), do: false

  defp sensor_labels?(labels) when is_map(labels) and map_size(labels) <= 6 do
    Enum.all?(labels, fn {key, label} ->
      key in ~w(temp0 temp1 temp2 temp3 fan0 fan1) and is_binary(label) and
        byte_size(label) in 1..256 and String.valid?(label) and String.length(label) <= 64 and
        String.trim(label) != "" and not Regex.match?(~r/[\x00-\x1f\x7f]|:\/\//, label)
    end)
  end

  defp sensor_labels?(_), do: false

  defp timestamp?(value, first, last), do: is_integer(value) and value >= first and value <= last

  defp record?(%{"at" => at, "minutes" => width} = r, cutoff, latest)
       when width in [1, 5, 60, 360] and map_size(r) > 2 do
    timestamp?(at, cutoff, latest) and rem(at, @minute) == 0 and
      Enum.all?(Map.keys(r), &(&1 in @keys)) and
      Enum.all?(~w(start shutdown incomplete), &(Map.get(r, &1, true) == true)) and
      (r["incomplete"] != true or at + (width - 1) * @minute <= latest) and
      (not Map.has_key?(r, "boot") or
         (r["start"] == true and timestamp?(r["boot"], 1, at + 2 * @minute))) and
      (not Map.has_key?(r, "activity") or
         (is_binary(r["activity"]) and byte_size(r["activity"]) == width and
            at + (width - 1) * @minute <= latest and
            Regex.match?(~r/\A[pcisut]+\z/, r["activity"]))) and
      (not Map.has_key?(r, "metrics") or
         (width >= 5 and rem(at, width * @minute) == 0 and is_map(r["metrics"]) and
            map_size(r["metrics"]) in 1..12 and Enum.all?(r["metrics"], &metric?(&1, width))))
  end

  defp record?(_, _, _), do: false

  defp metric?({name, [sum, n, lo, hi]}, width)
       when is_number(sum) and is_integer(n) and n >= 1 and n <= width and is_number(lo) and
              is_number(hi) and lo <= hi do
    in_range =
      case name do
        key when key in ~w(cpu memory storage battery wifi) -> lo >= 0 and hi <= 100
        key when key in ~w(temp0 temp1 temp2 temp3) -> lo >= -273.15 and hi <= 1000
        key when key in ~w(fan0 fan1) -> lo >= 0 and hi <= 1_000_000
        "load" -> lo >= 0 and hi <= 100_000
        _ -> false
      end

    # Both reported extrema must occur among the observations.
    in_range and sum >= lo * (n - 1) + hi - 0.000001 and
      sum <= hi * (n - 1) + lo + 0.000001
  end

  defp metric?(_, _), do: false
end
