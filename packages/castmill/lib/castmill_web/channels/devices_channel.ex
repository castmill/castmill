defmodule CastmillWeb.DevicesChannel do
  use CastmillWeb, :channel
  alias Castmill.Devices
  alias Castmill.Devices.HistoryStore

  # Example interval, in milliseconds
  @heartbeat_interval 30_000

  @impl true
  def join("devices:" <> device_id, %{"token" => token} = params, socket) do
    %{:device_id => _device_id, :device_ip => _device_ip, :hardware_id => _hardware_id} =
      socket.assigns.device

    # TODO: It would be possible to provide IP allowlists for devices
    # so only devices with a certain IP address (or address range)
    # can connect to the socket.
    case Devices.verify_device_token(device_id, token) do
      {:ok, device} ->
        {:ok, _device} = mark_online(socket)

        {:ok, connected} =
          Devices.insert_event(%{device_id: device_id, type: "o", msg: "Device connected"})

        # Schedule the heartbeat check
        socket = schedule_heartbeat_check(self(), socket)

        # The device whose token was verified (the topic's ID). The ID in the
        # socket's connect params is client-supplied and not authenticated.
        socket = assign(socket, :verified_device_id, device.id)
        socket = assign(socket, :connection_event_id, connected.id)
        socket = assign(socket, :idempotent_timers, params["idempotent_timers"] == true)

        # Push saved schedule timers to device after a short delay
        Process.send_after(self(), :sync_schedule, 1_000)
        # Castmill OS devices: the OS version they should run
        Process.send_after(self(), :sync_os_update, 2_000)
        # Castmill OS PCs: their video walls, once the device has reported
        Process.send_after(self(), :sync_displays, 10_000)

        now = System.system_time(:millisecond)
        socket = record_contact(socket, now)

        {:ok,
         %{
           orientation: device.orientation,
           heartbeat_ack: true,
           history_v1: true,
           history_sensor_labels: true,
           schedule_report: true,
           server_ms: now
         }, socket}

      {:error, :invalid_device} ->
        {:error, :invalid_device}

      {:error, _reason} ->
        {:error, :unauthorized}
    end
  end

  @impl true
  def handle_in(
        "orientation:report",
        %{"orientation" => orientation, "status" => status, "mode" => mode},
        socket
      )
      when orientation in [0, 90, 180, 270] and status in ["applied", "error"] and
             (mode in ["native", "css"] or (status == "error" and mode == "unknown")) do
    device_id = socket.assigns.device.device_id
    device = Devices.get_device(device_id)

    if device && device.orientation == orientation do
      report = %{orientation: orientation, status: status, mode: mode}

      Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device_id}", %{
        orientation_status: report
      })
    end

    {:reply, :ok, socket}
  end

  def handle_in("orientation:report", _payload, socket) do
    {:reply, {:error, %{reason: "invalid_orientation_report"}}, socket}
  end

  @impl true
  def handle_in("heartbeat", payload, socket) do
    # Reset the heartbeat timer
    socket = schedule_heartbeat_check(self(), socket)

    {:ok, _device} = mark_online(socket)
    socket = report_schedule(socket, payload)
    now = System.system_time(:millisecond)
    {:reply, {:ok, %{server_ms: now}}, record_contact(socket, now)}
  end

  def handle_in("history", payload, socket) do
    id = socket.assigns.verified_device_id

    with :ok <- Castmill.DeviceErrorRateLimiter.allow("history:" <> id, 1),
         :ok <- HistoryStore.ingest(id, payload) do
      records = payload["records"]
      now = System.system_time(:millisecond)

      oldest =
        Enum.reduce(records, payload["through"] || now, fn record, at -> min(at, record["at"]) end)

      :telemetry.execute([:castmill, :history, :ingest], %{
        records: length(records),
        incomplete: Enum.count(records, &(&1["incomplete"] == true)),
        lag: max(0, now - oldest)
      })

      {:reply, :ok, socket}
    else
      {:error, reason} ->
        :telemetry.execute([:castmill, :history, :rejected], %{count: 1}, %{reason: reason})
        {:reply, {:error, %{permanent: reason == :invalid}}, socket}
    end
  end

  @impl true
  def handle_in(
        "errors:report",
        %{
          "reports" => reports,
          "dropped_count" => dropped_count,
          "dropped_report_id" => dropped_report_id
        },
        socket
      ) do
    device_id = socket.assigns.device.device_id

    with {:ok, reports, dropped_count, dropped_report_id} <-
           Devices.validate_error_reports(reports, dropped_count, dropped_report_id),
         :ok <- allow_error_reports(socket, reports, dropped_count),
         {:ok, :ok} <-
           Devices.upsert_error_reports(device_id, reports, dropped_count, dropped_report_id) do
      {:reply, {:ok, %{accepted_report_ids: Enum.map(reports, & &1.report_id)}}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: error_report_failure_reason(reason)}}, socket}
    end
  end

  def handle_in(
        "errors:report",
        %{"reports" => reports, "dropped_count" => dropped_count},
        socket
      ) do
    device_id = socket.assigns.device.device_id

    with {:ok, reports, dropped_count} <- Devices.validate_error_reports(reports, dropped_count),
         :ok <- allow_error_reports(socket, reports, dropped_count),
         {:ok, :ok} <- Devices.upsert_error_reports(device_id, reports, dropped_count) do
      {:reply, {:ok, %{accepted_report_ids: Enum.map(reports, & &1.report_id)}}, socket}
    else
      {:error, reason} ->
        {:reply, {:error, %{reason: error_report_failure_reason(reason)}}, socket}
    end
  end

  def handle_in("errors:report", _payload, socket) do
    {:reply, {:error, %{reason: "invalid_error_report_batch"}}, socket}
  end

  @impl true
  def handle_in("res:get", %{"ref" => ref, "page" => page}, socket) do
    # Convert the PID ref string back to a PID
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    # Forward the response to the controller that made the request
    send(pid, {:device_response, page})

    {:noreply, socket}
  end

  @impl true
  def handle_in("res:get", %{"ref" => ref, "telemetry" => telemetry}, socket) do
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    send(pid, {:device_response, telemetry})

    {:noreply, socket}
  end

  @impl true
  def handle_in("res:get", %{"ref" => ref, "timers" => timers}, socket) do
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    send(pid, {:device_response, timers})

    {:noreply, socket}
  end

  @impl true
  def handle_in("res:set", %{"ref" => ref} = response, socket) do
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    case response do
      %{"success" => success} when is_boolean(success) ->
        send(pid, {:device_response, %{success: success}})

      %{"received" => true} ->
        send(pid, :timers_received)

      _ ->
        :ok
    end

    {:noreply, socket}
  end

  @impl true
  def handle_in("res:delete", %{"ref" => ref, "result" => result}, socket) do
    IO.puts("Received res:delete with ref: #{inspect(ref)} and result: #{inspect(result)}")
    # Convert the PID ref string back to a PID
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    # Forward the response to the controller that made the request
    send(pid, {:device_response, result})

    {:reply, :ok, socket}
  end

  # Not sure we should use the socket connection for getting stufff, seems conterintuitive
  # Going to deprecate this
  @impl true
  def handle_in("req:get:channels", _payload, socket) do
    %{:device_id => device_id, :device_ip => _device_ip, :hardware_id => _hardware_id} =
      socket.assigns.device

    channels = Devices.list_channels(device_id)

    {:reply, {:ok, channels}, socket}
  end

  # Handle all messages that are not handled by the
  # `handle_in/3` callbacks above
  @impl true
  # Castmill OS update progress (castmill-os ADR-0010). The first report
  # tells the backend the device's hardware family, so it gets its target.
  def handle_in("os_update:report", %{} = report, socket) do
    device_id = socket.assigns.verified_device_id

    case Castmill.OsUpdates.record_status(device_id, report) do
      {:ok, device, compatible_changed?} ->
        if compatible_changed?, do: Castmill.OsUpdates.push_target(device)
        {:reply, :ok, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: inspect(reason)}}, socket}
    end
  end

  # The outputs and video walls of a Castmill OS PC (castmill-os ADR-0013).
  def handle_in("displays:report", %{} = report, socket) do
    case Castmill.OsDisplays.record_report(socket.assigns.verified_device_id, report) do
      {:ok, device} ->
        # A layout saved while the PC was away, or before its first report.
        Castmill.OsDisplays.sync(device.id)
        {:reply, :ok, socket}

      {:error, reason} ->
        {:reply, {:error, %{reason: inspect(reason)}}, socket}
    end
  end

  # The PC refused a layout (another PC's, an older revision, an invalid wall).
  def handle_in("displays:error", %{} = report, socket) do
    case Castmill.OsDisplays.record_error(socket.assigns.verified_device_id, report) do
      :ok -> {:reply, :ok, socket}
      {:error, reason} -> {:reply, {:error, %{reason: inspect(reason)}}, socket}
    end
  end

  # The on-screen menu's Update App and Update Firmware: the version they
  # install (see Castmill.PlayerUpdates); a null target when there is none.
  def handle_in("update:target", %{"command" => command}, socket)
      when command in ["update_app", "update_firmware"] do
    target =
      case Devices.get_device(socket.assigns.verified_device_id) do
        nil -> nil
        device -> Castmill.PlayerUpdates.target_for(device, command)
      end

    {:reply, {:ok, %{target: target}}, socket}
  end

  def handle_in(event, payload, socket) do
    IO.puts("Unhandled event: #{inspect(event)}")
    IO.puts("Unhandled payload: #{inspect(payload)}")
    {:noreply, socket}
  end

  # Handle broadcasted messages for a given device via PubSub
  @impl true
  def handle_info(%{get: _resource, payload: payload}, socket) do
    push(socket, "get", payload)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{set: _resource, payload: payload}, socket) do
    push(socket, "set", payload)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{delete: _resource, payload: payload}, socket) do
    push(socket, "delete", payload)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{command: _command} = params, socket) do
    push(socket, "command", params)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "orientation_updated", orientation: orientation}, socket) do
    push(socket, "orientation_updated", %{orientation: orientation})
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "channel_updated"} = message, socket) do
    push(socket, "channel_updated", message)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "channel_added"} = message, socket) do
    push(socket, "channel_added", message)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "channel_removed"} = message, socket) do
    push(socket, "channel_removed", message)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "playlist_updated"} = message, socket) do
    push(socket, "playlist_updated", message)
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "automations_updated"}, socket) do
    push(socket, "automations_updated", %{})
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "automation_run"} = message, socket) do
    push(socket, "automation_run", Map.take(message, [:automation_id, :rule]))
    {:noreply, socket}
  end

  @impl true
  def handle_info({:device_response, _data}, socket) do
    # Silently discard timer sync responses sent back to the channel process
    {:noreply, socket}
  end

  @impl true
  def handle_info(%{event: "os_update", payload: target}, socket) do
    push(socket, "os_update", target)
    {:noreply, socket}
  end

  def handle_info(%{event: event, payload: payload}, socket)
      when event in ["displays", "identify"] do
    push(socket, event, payload)
    {:noreply, socket}
  end

  def handle_info(:sync_displays, socket) do
    Castmill.OsDisplays.sync(socket.assigns.verified_device_id)
    {:noreply, socket}
  end

  def handle_info(:sync_os_update, socket) do
    Castmill.OsUpdates.push_target(socket.assigns.verified_device_id)
    {:noreply, socket}
  end

  def handle_info(:sync_schedule, socket) do
    with %{schedule: schedule} = device when is_map(schedule) <-
           Devices.get_device(socket.assigns.verified_device_id),
         %{} = timers <- Devices.schedule_to_timers(schedule),
         true <-
           socket.assigns.idempotent_timers or
             (schedule["entries"] != [] and not Devices.repeated_schedule_replay?(device)) do
      ref = self() |> :erlang.term_to_binary() |> Base.url_encode64()

      push(socket, "set", %{
        resource: "timers",
        timers: timers,
        opts: %{ref: ref}
      })

      unless socket.assigns.idempotent_timers do
        Devices.mark_schedule_replay(socket.assigns.connection_event_id)
      end
    end

    {:noreply, socket}
  end

  @impl true
  def handle_info(:check_heartbeat, socket) do
    device_id = socket.assigns.device.device_id

    # Mark the device as offline if no heartbeat was received
    case Devices.mark_offline(device_id) do
      {:ok, last_online} ->
        Devices.insert_event(%{
          device_id: device_id,
          type: "x",
          msg: "Device went offline due to inactivity"
        })

        Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device_id}", %{
          online: false,
          last_online: last_online
        })

      _ ->
        :ok
    end

    {:noreply, socket}
  end

  @doc """
    Terminate the socket when the client disconnects.
    When a device disconnects, mark it as offline.
  """
  @impl true
  def terminate(reason, socket) do
    IO.inspect("Terminating socket with reason: #{inspect(reason)}")

    %{:device_id => device_id, :device_ip => _device_ip, :hardware_id => _hardware_id} =
      socket.assigns.device

    case Devices.mark_offline(device_id) do
      {:ok, last_online} ->
        Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device_id}", %{
          online: false,
          last_online: last_online
        })

        Devices.insert_event(%{device_id: device_id, type: "x", msg: "Device disconnected"})

      # No reason to communicate this error further as there is not a lot we can do
      _ ->
        :ok
    end
  end

  defp schedule_heartbeat_check(channel_pid, socket) do
    # Cancel the existing timer and schedule a new one
    timer_ref = socket.assigns[:timer_ref]
    if timer_ref, do: Process.cancel_timer(timer_ref)

    # Schedule a message to check the heartbeat after the interval
    new_timer_ref =
      Process.send_after(channel_pid, :check_heartbeat, @heartbeat_interval * 2)

    assign(socket, :timer_ref, new_timer_ref)
  end

  defp mark_online(socket) do
    ip_address = socket.assigns.device.device_ip
    device_id = socket.assigns.device.device_id
    ip_string = Enum.join(Tuple.to_list(ip_address), ".")

    # Send a message to the devices observer channel to mark the device as online
    case Devices.mark_online(device_id, ip_string) do
      {:ok, last_online} = result ->
        Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device_id}", %{
          online: true,
          last_online: last_online
        })

        result

      error ->
        error
    end
  end

  defp error_report_failure_reason(reason) when is_atom(reason), do: Atom.to_string(reason)
  defp error_report_failure_reason(_reason), do: "error_report_persistence_failed"

  defp allow_error_reports(socket, reports, dropped_count) do
    report_count = max(length(reports) + if(dropped_count > 0, do: 1, else: 0), 1)
    Castmill.DeviceErrorRateLimiter.allow(socket.assigns.device.device_id, report_count)
  end

  defp report_schedule(socket, %{"offset" => offset} = payload)
       when is_integer(offset) and offset in -720..840 do
    zone = payload["timezone"]
    mode = payload["timer_mode"]
    report = {zone, offset, mode}

    if report == socket.assigns[:schedule_report] or
         not (is_nil(zone) or (is_binary(zone) and byte_size(zone) <= 64)) or
         mode not in [nil, "software", "hardware"] do
      socket
    else
      device_id = socket.assigns.verified_device_id

      case Devices.HistorySchedule.report(device_id, zone, offset, mode) do
        {:ok, true} -> Castmill.Automations.notify_devices([device_id])
        _ -> :ok
      end

      assign(socket, :schedule_report, report)
    end
  end

  defp report_schedule(socket, _), do: socket

  defp record_contact(socket, now) do
    minute = div(now, 60_000)

    if socket.assigns[:history_minute] != minute and
         HistoryStore.contact(socket.assigns.verified_device_id, now) == :ok do
      assign(socket, :history_minute, minute)
    else
      socket
    end
  end
end
