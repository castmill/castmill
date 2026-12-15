defmodule CastmillWeb.DevicesChannel do
  use CastmillWeb, :channel
  require Logger
  alias Castmill.Devices

  # Example interval, in milliseconds
  @heartbeat_interval 30_000

  @impl true
  def join("devices:" <> device_id, %{"token" => token}, socket) do
    # TODO: It would be possible to provide IP allowlists for devices
    # so only devices with a certain IP address (or address range)
    # can connect to the socket.
    with {:ok, device_id} <- Ecto.UUID.cast(device_id) do
      # Phoenix subscribes only after this callback succeeds. Subscribe before
      # authentication so rotations cannot broadcast into the gap.
      topic = Devices.credentials_revocation_topic(device_id)
      Phoenix.PubSub.subscribe(Castmill.PubSub, topic)

      case Devices.authenticate_device_join(device_id, token) do
        {:ok, device} ->
          # The verified token generation and topic ID are authoritative;
          # client-supplied device IDs are ignored.
          socket =
            socket
            |> assign(:verified_device_id, device.id)
            |> assign(:verified_token_hash, device.token_hash)

          {:ok, _device} = mark_online(socket)

          Devices.insert_event(%{device_id: device.id, type: "o", msg: "Device connected"})

          # A recovered player connected with its new token: the recovery is done.
          Devices.complete_recovery(device)

          socket = schedule_heartbeat_check(self(), socket)
          Process.send_after(self(), :sync_schedule, 1_000)
          Process.send_after(self(), :sync_os_update, 2_000)
          Process.send_after(self(), :sync_displays, 10_000)

          {:ok, %{orientation: device.orientation, heartbeat_ack: true}, socket}

        {:error, :unauthorized} ->
          Phoenix.PubSub.unsubscribe(Castmill.PubSub, topic)
          {:error, :unauthorized}

        {:error, _reason} ->
          Phoenix.PubSub.unsubscribe(Castmill.PubSub, topic)
          {:error, :invalid_device}
      end
    else
      :error -> {:error, :invalid_device}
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
    device_id = socket.assigns.verified_device_id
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
  def handle_in("heartbeat", _payload, socket) do
    # Reset the heartbeat timer
    socket = schedule_heartbeat_check(self(), socket)

    {:ok, _device} = mark_online(socket)

    {:reply, :ok, socket}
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
    device_id = socket.assigns.verified_device_id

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
    device_id = socket.assigns.verified_device_id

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
  def handle_in("res:set", %{"ref" => ref, "success" => success}, socket) do
    pid =
      ref
      |> Base.url_decode64!()
      |> :erlang.binary_to_term()

    send(pid, {:device_response, %{success: success}})

    {:noreply, socket}
  end

  @impl true
  def handle_in("res:delete", %{"ref" => ref, "result" => result}, socket) do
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
    channels = Devices.list_channels(socket.assigns.verified_device_id)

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

  def handle_in(event, _payload, socket) do
    Logger.debug("Unhandled device channel event: #{inspect(event)}")
    {:noreply, socket}
  end

  # Close only sockets authenticated with the exact generation being
  # replaced. This remains correct when broadcasts arrive out of order.
  @impl true
  def handle_info(%{event: "credentials_revoked", token_hash: token_hash}, socket) do
    if socket.assigns[:verified_token_hash] == token_hash do
      {:stop, {:shutdown, :credentials_revoked}, socket}
    else
      {:noreply, socket}
    end
  end

  # Handle broadcasted messages for a given device via PubSub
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
    device_id = socket.assigns.verified_device_id

    case Devices.get_device_schedule(device_id) do
      {:ok, nil} ->
        # No schedule set — device stays always on, nothing to push
        {:noreply, socket}

      {:ok, schedule} ->
        entries =
          case schedule do
            %{"entries" => e} when is_list(e) and length(e) > 0 -> e
            _ -> nil
          end

        if entries do
          timers = Devices.schedule_to_timers(entries)

          ref =
            self()
            |> :erlang.term_to_binary()
            |> Base.url_encode64()

          push(socket, "set", %{
            resource: "timers",
            timers: %{on: timers.on, off: timers.off},
            opts: %{ref: ref}
          })
        end

        {:noreply, socket}

      {:error, _} ->
        {:noreply, socket}
    end
  end

  @impl true
  def handle_info(:check_heartbeat, socket) do
    device_id = socket.assigns.verified_device_id

    # Mark the device as offline if no heartbeat was received
    case Devices.mark_offline(device_id, socket.assigns.verified_token_hash) do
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
    Logger.debug("Device channel terminating: #{inspect(reason)}")

    case socket.assigns[:verified_device_id] do
      nil -> :ok
      device_id -> mark_offline(device_id, socket.assigns.verified_token_hash)
    end
  end

  defp mark_offline(device_id, token_hash) do
    case Devices.mark_offline(device_id, token_hash) do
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
    device_id = socket.assigns.verified_device_id

    # Send a message to the devices observer channel to mark the device as online
    case Devices.mark_online(device_id, socket.assigns[:device_ip]) do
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
    Castmill.DeviceErrorRateLimiter.allow(socket.assigns.verified_device_id, report_count)
  end
end
