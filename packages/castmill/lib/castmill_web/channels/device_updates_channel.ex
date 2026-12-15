defmodule CastmillWeb.DeviceUpdatesChannel do
  use CastmillWeb, :channel
  alias Castmill.Devices
  alias Castmill.Organizations

  require Logger

  @impl true
  def join("device_updates:" <> device_id, _params, socket) do
    %{:user => user} = socket.assigns

    Logger.info("User #{user.id} is joining device_updates channel for device #{device_id}")

    if authorized?(user.id, device_id) do
      # The dashboard's list or page was loaded before this join: send the
      # current status so a change in between isn't lost.
      send(self(), :push_status)
      send(self(), :sync_orientation)
      {:ok, assign(socket, :device_id, device_id)}
    else
      {:error, %{reason: "unauthorized"}}
    end
  end

  # Handle all messages that are not handled by the
  # `handle_in/3` callbacks above
  @impl true
  def handle_in(event, payload, socket) do
    IO.puts("Unhandled event #{inspect(event)} #{inspect(payload)}")
    {:noreply, socket}
  end

  @impl true
  def terminate(_reason, _socket) do
    Logger.info("DeviceUpdatesChannel terminated")
    :ok
  end

  # Handle broadcasted messages from the device channel via PubSub
  @impl true
  def handle_info(message, socket) do
    if authorized?(socket.assigns.user.id, socket.assigns.device_id) do
      handle_authorized_info(message, socket)
    else
      {:stop, :normal, socket}
    end
  end

  defp handle_authorized_info(:sync_orientation, socket) do
    {:noreply, sync_orientation(socket)}
  end

  defp handle_authorized_info(:push_status, socket) do
    case Devices.get_device(socket.assigns.device_id) do
      nil ->
        {:noreply, socket}

      device ->
        # Same rule as the device list: online only with a recent heartbeat.
        [device] = Devices.set_devices_online([device])

        push(socket, "device:status", %{
          device_id: device.id,
          online: device.online,
          last_online: device.last_online,
          autorecover_until: device.autorecover_until,
          # A first report that arrived before this channel was joined.
          displays_report: device.displays_report
        })

        {:noreply, assign(socket, :online, device.online)}
    end
  end

  defp handle_authorized_info(%{online: true, last_online: last_online}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      online: true,
      last_online: last_online
    })

    {:noreply, sync_orientation(assign(socket, :online, true))}
  end

  defp handle_authorized_info(%{online: false, last_online: last_online}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      online: false,
      last_online: last_online,
      orientation_status: nil
    })

    {:noreply, assign(socket, online: false, orientation_status: nil)}
  end

  defp handle_authorized_info(%{online: true}, socket) do
    push(socket, "device:status", %{device_id: socket.assigns.device_id, online: true})
    {:noreply, sync_orientation(assign(socket, :online, true))}
  end

  defp handle_authorized_info(%{online: false}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      online: false,
      orientation_status: nil
    })

    {:noreply, assign(socket, online: false, orientation_status: nil)}
  end

  # We need to verify if the user is authorized to access this device.
  defp handle_authorized_info(%{orientation: orientation}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      orientation: orientation
    })

    {:noreply, assign(socket, :orientation_status, nil)}
  end

  defp handle_authorized_info(%{orientation_status: report}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      orientation_status: report
    })

    {:noreply, assign(socket, :orientation_status, report)}
  end

  defp handle_authorized_info(%{info: info}, socket) do
    push(socket, "device:status", %{device_id: socket.assigns.device_id, info: info})
    {:noreply, sync_orientation(socket)}
  end

  # Castmill OS updates: the device's last report and its override.
  defp handle_authorized_info(%{os_status: os_status}, socket) do
    push(socket, "device:status", %{device_id: socket.assigns.device_id, os_status: os_status})
    {:noreply, socket}
  end

  defp handle_authorized_info(%{os_update: os_update}, socket) do
    push(socket, "device:status", %{device_id: socket.assigns.device_id, os_update: os_update})
    {:noreply, socket}
  end

  # Castmill OS: the outputs and video walls the device's PC reported.
  defp handle_authorized_info(%{displays_report: report}, socket) do
    push(socket, "device:status", %{
      device_id: socket.assigns.device_id,
      displays_report: report
    })

    {:noreply, socket}
  end

  # The recovery window opened, closed, used or ended
  # (Castmill.Devices.broadcast_recovery_window/2).
  defp handle_authorized_info(%{autorecover_until: _}, socket) do
    # Broadcasts can arrive out of commit order. Read the current deadline
    # serially in this channel so a delayed sweep cannot undo a reopen.
    if device = Devices.get_device(socket.assigns.device_id) do
      push(socket, "device:status", %{
        device_id: device.id,
        autorecover_until: device.autorecover_until
      })
    end

    {:noreply, socket}
  end

  # Andromote installation/session status (see Castmill.Andromote.status/1).
  defp handle_authorized_info(%{andromote: status}, socket) do
    push(socket, "andromote:status", status)
    {:noreply, socket}
  end

  defp handle_authorized_info(_message, socket), do: {:noreply, socket}

  defp sync_orientation(socket) do
    device = Devices.get_device(socket.assigns.device_id)
    report = socket.assigns[:orientation_status]

    if device &&
         Map.get(socket.assigns, :online, device.online) &&
         get_in(device.info || %{}, ["capabilities", "orientation"]) == true &&
         !(report && report.orientation == device.orientation) do
      # Reuse the normal apply/report path; an already-applied value is not rotated again.
      Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device.id}", %{
        event: "orientation_updated",
        orientation: device.orientation
      })
    end

    socket
  end

  defp authorized?(actor_id, device_id) do
    device = Devices.get_device(device_id)

    case device do
      nil ->
        false

      _ ->
        Organizations.has_access(device.organization_id, actor_id, "devices", "read")
    end
  end
end
