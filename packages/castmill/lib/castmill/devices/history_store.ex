defmodule Castmill.Devices.HistoryStore do
  @moduledoc """
  Thirty days of device-scoped history. UTC timestamps are epoch milliseconds.
  Contacts are server observations, never inferred from a device upload.
  """
  import Bitwise
  alias Castmill.Devices.HistoryStore.{Metrics, Validation}
  alias Castmill.Repo

  @minute 60_000
  @hour 60 * @minute
  @day 24 * @hour
  @retention 30 * @day
  @states %{?u => 1, ?s => 2, ?i => 3, ?p => 4, ?c => 5, ?t => 6}
  @codes Map.new(@states, fn {state, code} -> {code, <<state>>} end)
  @flags %{"start" => 8, "shutdown" => 16, "incomplete" => 32}

  @doc "Union overlapping sessions into one daily bitset, writing each minute at most once."
  def contact(device_id, now_ms) do
    minute = div(rem(now_ms, @day), @minute)

    Repo.query!(
      """
      INSERT INTO device_history_days(device_id,day_ms,contacts)
      VALUES ($1,$2,set_bit(decode(repeat('00',180),'hex'),$3,1))
      ON CONFLICT (device_id,day_ms) DO UPDATE
      SET contacts=set_bit(device_history_days.contacts,$3,1)
      WHERE get_bit(device_history_days.contacts,$3)=0
      """,
      [Ecto.UUID.dump!(device_id), floor_to(now_ms, @day), minute]
    )

    :ok
  rescue
    _ in [Postgrex.Error, DBConnection.ConnectionError] -> {:error, :retry}
  end

  @doc "Find the last retained contact when the chart has no recent contact bits."
  def last_contact(device_id, now) do
    cutoff = now - @retention

    case Repo.query!(
           """
           SELECT day_ms, contacts FROM device_history_days
           WHERE device_id=$1 AND day_ms >= $2 AND day_ms < $3
             AND contacts <> decode(repeat('00',180),'hex')
           ORDER BY day_ms DESC LIMIT 1
           """,
           [Ecto.UUID.dump!(device_id), floor_to(cutoff, @day), now]
         ).rows do
      [[day, mask]] ->
        Enum.find_value(1439..0//-1, fn i ->
          at = day + i * @minute
          if at >= cutoff and at < now and contact_bit?(mask, i), do: at
        end)

      [] ->
        nil
    end
  end

  defp contact_bit?(mask, i), do: (:binary.at(mask, div(i, 8)) &&& 1 <<< rem(i, 8)) != 0

  @doc "Validate and commit the entire upload before acknowledging it."
  def ingest(device_id, payload) do
    now = System.system_time(:millisecond)

    if Validation.valid?(payload, now - @retention, now) do
      id = Ecto.UUID.dump!(device_id)

      result =
        Repo.transaction(fn ->
          # Serialize overlapping sessions, including the first insert for an hour.
          Repo.query!("SELECT pg_advisory_xact_lock(hashtext($1))", [
            "device-history:#{device_id}"
          ])

          case payload do
            %{"through" => through} ->
              Repo.query!(
                """
                INSERT INTO device_history_sync(device_id,through,sensor_labels) VALUES ($1,$2,$3)
                ON CONFLICT (device_id) DO UPDATE SET through=EXCLUDED.through,
                  sensor_labels=COALESCE(EXCLUDED.sensor_labels, device_history_sync.sensor_labels)
                WHERE EXCLUDED.through >= device_history_sync.through
                """,
                [id, through, payload["sensor_labels"]]
              )

            %{"records" => records} ->
              store_days(id, records)
              Metrics.store(id, records)
          end
        end)

      case result do
        {:ok, _} -> :ok
        {:error, _} -> {:error, :retry}
      end
    else
      {:error, :invalid}
    end
  rescue
    _ in [Postgrex.Error, DBConnection.ConnectionError] -> {:error, :retry}
  end

  defp store_days(id, records) do
    entries =
      for record <- records,
          map_size(Map.delete(record, "metrics")) > 2,
          width = if(record["activity"] || record["incomplete"], do: record["minutes"], else: 1),
          offset <- 0..(width - 1),
          at = record["at"] + offset * @minute do
        state =
          if data = record["activity"], do: Map.fetch!(@states, :binary.at(data, offset)), else: 0

        bits =
          Enum.reduce(@flags, state, fn {key, flag}, bits ->
            if record[key] && (offset == 0 or key == "incomplete"), do: bits ||| flag, else: bits
          end)

        {at, bits, if(offset == 0, do: record["boot"])}
      end

    entries
    |> Enum.group_by(fn {at, _, _} -> floor_to(at, @day) end)
    |> Enum.sort()
    |> Enum.each(fn {day, changes} ->
      {states, boots} =
        case Repo.query!(
               "SELECT states,boots FROM device_history_days WHERE device_id=$1 AND day_ms=$2 FOR UPDATE",
               [id, day]
             ).rows do
          [[states, boots]] -> {states, boots}
          [] -> {<<0::size(1440)-unit(8)>>, %{}}
        end

      # One byte per minute: playback code and independent lifecycle flags.
      # Never let a replay of an unknown state erase positive observations.
      {updates, boots} =
        Enum.reduce(changes, {%{}, boots}, fn {at, bits, boot}, {updates, boots} ->
          i = div(at - day, @minute)
          old = Map.get(updates, i, :binary.at(states, i))
          merged = ((bits ||| old) &&& 0xF8) ||| max(bits &&& 7, old &&& 7)
          boots = if boot, do: Map.update(boots, to_string(i), boot, &max(&1, boot)), else: boots
          {Map.put(updates, i, merged), boots}
        end)

      bytes = for i <- 0..1439, into: <<>>, do: <<Map.get(updates, i, :binary.at(states, i))>>

      Repo.query!(
        """
        INSERT INTO device_history_days(device_id,day_ms,states,boots) VALUES ($1,$2,$3,$4)
        ON CONFLICT (device_id,day_ms) DO UPDATE SET states=$3,boots=$4
        WHERE device_history_days.states <> $3 OR device_history_days.boots <> $4
        """,
        [id, day, bytes, boots]
      )
    end)
  end

  @doc "Read [from - 6h, to), clipped to retention. Activity is normalized to minute records."
  def read(device_id, from_ms, to_ms) do
    id = Ecto.UUID.dump!(device_id)
    cutoff = System.system_time(:millisecond) - @retention
    first = max(cutoff, from_ms - 6 * @hour)

    {through, sensor_labels} =
      case Repo.query!(
             "SELECT through, sensor_labels FROM device_history_sync WHERE device_id=$1 AND through >= $2",
             [id, cutoff]
           ).rows do
        [[value, labels]] -> {value, labels || %{}}
        [] -> {nil, %{}}
      end

    days =
      Repo.query!(
        """
        SELECT day_ms,contacts,states,boots FROM device_history_days
        WHERE device_id=$1 AND day_ms >= $2 AND day_ms < $3 ORDER BY day_ms
        """,
        [id, floor_to(first, @day), to_ms]
      ).rows

    {contacts, activity} =
      Enum.reduce(days, {[], []}, fn [day, mask, states, boots], acc ->
        Enum.reduce(0..1439, acc, fn i, {contacts, activity} = acc ->
          at = day + i * @minute

          if at >= first and at < to_ms do
            seen = contact_bit?(mask, i)
            bits = :binary.at(states, i)
            boot = boots[to_string(i)]

            records =
              if bits != 0 or boot do
                [decode_minute(at, bits, boot) | activity]
              else
                activity
              end

            {if(seen, do: [at | contacts], else: contacts), records}
          else
            acc
          end
        end)
      end)

    hours =
      Repo.query!(
        """
        SELECT samples FROM device_history_hours WHERE device_id=$1 AND hour_ms >= $2 AND hour_ms < $3
        """,
        [id, floor_to(first, @hour), to_ms]
      ).rows

    metrics = Metrics.decode(hours, first, to_ms)

    %{
      contacts: Enum.reverse(contacts),
      records: Enum.sort_by(metrics ++ activity, & &1["at"]),
      sensor_labels: sensor_labels,
      through: through
    }
  end

  defp decode_minute(at, bits, boot) do
    r = %{"at" => at, "minutes" => 1}
    r = if state = @codes[bits &&& 7], do: Map.put(r, "activity", state), else: r
    r = if boot, do: Map.put(r, "boot", boot), else: r
    for {key, flag} <- @flags, (bits &&& flag) != 0, into: r, do: {key, true}
  end

  defp floor_to(time, width), do: time - rem(time, width)

  @doc "Run in short batches; multiple maintenance workers may safely overlap."
  def maintain(now \\ System.system_time(:millisecond)) do
    cutoff = now - @retention

    %{
      days: expire("device_history_days", "day_ms", cutoff - @day),
      hours: expire("device_history_hours", "hour_ms", cutoff - 6 * @hour),
      sync: expire("device_history_sync", "through", cutoff - 1),
      compacted: drain(fn -> Metrics.compact_batch(now - 48 * @hour) end)
    }
  end

  defp expire(table, column, cutoff) do
    drain(fn ->
      Repo.query!(
        """
        DELETE FROM #{table} WHERE ctid IN (
          SELECT ctid FROM #{table} WHERE #{column} <= $1 LIMIT 1000 FOR UPDATE SKIP LOCKED
        )
        """,
        [cutoff]
      ).num_rows
    end)
  end

  defp drain(batch, total \\ 0) do
    case batch.() do
      0 -> total
      n -> drain(batch, total + n)
    end
  end
end
