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
  * **The layout** (`os_display_layouts`): the walls of a PC, with a
    revision that grows with every change. The PC is sent all of them as
    `displays`. It ignores a revision that isn't newer, and undoes a layout
    whose players don't start within 90 seconds; Castmill remembers that and
    doesn't send the layout again until it is changed.
  * **One organization per PC.** Hardware IDs are supplied by the device at
    registration, so Castmill can't tell which organization really has a
    screen of a PC. As soon as devices of two organizations are registered
    on one PC, its walls can't be changed or identified from Castmill, and
    nothing is sent to it: no rule about who may change what has to hold
    between them. The Screens section then only shows what the PC reports.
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
         # To the microsecond: the newest report of the PC wins (latest_report/2).
         cast = Map.put(cast, "received_at", DateTime.to_iso8601(DateTime.utc_now())),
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
         true <- revision?(revision) || {:error, {:invalid, "revision"}} do
      {:ok,
       %{
         "host" => report["host"],
         "revision" => revision,
         "outputs" => outputs,
         "walls" => walls,
         "errors" => errors,
         "trial" => report["trial"] == true,
         # The revision of the last layout the PC undid.
         "undone" => if(revision?(report["undone"]), do: report["undone"])
       }}
    end
  end

  # Revisions come from Castmill, one per change: far below this.
  defp revision?(r), do: is_integer(r) and r in 0..1_000_000_000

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
  numbers and devices, and its walls. `nil` for a device that isn't a
  Castmill OS device or hasn't reported yet.
  """
  def view(%Device{} = device) do
    case context(device) do
      nil -> nil
      ctx -> build_view(ctx, get_layout(ctx))
    end
  end

  defp get_layout(ctx),
    do: Repo.get_by(Layout, organization_id: ctx.organization_id, host: ctx.host)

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
        report: report,
        # Devices of another organization are registered on this PC. Walls
        # can't be changed from Castmill then: see the module documentation.
        shared: Enum.any?(devices, &(&1.organization_id != device.organization_id))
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
          in_use: d != nil and not own,
          device: if(own, do: %{id: d.id, name: d.name, online: d.online})
        }
      end)

    %{
      host: ctx.host,
      output: ctx.output,
      shared: ctx.shared,
      revision: revision,
      reported_revision: report["revision"],
      # The PC hasn't applied the last change yet (or undid it: see errors).
      pending: not ctx.shared and revision > report["revision"],
      trial: report["trial"],
      errors: Enum.uniq(report["errors"] ++ layout_errors(layout)),
      outputs: outputs,
      # On a shared PC only what it runs is known for sure.
      walls: if(ctx.shared, do: report["walls"], else: walls)
    }
  end

  # Why the PC refused or undid the last change, until the next one.
  defp layout_errors(%Layout{
         revision: revision,
         error: %{"revision" => revision, "error" => error}
       }),
       do: [error]

  defp layout_errors(_), do: []

  # The newest report of the organization's own devices on the PC.
  defp latest_report(devices, organization_id) do
    devices
    |> Enum.filter(&(&1.organization_id == organization_id and is_map(&1.displays_report)))
    |> Enum.map(& &1.displays_report)
    |> Enum.max_by(&to_string(&1["received_at"]), fn -> nil end)
  end

  # ---- changing the layout -----------------------------------------------------

  @doc """
  Sets or removes (`nil`) the video wall that `device` shows: the device's
  output is the wall's first one. The PC's other walls stay as they are now,
  whatever the caller last saw. Then the PC's whole layout is pushed to it.
  Refused on a PC shared with another organization. Returns `{:ok, view}`.
  """
  def set_wall(%Device{} = device, wall) when is_map(wall) or is_nil(wall) do
    with %{} = ctx <- context(device) || {:error, :not_available},
         :ok <- not_shared(ctx),
         {:ok, wall} <- cast_own_wall(wall, ctx),
         {:ok, layout} <- Repo.transaction(fn -> replace_wall(ctx, wall) end) do
      message = layout_message(ctx, layout)
      for {_output, d} <- ctx.by_output, do: broadcast(d, "displays", message)
      {:ok, view(device)}
    end
  end

  def set_wall(_device, _wall), do: {:error, {:invalid, "wall"}}

  defp not_shared(%{shared: true}), do: {:error, :shared_pc}
  defp not_shared(_ctx), do: :ok

  defp cast_own_wall(nil, _ctx), do: {:ok, nil}

  defp cast_own_wall(wall, ctx) do
    with {:ok, wall} <- cast_wall(wall) do
      if hd(wall["outputs"]) == ctx.output, do: {:ok, wall}, else: {:error, :not_first_output}
    end
  end

  # In a transaction, with the row for the PC locked: everything is checked
  # against the walls as they are now, also when two changes arrive together.
  defp replace_wall(ctx, wall) do
    # The first change starts from the walls the PC runs. Two first changes
    # don't collide: the second insert does nothing, and both then wait for
    # the lock.
    Repo.insert!(
      %Layout{organization_id: ctx.organization_id, host: ctx.host, walls: ctx.report["walls"]},
      on_conflict: :nothing,
      conflict_target: [:organization_id, :host]
    )

    layout = locked_layout(ctx)
    others = Enum.reject(layout.walls, &(hd(&1["outputs"]) == ctx.output))

    case validate_wall(wall, others, ctx) do
      :ok ->
        layout
        |> Ecto.Changeset.change(
          walls: others ++ List.wrap(wall),
          revision: next_revision(ctx, layout),
          error: nil
        )
        |> Repo.update!()

      {:error, reason} ->
        Repo.rollback(reason)
    end
  end

  defp locked_layout(ctx) do
    Repo.one(
      from(l in Layout,
        where: l.organization_id == ^ctx.organization_id and l.host == ^ctx.host,
        lock: "FOR UPDATE"
      )
    )
  end

  defp validate_wall(nil, _others, _ctx), do: :ok

  defp validate_wall(wall, others, ctx) do
    known = MapSet.new(ctx.report["outputs"], & &1["name"])
    taken = Enum.flat_map(others, & &1["outputs"])

    cond do
      Enum.any?(wall["outputs"], &(&1 in taken)) ->
        {:error, :output_in_two_walls}

      not Enum.all?(wall["outputs"], &MapSet.member?(known, &1)) ->
        {:error, :output_not_available}

      true ->
        :ok
    end
  end

  # Above the last revision, above what the PC runs and above the revision
  # it last undid: the PC ignores revisions that aren't newer than the last
  # one it took.
  defp next_revision(ctx, layout) do
    Enum.max([layout.revision, ctx.report["revision"], ctx.report["undone"] || 0]) + 1
  end

  @doc """
  Brings the PC of a device in line with its layout, after the device joined
  or reported:

  * the PC undid the layout: that is remembered and shown, and the layout is
    not sent again until it is changed in the dashboard;
  * the PC runs an older revision: the layout is sent (again).

  Nothing is sent to a PC shared with another organization.
  """
  def sync(device_id) when is_binary(device_id) do
    with %Device{} = device <- Repo.get(Device, device_id),
         %{shared: false} = ctx <- context(device),
         {:ok, %Layout{} = layout} <- Repo.transaction(fn -> reconcile(ctx) end) do
      broadcast(device, "displays", layout_message(ctx, layout))
    else
      _ -> :ok
    end
  end

  # With the row locked, as in replace_wall/2: a save that commits meanwhile
  # is seen. Returns the layout to send, or nil.
  defp reconcile(ctx) do
    layout = locked_layout(ctx)

    cond do
      is_nil(layout) or layout_errors(layout) != [] ->
        nil

      ctx.report["undone"] == layout.revision ->
        reason =
          Enum.find(
            ctx.report["errors"],
            "the PC undid the layout",
            &String.contains?(&1, "undone")
          )

        layout
        |> Ecto.Changeset.change(error: %{"revision" => layout.revision, "error" => reason})
        |> Repo.update!()

        nil

      layout.revision > ctx.report["revision"] ->
        layout

      true ->
        nil
    end
  end

  defp layout_message(ctx, layout),
    do: %{host: ctx.host, revision: layout.revision, walls: layout.walls}

  @doc """
  Stores why the PC refused a layout (`displays:error` from the device app),
  for the Screens section. Only for the revision last saved.
  """
  def record_error(device_id, %{"revision" => revision, "error" => error})
      when is_integer(revision) and is_binary(error) do
    with %Device{} = device <- Repo.get(Device, device_id) || {:error, :not_found},
         %{} = ctx <- context(device) || {:error, :not_available},
         {:ok, :ok} <- Repo.transaction(fn -> store_error(ctx, revision, error) end) do
      Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device.id}", %{
        displays_report: device.displays_report
      })

      :ok
    else
      {:ok, error} -> error
      error -> error
    end
  end

  def record_error(_device_id, _report), do: {:error, {:invalid, "error"}}

  # With the row locked: a refusal of an older revision can't land on a
  # layout that was saved meanwhile.
  defp store_error(ctx, revision, error) do
    case locked_layout(ctx) do
      nil ->
        {:error, :not_found}

      %Layout{revision: ^revision} = layout ->
        layout
        |> Ecto.Changeset.change(
          error: %{"revision" => revision, "error" => String.slice(error, 0, 300)}
        )
        |> Repo.update!()

        :ok

      _ ->
        {:error, :stale}
    end
  end

  @doc """
  Has the PC of `device` show each screen's number for 30 seconds. Refused on
  a PC shared with another organization: the numbers would cover its screens.
  """
  def identify(%Device{} = device) do
    with %{} = ctx <- context(device) || {:error, :not_available},
         :ok <- not_shared(ctx) do
      outputs = for o <- build_view(ctx, nil).outputs, into: %{}, do: {o.name, o.number}

      # One device is enough: the PC's agent draws on every output named.
      target =
        ctx.by_output
        |> Map.values()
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
