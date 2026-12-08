defmodule Castmill.OsDisplays do
  @moduledoc """
  Video walls on Castmill OS devices, set up from the dashboard (castmill-os
  ADR-0013).

  A Castmill OS PC runs one Castmill device per connected output; a device's
  hardware ID is `<machine ID>-<output>`. A **video wall** combines some
  outputs into a grid that one player fills: the device of the wall's first
  output. The devices of its other outputs stop playing while the wall
  exists.

  * **The PC** of a device is the machine ID in the hardware ID it
    registered with, never what it reports later.
  * **Reports** (`displays:report`, `devices.displays_report`): the PC's
    outputs, the walls it runs, the layout revision and errors.
  * **The layout** (`os_display_layouts`) is all the walls of a PC. It is
    pushed whole as `displays` with a revision that grows with every change;
    the PC ignores a revision that isn't newer, and undoes a layout whose
    players don't start within 90 seconds.
  * **Who may change it:** an organization only sees and changes outputs
    that are free or have one of its own devices. Outputs with a device of
    another organization are "in use", and walls that contain one are kept
    as they are.
  """
  import Ecto.Query, warn: false

  alias Castmill.Repo
  alias Castmill.Devices.Device
  alias Castmill.OsDisplays.Layout

  @hardware_id ~r/^([0-9a-f]{32})-([A-Za-z0-9_.-]{1,64})$/
  @output ~r/^[A-Za-z0-9_.-]{1,64}$/
  @grid ~r/^([1-4])x([1-4])$/
  @mode ~r/^[0-9x@.]{0,32}$/
  @max_outputs 16
  @max_bezel 2000

  # ---- the PC of a device ------------------------------------------------------

  @doc "The PC (machine ID) and output a Castmill OS device registered with, or nil."
  def host_and_output(%Device{hardware_id: hardware_id}) when is_binary(hardware_id) do
    case Regex.run(@hardware_id, hardware_id) do
      [_, host, output] -> {host, output}
      _ -> nil
    end
  end

  def host_and_output(_), do: nil

  # Devices registered on a PC, in every organization.
  defp host_devices(host) do
    from(d in Device, where: like(d.hardware_id, ^"#{host}-%"))
    |> Repo.all()
    |> Enum.filter(&match?({^host, _}, host_and_output(&1)))
  end

  # ---- reports -----------------------------------------------------------------

  @doc """
  Stores a `displays:report` from a device. A report naming another PC than
  the one the device registered with is refused. Returns `{:ok, device}`.
  """
  def record_report(device_id, %{} = report) do
    with %Device{} = device <- Repo.get(Device, device_id) || {:error, :not_found},
         {:ok, host} <- registered_host(device),
         true <- report["host"] == host || {:error, :host_mismatch},
         {:ok, cast} <- cast_report(report),
         cast = Map.put(cast, "received_at", DateTime.utc_now() |> DateTime.truncate(:second)),
         {:ok, device} <- device |> Ecto.Changeset.change(displays_report: cast) |> Repo.update() do
      Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device.id}", %{
        displays_report: device.displays_report
      })

      {:ok, device}
    end
  end

  defp registered_host(device) do
    case host_and_output(device) do
      {host, _output} -> {:ok, host}
      nil -> {:error, :not_castmill_os}
    end
  end

  defp cast_report(report) do
    with {:ok, outputs} <- cast_list(report["outputs"], @max_outputs, &cast_output/1),
         {:ok, walls} <- cast_list(report["walls"], @max_outputs, &cast_wall/1),
         {:ok, errors} <- cast_list(report["errors"], 8, &cast_error/1),
         revision = report["revision"],
         true <- (is_integer(revision) and revision >= 0) || {:error, {:invalid, "revision"}} do
      {:ok,
       %{
         "host" => report["host"],
         "revision" => revision,
         "outputs" => outputs,
         "walls" => walls,
         "errors" => errors,
         "trial" => report["trial"] == true
       }}
    end
  end

  defp cast_list(nil, _max, _fun), do: {:ok, []}

  defp cast_list(list, max, fun) when is_list(list) and length(list) <= max do
    Enum.reduce_while(list, {:ok, []}, fn item, {:ok, acc} ->
      case fun.(item) do
        {:ok, v} -> {:cont, {:ok, acc ++ [v]}}
        error -> {:halt, error}
      end
    end)
  end

  defp cast_list(_, _max, _fun), do: {:error, {:invalid, "list"}}

  defp cast_output(%{"name" => name} = o) when is_binary(name) do
    mode = o["mode"] || ""

    if Regex.match?(@output, name) and is_binary(mode) and Regex.match?(@mode, mode) do
      {:ok,
       %{
         "name" => name,
         "connected" => o["connected"] == true,
         "mode" => mode,
         "device" => o["device"] == true
       }}
    else
      {:error, {:invalid, "outputs"}}
    end
  end

  defp cast_output(_), do: {:error, {:invalid, "outputs"}}

  defp cast_error(e) when is_binary(e), do: {:ok, String.slice(e, 0, 300)}
  defp cast_error(_), do: {:error, {:invalid, "errors"}}

  # A wall: a grid of 2 to 16 different outputs with a bezel gap.
  defp cast_wall(%{"grid" => grid, "outputs" => outputs} = wall)
       when is_binary(grid) and is_list(outputs) do
    bezel = wall["bezel"] || [0, 0]

    with [_, cols, rows] <- Regex.run(@grid, grid),
         cells = String.to_integer(cols) * String.to_integer(rows),
         true <- cells >= 2 and length(outputs) == cells,
         true <- Enum.all?(outputs, &(is_binary(&1) and Regex.match?(@output, &1))),
         true <- Enum.uniq(outputs) == outputs,
         [h, v] when is_integer(h) and is_integer(v) <- bezel,
         true <- h in 0..@max_bezel and v in 0..@max_bezel do
      {:ok, %{"grid" => grid, "outputs" => outputs, "bezel" => [h, v]}}
    else
      _ -> {:error, {:invalid, "walls"}}
    end
  end

  defp cast_wall(_), do: {:error, {:invalid, "walls"}}

  # ---- the Screens section -----------------------------------------------------

  @doc """
  What the dashboard shows for the PC of a device: its outputs with their
  numbers and devices, and the walls this organization may change. `nil` for
  a device that isn't a Castmill OS device or hasn't reported yet.
  """
  def view(%Device{} = device) do
    case context(device) do
      nil -> nil
      ctx -> build_view(ctx, Repo.get_by(Layout, host: ctx.host))
    end
  end

  # The PC of a device, the devices registered on it and its last report.
  defp context(%Device{} = device) do
    with {host, output} <- host_and_output(device),
         devices = host_devices(host),
         %{} = report <- latest_report(devices, device.organization_id) do
      %{
        host: host,
        output: output,
        organization_id: device.organization_id,
        by_output: Map.new(devices, fn d -> {elem(host_and_output(d), 1), d} end),
        report: report
      }
    else
      _ -> nil
    end
  end

  defp build_view(ctx, layout) do
    report = ctx.report
    # Before the first change from the dashboard: the walls the PC runs.
    walls = if layout, do: layout.walls, else: report["walls"]
    revision = if layout, do: layout.revision, else: 0
    # Saved walls count too: the PC may not have reported them yet.
    foreign = foreign_outputs(walls ++ report["walls"], ctx.by_output, ctx.organization_id)

    outputs =
      report["outputs"]
      |> Enum.with_index(1)
      |> Enum.map(fn {o, number} ->
        d = ctx.by_output[o["name"]]
        own = d && d.organization_id == ctx.organization_id

        %{
          name: o["name"],
          number: number,
          connected: o["connected"],
          mode: o["mode"],
          in_use: MapSet.member?(foreign, o["name"]),
          device: if(own, do: %{id: d.id, name: d.name, online: d.online})
        }
      end)

    %{
      host: ctx.host,
      output: ctx.output,
      revision: revision,
      reported_revision: report["revision"],
      # The PC hasn't applied the last change yet (or undid it: see errors).
      pending: revision > report["revision"],
      trial: report["trial"],
      errors: report["errors"],
      outputs: outputs,
      walls: Enum.reject(walls, &foreign_wall?(&1, foreign))
    }
  end

  # The newest report of the organization's own devices on the PC.
  defp latest_report(devices, organization_id) do
    devices
    |> Enum.filter(&(&1.organization_id == organization_id and is_map(&1.displays_report)))
    |> Enum.map(& &1.displays_report)
    |> Enum.max_by(&to_string(&1["received_at"]), fn -> nil end)
  end

  # Outputs this organization may not touch: those with a device of another
  # organization, and those in a wall with one.
  defp foreign_outputs(walls, by_output, organization_id) do
    direct =
      for {output, d} <- by_output, d.organization_id != organization_id, into: MapSet.new() do
        output
      end

    Enum.reduce(walls, direct, fn wall, acc ->
      if Enum.any?(wall["outputs"], &MapSet.member?(direct, &1)),
        do: MapSet.union(acc, MapSet.new(wall["outputs"])),
        else: acc
    end)
  end

  defp foreign_wall?(wall, foreign), do: Enum.any?(wall["outputs"], &MapSet.member?(foreign, &1))

  # ---- changing the layout -----------------------------------------------------

  @doc """
  Sets the walls this organization has on the PC of `device` (a list; `[]`
  for none) and pushes the PC's whole layout to it. Walls with outputs of
  other organizations stay. Returns `{:ok, view}`.
  """
  def set_walls(%Device{} = device, walls) when is_list(walls) do
    with %{} = ctx <- context(device) || {:error, :not_available},
         {:ok, walls} <- cast_list(walls, @max_outputs, &cast_wall/1),
         {:ok, layout} <- Repo.transaction(fn -> replace_walls(ctx, walls) end) do
      push_layout(layout, device.organization_id)
      {:ok, view(device)}
    end
  end

  def set_walls(_device, _walls), do: {:error, {:invalid, "walls"}}

  # In a transaction, with the PC's row locked: everything is checked against
  # the layout as it is now, also when two changes arrive together.
  defp replace_walls(ctx, walls) do
    # The first change for a PC starts from the walls it runs (another
    # organization's among them). Two first changes don't collide: the
    # second insert does nothing, and both then wait for the lock.
    Repo.insert!(%Layout{host: ctx.host, walls: ctx.report["walls"]},
      on_conflict: :nothing,
      conflict_target: :host
    )

    layout = Repo.one!(from(l in Layout, where: l.host == ^ctx.host, lock: "FOR UPDATE"))
    view = build_view(ctx, layout)
    # Walls this organization may not change: kept as they are.
    kept = Enum.reject(layout.walls, fn w -> Enum.all?(w["outputs"], &editable?(&1, view)) end)

    case validate_walls(walls, kept, view) do
      :ok ->
        layout
        |> Ecto.Changeset.change(
          walls: kept ++ walls,
          # Above what the PC runs too: it ignores revisions that aren't newer.
          revision: max(layout.revision, view.reported_revision) + 1
        )
        |> Repo.update!()

      {:error, reason} ->
        Repo.rollback(reason)
    end
  end

  defp editable?(output, view) do
    case Enum.find(view.outputs, &(&1.name == output)) do
      nil -> false
      o -> not o.in_use
    end
  end

  defp validate_walls(walls, kept, view) do
    outputs = Enum.flat_map(walls, & &1["outputs"])
    taken = Enum.flat_map(kept, & &1["outputs"])

    cond do
      Enum.uniq(outputs) != outputs ->
        {:error, :output_in_two_walls}

      not Enum.all?(outputs, &(editable?(&1, view) and &1 not in taken)) ->
        {:error, :output_not_available}

      true ->
        :ok
    end
  end

  @doc """
  Pushes the PC's layout to a device that just joined, if the PC runs an
  older revision. The PC refuses a revision it already accepted (and undid).
  """
  def sync(device_id) when is_binary(device_id) do
    with %Device{displays_report: %{"revision" => reported}} = device <-
           Repo.get(Device, device_id),
         {host, _} <- host_and_output(device),
         %Layout{revision: revision} = layout when revision > reported <-
           Repo.get_by(Layout, host: host) do
      broadcast(device, "displays", layout_message(layout))
    else
      _ -> :ok
    end
  end

  defp push_layout(%Layout{} = layout, organization_id) do
    message = layout_message(layout)

    for d <- host_devices(layout.host), d.organization_id == organization_id do
      broadcast(d, "displays", message)
    end

    :ok
  end

  defp layout_message(layout),
    do: %{host: layout.host, revision: layout.revision, walls: layout.walls}

  @doc """
  Has the PC of `device` show each screen's number for 30 seconds: only the
  screens this organization may change.
  """
  def identify(%Device{} = device) do
    case view(device) do
      nil ->
        {:error, :not_available}

      view ->
        outputs = for o <- view.outputs, not o.in_use, into: %{}, do: {o.name, o.number}

        # One device is enough: the PC's agent draws on every output named.
        target =
          host_devices(view.host)
          |> Enum.filter(&(&1.organization_id == device.organization_id))
          |> Enum.sort_by(&if(&1.online, do: 0, else: 1))
          |> List.first()

        broadcast(target, "identify", %{outputs: outputs})
        :ok
    end
  end

  defp broadcast(%Device{id: id}, event, payload) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{id}", %{event: event, payload: payload})
  end
end
