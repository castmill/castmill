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
  * **The layout** (`os_display_layouts`): an organization's walls on a PC,
    with a revision that grows with every change. The PC is sent all its
    walls as `displays`: the organization's, and the walls the PC itself
    reports with outputs of other organizations. It ignores a revision that
    isn't newer, and undoes a layout whose players don't start within 90
    seconds.
  * **Who may change what:** an organization only sees and changes outputs
    that are free or have one of its own devices; outputs with a device of
    another organization are "in use". A wall is changed from the device
    that shows it (its first output). What one organization stores never
    reaches a PC through another organization's devices.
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
  numbers and devices, and this organization's walls. `nil` for a device
  that isn't a Castmill OS device or hasn't reported yet.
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
      by_output = Map.new(devices, fn d -> {elem(host_and_output(d), 1), d} end)

      %{
        host: host,
        output: output,
        organization_id: device.organization_id,
        by_output: by_output,
        report: report,
        foreign: foreign_outputs(report["walls"], by_output, device.organization_id)
      }
    else
      _ -> nil
    end
  end

  defp build_view(ctx, layout) do
    report = ctx.report
    # Before the first change from the dashboard: the walls the PC runs.
    walls = if layout, do: layout.walls, else: own_walls(report["walls"], ctx)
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
          in_use: MapSet.member?(ctx.foreign, o["name"]),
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
      errors: Enum.uniq(report["errors"] ++ layout_errors(layout)),
      outputs: outputs,
      walls: walls
    }
  end

  # Why the PC refused this organization's last change, until the next one.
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

  # Outputs this organization may not touch: those with a device of another
  # organization, and those in a wall the PC runs with one.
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

  defp foreign_wall?(wall, ctx), do: Enum.any?(wall["outputs"], &MapSet.member?(ctx.foreign, &1))
  defp own_walls(walls, ctx), do: Enum.reject(walls, &foreign_wall?(&1, ctx))

  # ---- changing the layout -----------------------------------------------------

  @doc """
  Sets or removes (`nil`) the video wall that `device` shows: the device's
  output is the wall's first one. The organization's other walls on the PC
  stay as they are now, whatever the caller last saw. Then the PC's whole
  layout is pushed to it. Returns `{:ok, view}`.
  """
  def set_wall(%Device{} = device, wall) when is_map(wall) or is_nil(wall) do
    with %{} = ctx <- context(device) || {:error, :not_available},
         {:ok, wall} <- cast_own_wall(wall, ctx),
         {:ok, layout} <- Repo.transaction(fn -> replace_wall(ctx, wall) end) do
      push_layout(ctx, layout)
      {:ok, view(device)}
    end
  end

  def set_wall(_device, _wall), do: {:error, {:invalid, "wall"}}

  defp cast_own_wall(nil, _ctx), do: {:ok, nil}

  defp cast_own_wall(wall, ctx) do
    with {:ok, wall} <- cast_wall(wall) do
      if hd(wall["outputs"]) == ctx.output, do: {:ok, wall}, else: {:error, :not_first_output}
    end
  end

  # In a transaction, with the organization's row for the PC locked:
  # everything is checked against the walls as they are now, also when two
  # changes arrive together.
  defp replace_wall(ctx, wall) do
    # The first change starts from the organization's walls the PC runs. Two
    # first changes don't collide: the second insert does nothing, and both
    # then wait for the lock.
    Repo.insert!(
      %Layout{
        organization_id: ctx.organization_id,
        host: ctx.host,
        walls: own_walls(ctx.report["walls"], ctx)
      },
      on_conflict: :nothing,
      conflict_target: [:organization_id, :host]
    )

    layout =
      Repo.one!(
        from(l in Layout,
          where: l.organization_id == ^ctx.organization_id and l.host == ^ctx.host,
          lock: "FOR UPDATE"
        )
      )

    # Walls kept from before are checked again: an output of theirs may have
    # been registered by another organization since.
    others =
      layout.walls
      |> Enum.reject(&(hd(&1["outputs"]) == ctx.output))
      |> still_own(ctx)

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

  defp validate_wall(nil, _others, _ctx), do: :ok

  defp validate_wall(wall, others, ctx) do
    known = MapSet.new(ctx.report["outputs"], & &1["name"])
    taken = Enum.flat_map(others, & &1["outputs"])

    cond do
      Enum.any?(wall["outputs"], &(&1 in taken)) ->
        {:error, :output_in_two_walls}

      not Enum.all?(
        wall["outputs"],
        &(MapSet.member?(known, &1) and not MapSet.member?(ctx.foreign, &1))
      ) ->
        {:error, :output_not_available}

      true ->
        :ok
    end
  end

  # The next revision of the organization's layout: above its last one and
  # above what the PC runs (it ignores revisions that aren't newer). Only
  # the organization's own rows and its own devices' reports count, so
  # nobody else can move it. Two organizations on one PC can get the same
  # number; reconcile/1 sends the layout that lost again.
  # A layout the PC undid counts too: the PC took that revision.
  defp next_revision(ctx, layout) do
    Enum.max([layout.revision, ctx.report["revision"], ctx.report["undone"] || 0]) + 1
  end

  # The organization's saved walls that it may still have: every output
  # known to the PC and none taken by another organization meanwhile.
  defp still_own(walls, ctx) do
    known = MapSet.new(ctx.report["outputs"], & &1["name"])

    Enum.filter(walls, fn wall ->
      Enum.all?(
        wall["outputs"],
        &(MapSet.member?(known, &1) and not MapSet.member?(ctx.foreign, &1))
      )
    end)
  end

  @doc """
  Brings the PC of a device in line with the organization's layout, after
  the device joined or reported:

  * the PC runs an older revision: the layout is sent (again). The PC
    refuses a revision it already accepted and undid, so an undone layout
    isn't forced on it;
  * the PC runs this or a newer revision without the organization's walls
    (another organization's change, built before the PC ran them, got the
    same or a higher number): the layout
    gets a new revision and is sent once more, unless the PC undid or
    refused it. Then only a change from the dashboard sends it again.
  """
  def sync(device_id) when is_binary(device_id) do
    with %Device{} = device <- Repo.get(Device, device_id),
         %{} = ctx <- context(device),
         {:ok, %Layout{} = layout} <- Repo.transaction(fn -> reconcile(ctx) end) do
      broadcast(device, "displays", layout_message(ctx, layout))
    else
      _ -> :ok
    end
  end

  # With the organization's row locked, as in replace_wall/2: a save that
  # commits meanwhile is seen, not overwritten. Returns the layout to send,
  # or nil.
  defp reconcile(ctx) do
    layout =
      Repo.one(
        from(l in Layout,
          where: l.organization_id == ^ctx.organization_id and l.host == ^ctx.host,
          lock: "FOR UPDATE"
        )
      )

    reported = ctx.report["revision"]
    layout = layout && layout |> note_tried(ctx) |> drop_lost_walls(ctx)

    cond do
      is_nil(layout) ->
        nil

      # The PC undid this revision, and it was this organization's layout
      # that it tried (another organization's can have the same number):
      # remembered, so that it is never sent again without a new change
      # from the dashboard.
      # Also when the undo names a later revision that contained this
      # layout's walls (another organization's change during the trial): the
      # PC went back past this one too.
      (ctx.report["undone"] || 0) >= layout.revision and layout.revision > reported and
        layout.tried_revision == layout.revision and layout_errors(layout) == [] ->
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

      # The PC used up this number for another organization's layout, which
      # it undid: this one was never tried, and goes out under a new number.
      (ctx.report["undone"] || 0) >= layout.revision and layout.revision > reported and
          layout_errors(layout) == [] ->
        layout
        |> Ecto.Changeset.change(
          walls: still_own(layout.walls, ctx),
          revision: next_revision(ctx, layout)
        )
        |> Repo.update!()

      # A wall was just taken out and the PC still runs it: tell the PC.
      layout.revision > reported and match?(%{"sent" => false}, layout.error) ->
        layout
        |> Ecto.Changeset.change(error: Map.put(layout.error, "sent", true))
        |> Repo.update!()

      # Not once the PC refused or undid it: it wouldn't take it anyway.
      layout.revision > reported and layout_errors(layout) == [] ->
        layout

      # The PC runs this revision or a newer one, settled (not on trial) and
      # without complaints, but without the organization's walls: another
      # organization's change with the same or a higher number won. With
      # errors in the report the PC may have left a wall out itself, and
      # sending it again would only restart the screens.
      not ctx.report["trial"] and ctx.report["errors"] == [] and layout_errors(layout) == [] ->
        wanted = still_own(layout.walls, ctx)

        if same_walls?(wanted, own_walls(ctx.report["walls"], ctx)) do
          nil
        else
          layout
          |> Ecto.Changeset.change(walls: wanted, revision: next_revision(ctx, layout))
          |> Repo.update!()
        end

      true ->
        nil
    end
  end

  # A saved wall with a screen that another organization uses now can't
  # run. It is taken out of the layout, and the Screens section says so:
  # otherwise it would look applied while it never ran. If the PC runs it,
  # the layout goes out again without it.
  @lost_wall "A wall was removed: one of its screens is now used by another organization."
  defp drop_lost_walls(layout, ctx) do
    kept = still_own(layout.walls, ctx)

    if length(kept) == length(layout.walls) do
      layout
    else
      running? = not same_walls?(kept, own_walls(ctx.report["walls"], ctx))
      revision = if running?, do: next_revision(ctx, layout), else: layout.revision

      layout
      |> Ecto.Changeset.change(
        walls: kept,
        revision: revision,
        error: %{"revision" => revision, "error" => @lost_wall, "sent" => not running?}
      )
      |> Repo.update!()
    end
  end

  # The PC reports this revision with the organization's walls: it is this
  # organization's layout that it runs or tries.
  defp note_tried(%Layout{revision: revision} = layout, ctx) do
    ours? =
      ctx.report["revision"] == revision and layout.tried_revision != revision and
        same_walls?(still_own(layout.walls, ctx), own_walls(ctx.report["walls"], ctx))

    if ours?,
      do: layout |> Ecto.Changeset.change(tried_revision: revision) |> Repo.update!(),
      else: layout
  end

  defp same_walls?(a, b) do
    key = fn w -> {w["grid"], w["outputs"], w["bezel"] || [0, 0]} end
    MapSet.new(a, key) == MapSet.new(b, key)
  end

  defp push_layout(ctx, layout) do
    message = layout_message(ctx, layout)

    for {_output, d} <- ctx.by_output, d.organization_id == ctx.organization_id do
      broadcast(d, "displays", message)
    end

    :ok
  end

  # All the walls of the PC: the organization's own, and the walls the PC
  # itself reports with outputs of other organizations. Nothing another
  # organization stored in Castmill goes into it: a device registered with a
  # made-up ID of this PC can't change what the PC is told.
  defp layout_message(ctx, layout) do
    %{
      host: ctx.host,
      revision: layout.revision,
      walls:
        Enum.filter(ctx.report["walls"], &foreign_wall?(&1, ctx)) ++ still_own(layout.walls, ctx)
    }
  end

  @doc """
  Stores why the PC refused a layout (`displays:error` from the device app),
  for the Screens section. Only for the revision the organization last saved.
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
    layout =
      Repo.one(
        from(l in Layout,
          where: l.organization_id == ^ctx.organization_id and l.host == ^ctx.host,
          lock: "FOR UPDATE"
        )
      )

    case layout do
      nil ->
        {:error, :not_found}

      %Layout{revision: ^revision} ->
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
  Has the PC of `device` show each screen's number for 30 seconds: only the
  screens this organization may change.
  """
  def identify(%Device{} = device) do
    case context(device) do
      nil ->
        {:error, :not_available}

      ctx ->
        outputs =
          for o <- build_view(ctx, nil).outputs, not o.in_use, into: %{}, do: {o.name, o.number}

        # One device is enough: the PC's agent draws on every output named.
        target =
          ctx.by_output
          |> Map.values()
          |> Enum.filter(&(&1.organization_id == ctx.organization_id))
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
