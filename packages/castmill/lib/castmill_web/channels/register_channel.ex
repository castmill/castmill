defmodule CastmillWeb.RegisterChannel do
  use CastmillWeb, :channel
  alias Castmill.Devices

  # How often a listening device's pincode is kept alive; well within its
  # validity (`Castmill.Devices.DevicesRegistrations.ttl_seconds/0`).
  @extend_interval :timer.minutes(15)

  @impl true
  def join("register:" <> hardware_id, %{"pincode" => pincode} = params, socket) do
    if authorized?(hardware_id, pincode) do
      # The pincode on the device's screen stays valid while the device
      # listens here. A rejoin (after sleep or an outage) revives it.
      send(self(), :extend_registration)

      registration = %{
        hardware_id: hardware_id,
        pincode: pincode,
        # Players that handle "registration:expired" by fetching a new
        # pincode say so when they join. Older players (bundled webOS,
        # Android, legacy) don't, and their pincode is kept valid regardless
        # of its age, since they would otherwise show a dead code.
        renews: Map.get(params, "renews") == true
      }

      {:ok, assign(socket, registration: registration)}
    else
      {:error, %{reason: "unauthorized"}}
    end
  end

  @impl true
  def handle_info(:extend_registration, socket) do
    %{hardware_id: hardware_id, pincode: pincode, renews: renews} =
      socket.assigns.registration

    case Devices.extend_device_registration(hardware_id, pincode, max_age: renews) do
      :ok ->
        Process.send_after(self(), :extend_registration, @extend_interval)

      # Only for players that renew: they ask for a new pincode.
      :too_old ->
        push(socket, "registration:expired", %{})

      # Claimed (the device:registered broadcast follows) or replaced (e.g. a
      # retried POST /registrations, or another page with this hardware id).
      # The channel stays joined so a registered broadcast still reaches the
      # device. When no device was registered, the code on screen no longer
      # exists: players that renew fetch a new one.
      :not_found ->
        unless Devices.device_with_hardware_id?(hardware_id) do
          push(socket, "registration:expired", %{})
        end
    end

    {:noreply, socket}
  end

  # Channels can be used in a request/response fashion
  # by sending replies to requests from the client
  @impl true
  def handle_in("ping", payload, socket) do
    {:reply, {:ok, payload}, socket}
  end

  # It is also common to receive messages from the client and
  # broadcast to everyone in the current topic (register:lobby).
  @impl true
  def handle_in("shout", payload, socket) do
    broadcast(socket, "shout", payload)
    {:noreply, socket}
  end

  # Add authorization logic here as required.
  defp authorized?(hardware_id, pincode) do
    Devices.get_devices_registration(hardware_id, pincode) != nil
  end
end
