defmodule CastmillWeb.RegisterChannel do
  @moduledoc """
  Where a player waits for its pincode to be claimed.

    * `registration:<id>`: the registration's id and secret from
      `POST /registrations`. Only the player that asked for it can join.
    * `register:<hardware_id>`: for players from before registration secrets
      (bundled webOS, Android and Electron builds, the legacy adapter). The
      join needs the current pincode, a registration bound to a secret
      refuses it, and the claim's token only reaches the sockets that joined
      with the pincode that was claimed.

  See "Registration, pincodes and recovery" in `agents/systems/CASTMILL-OS.md`.
  """
  # The topics carry hardware ids, which are not logged.
  use Phoenix.Channel, log_join: false

  alias Castmill.Devices

  # How often a listening device's pincode is kept alive; well within its
  # validity (`Castmill.Devices.DevicesRegistrations.ttl_seconds/0`) and
  # within the grace a closed socket leaves (`grace_seconds/0`), so another
  # socket's close can't let a listened registration lapse.
  @extend_interval :timer.seconds(60)

  intercept(["device:registered"])

  @impl true
  def join("registration:" <> id, %{"secret" => secret}, socket) when is_binary(secret) do
    case Devices.get_device_registration_by_secret(id, secret) do
      nil ->
        # Claimed while this player wasn't listening (a reconnect, or the
        # leave and rejoin of a pincode renewal): it gets its credentials.
        handoff_claimed({:secret, id, secret}, socket)

      registration ->
        Devices.bind_device_registration(registration)
        send(self(), {:check_claim, {:secret, id, secret}})
        send(self(), :extend_registration)

        # Every player with a registration secret fetches a new pincode on
        # "registration:expired", so its registration's maximum age always
        # applies, whatever the client says.
        {:ok,
         assign(socket,
           registration: %{
             id: registration.id,
             hardware_id: registration.hardware_id,
             renews: true
           }
         )}
    end
  end

  def join("register:" <> hardware_id, %{"pincode" => pincode} = params, socket)
      when is_binary(pincode) do
    if authorized?(hardware_id, pincode) do
      # The pincode on the device's screen stays valid while the device
      # listens here. A rejoin (after sleep or an outage) revives it.
      send(self(), {:check_claim, {:pincode, hardware_id, pincode}})
      send(self(), :extend_registration)

      registration = %{
        hardware_id: hardware_id,
        pincode: String.upcase(pincode),
        # Players that handle "registration:expired" by fetching a new
        # pincode say so when they join. Older players (bundled webOS,
        # Android, legacy) don't, and their pincode is kept valid regardless
        # of its age, since they would otherwise show a dead code.
        renews: Map.get(params, "renews") == true
      }

      {:ok, assign(socket, registration: registration)}
    else
      # A player from before secrets that missed the claim of the pincode it
      # shows, if no player bound that registration to its secret.
      handoff_claimed({:pincode, hardware_id, pincode}, socket)
    end
  end

  def join(_topic, _params, _socket), do: {:error, %{reason: "unauthorized"}}

  @impl true
  def handle_info({:registered, payload}, socket) do
    push(socket, "device:registered", payload)
    {:noreply, assign(socket, :credentials_delivered, true)}
  end

  def handle_info({:check_claim, proof}, socket) do
    if socket.assigns[:credentials_delivered] do
      {:noreply, socket}
    else
      case Devices.reissue_claimed_registration(proof) do
        {:ok, device} ->
          push(socket, "device:registered", Devices.registered_payload(device, device.token))
          {:noreply, assign(socket, :credentials_delivered, true)}

        :error ->
          {:noreply, socket}
      end
    end
  end

  def handle_info(:extend_registration, socket) do
    registration = socket.assigns.registration

    case extend(registration) do
      :ok ->
        Process.send_after(self(), :extend_registration, @extend_interval)

      # Only for players that renew: they ask for a new pincode.
      :too_old ->
        push(socket, "registration:expired", %{})

      # Claimed (the device:registered broadcast follows) or replaced (the
      # registration lapsed and another request took the hardware id).
      # The channel stays joined so a registered broadcast still reaches the
      # device. When no device was registered, the code on screen no longer
      # exists: players that renew fetch a new one.
      :not_found ->
        unless Devices.device_with_hardware_id?(registration.hardware_id) do
          push(socket, "registration:expired", %{})
        end
    end

    {:noreply, socket}
  end

  # Only the sockets that joined with the claimed pincode get the token: a
  # socket that joined with an older pincode of this hardware id (e.g. a
  # stranger who once got one) doesn't.
  @impl true
  def handle_out("device:registered", payload, socket) do
    {pincode, payload} = Map.pop(payload, :__pincode)

    matches =
      case socket.assigns.registration do
        %{id: _} -> true
        %{pincode: joined} when is_binary(pincode) -> Plug.Crypto.secure_compare(joined, pincode)
        _ -> false
      end

    if matches and !socket.assigns[:credentials_delivered] do
      push(socket, "device:registered", payload)
      {:noreply, assign(socket, :credentials_delivered, true)}
    else
      {:noreply, socket}
    end
  end

  # Channels can be used in a request/response fashion
  # by sending replies to requests from the client
  @impl true
  def handle_in("ping", payload, socket) do
    {:reply, {:ok, payload}, socket}
  end

  # Nothing else is relayed (there used to be a "shout" that rebroadcast any
  # payload to the topic's listeners).
  def handle_in(_event, _payload, socket), do: {:noreply, socket}

  # The player stopped listening (reload, reboot, reinstall): its
  # registration may be replaced after a short grace, unless it rejoins.
  @impl true
  def terminate(_reason, socket) do
    case socket.assigns[:registration] do
      %{id: id} -> Devices.release_device_registration({:id, id})
      %{hardware_id: hw, pincode: pin} -> Devices.release_device_registration({:pincode, hw, pin})
      _ -> :ok
    end

    :ok
  end

  # Within `DevicesRegistrationClaim.handoff_seconds/0` of the claim, once.
  # The push follows the join's reply.
  defp handoff_claimed(proof, socket) do
    case Devices.reissue_claimed_registration(proof) do
      {:ok, device} ->
        send(self(), {:registered, Devices.registered_payload(device, device.token)})
        {:ok, assign(socket, registration: %{claimed: device.id})}

      :error ->
        {:error, %{reason: "unauthorized"}}
    end
  end

  defp extend(%{id: id, renews: renews}),
    do: Devices.extend_device_registration_by_id(id, max_age: renews)

  defp extend(%{hardware_id: hardware_id, pincode: pincode, renews: renews}),
    do: Devices.extend_device_registration(hardware_id, pincode, max_age: renews)

  # The current pincode of a registration that no player bound to a secret.
  defp authorized?(hardware_id, pincode) do
    case Devices.get_devices_registration(hardware_id, pincode) do
      %{secret_bound_at: nil} -> true
      _ -> false
    end
  end
end
