defmodule Castmill.DevicesTest do
  use Castmill.DataCase

  @moduletag :devices_data_case

  alias Castmill.Resources

  describe "devices" do
    @describetag :devices

    alias Castmill.Devices
    alias Castmill.Devices.DevicesRegistrations

    import Castmill.NetworksFixtures
    import Castmill.OrganizationsFixtures
    import Castmill.DevicesFixtures
    import Castmill.ChannelsFixtures
    import Castmill.PlaylistsFixtures

    test "register_device/1 registers a device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      assert Devices.list_devices(%{organization_id: organization.id}) == []

      {:ok, devices_registration} = device_registration_fixture()

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]
      # Recovery is closed until an admin or device manager opens it.
      assert Devices.get_device(device.id).autorecover_until == nil
      assert {:error, :recovery_blocked} = Devices.recover_device(device.hardware_id)
    end

    for availability <- [:available, :restricted, :hidden, :missing] do
      @tag availability: availability
      test "register_device/1 creates a default playlist when intro is #{availability}", %{
        availability: availability
      } do
        network = network_fixture()
        organization = organization_fixture(%{network_id: network.id})

        intro =
          Castmill.Widgets.get_widget_by_slug("intro") ||
            widget_fixture(%{name: "Intro", slug: "intro"})

        case availability do
          :restricted ->
            {:ok, _} = Castmill.Widgets.set_widget_scope(intro, %{restricted: true})

          :hidden ->
            {:ok, _} = Castmill.Widgets.NetworkAccess.set_access(network.id, intro.id, "hidden")

          :missing ->
            Castmill.Repo.delete!(intro)

          :available ->
            :ok
        end

        {:ok, registration} = device_registration_fixture()

        assert {:ok, {device, _token}} =
                 Devices.register_device(
                   organization.id,
                   registration.pincode,
                   %{name: "Intro availability device"},
                   %{add_default_channel: true}
                 )

        channel = Castmill.Repo.get_by!(Resources.Channel, organization_id: organization.id)
        assert channel.default_playlist_id
        items = Resources.get_playlist_items(channel.default_playlist_id)

        if availability == :available do
          assert [%{widget_config: %{widget_id: widget_id}}] = items
          assert widget_id == intro.id
        else
          assert items == []
        end

        assert Devices.get_device(device.id)
      end
    end

    test "register_device/1 broadcasts flat organization and network names" do
      network = network_fixture(%{name: "Main Network"})
      organization = organization_fixture(%{network_id: network.id, name: "Main Organization"})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "register-broadcast-hw", pincode: "abc123"})

      Phoenix.PubSub.subscribe(Castmill.PubSub, "register:#{devices_registration.hardware_id}")

      assert {:ok, {_device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "broadcast device"
               })

      assert_receive %Phoenix.Socket.Broadcast{
        event: "device:registered",
        payload: %{device: payload_device}
      }

      assert payload_device.organizationName == organization.name
      assert payload_device.networkName == network.name
      refute Map.has_key?(payload_device, :organization)
      refute Map.has_key?(payload_device, :network)
    end

    test "extend_device_registration/3 keeps a pincode valid, even after it expired" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()
      expire_registration(registration)

      assert {:error, :pincode_expired} =
               Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert :ok =
               Devices.extend_device_registration(
                 registration.hardware_id,
                 String.downcase(registration.pincode)
               )

      extended = Devices.get_devices_registration(registration.hardware_id, registration.pincode)
      assert DateTime.diff(extended.expires_at, DateTime.utc_now()) > 59 * 60

      assert {:ok, {_device, _token}} =
               Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      # Claimed: nothing left to keep alive.
      assert :not_found =
               Devices.extend_device_registration(registration.hardware_id, registration.pincode)
    end

    test "extend_device_registration/3 needs the hardware id and the pincode" do
      {:ok, registration} = device_registration_fixture()

      assert :not_found =
               Devices.extend_device_registration(registration.hardware_id, "WRONGCODE1")

      assert :not_found = Devices.extend_device_registration("other-hw", registration.pincode)
      assert :not_found = Devices.extend_device_registration(registration.hardware_id, nil)
    end

    test "extend_device_registration/3 stops at the pincode's maximum age" do
      {:ok, registration} = device_registration_fixture()
      expire_registration(registration)

      created =
        DateTime.utc_now()
        |> DateTime.add(-Castmill.Devices.DevicesRegistrations.max_age_seconds() - 60)
        |> DateTime.truncate(:second)

      Castmill.Devices.DevicesRegistrations
      |> where([d], d.hardware_id == ^registration.hardware_id)
      |> Castmill.Repo.update_all(set: [inserted_at: created])

      assert :too_old =
               Devices.extend_device_registration(registration.hardware_id, registration.pincode)

      unchanged =
        Devices.get_devices_registration(registration.hardware_id, registration.pincode)

      assert DateTime.compare(unchanged.expires_at, DateTime.utc_now()) == :lt

      # Players that cannot ask for a new pincode keep theirs at any age.
      assert :ok =
               Devices.extend_device_registration(
                 registration.hardware_id,
                 registration.pincode,
                 max_age: false
               )

      extended = Devices.get_devices_registration(registration.hardware_id, registration.pincode)
      assert DateTime.compare(extended.expires_at, DateTime.utc_now()) == :gt
    end

    test "device_with_hardware_id?/1 tells whether the hardware id was registered" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      refute Devices.device_with_hardware_id?(registration.hardware_id)

      assert {:ok, _} =
               Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert Devices.device_with_hardware_id?(registration.hardware_id)
    end

    test "create_device_registration/2 returns an id and secret with the pincode" do
      {:ok, registration} = device_registration_fixture()

      assert {:ok, _} = Ecto.UUID.cast(registration.id)
      assert byte_size(registration.secret) == 43
      assert Devices.get_device_registration_by_secret(registration.id, registration.secret)
      refute Devices.get_device_registration_by_secret(registration.id, "wrong")
      refute Devices.get_device_registration_by_secret("not-a-uuid", registration.secret)

      stored = Repo.get_by(DevicesRegistrations, id: registration.id)
      assert stored.secret == nil
      assert stored.secret_hash == :crypto.hash(:sha256, registration.secret)
    end

    test "create_device_registration/2 (R3) refuses a live registration without its secret" do
      {:ok, first} = device_registration_fixture()

      assert {:error, {:registration_in_use, retry_after}} =
               device_registration_fixture(%{hardware_id: first.hardware_id})

      assert retry_after in 1..DevicesRegistrations.grace_seconds()

      wrong = [registration_id: first.id, registration_secret: "guess"]

      assert {:error, {:registration_in_use, _}} =
               Devices.create_device_registration(registration_attrs(first), wrong)

      # Untouched: the device still shows the same, valid pincode.
      assert Devices.get_devices_registration(first.hardware_id, first.pincode)
    end

    test "create_device_registration/2 (R2) renews a live registration with its secret" do
      {:ok, first} = device_registration_fixture()
      old = DateTime.utc_now() |> DateTime.add(-3600) |> DateTime.truncate(:second)
      set_registration(first, inserted_at: old)

      opts = [registration_id: first.id, registration_secret: first.secret]
      assert {:ok, renewed} = Devices.create_device_registration(registration_attrs(first), opts)

      assert renewed.id == first.id
      assert renewed.secret == first.secret
      assert renewed.pincode != first.pincode
      assert Devices.get_devices_registration(first.hardware_id, first.pincode) == nil
      stored = Devices.get_devices_registration(first.hardware_id, renewed.pincode)
      # Its issue time stays (the maximum age counts from it), and it stays
      # valid for the TTL.
      assert stored.inserted_at == old
      assert DateTime.diff(stored.expires_at, DateTime.utc_now()) > 59 * 60

      # A retry after a lost response still matches.
      assert {:ok, %{id: id}} =
               Devices.create_device_registration(registration_attrs(first), opts)

      assert id == first.id
    end

    test "create_device_registration/2 (R1) replaces a registration that is no longer live" do
      {:ok, first} = device_registration_fixture()

      set_registration(first,
        expires_at: DateTime.utc_now() |> DateTime.add(-1) |> DateTime.truncate(:second)
      )

      assert {:ok, second} = device_registration_fixture(%{hardware_id: first.hardware_id})

      assert second.id != first.id
      assert second.secret != first.secret
      assert first.pincode != second.pincode
      assert Devices.get_devices_registration(first.hardware_id, first.pincode) == nil
      assert Devices.get_devices_registration(first.hardware_id, second.pincode)
    end

    test "create_device_registration/2 preserves a handoff claim when claiming commits first" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      assert {:ok, {_device, _token}} =
               Devices.register_device(organization.id, registration.pincode, %{name: "Claimed"})

      assert {:error, {:registration_in_use, retry_after}} =
               Devices.create_device_registration(
                 registration_attrs(registration),
                 registration_id: registration.id,
                 registration_secret: registration.secret
               )

      assert retry_after in 1..DevicesRegistrations.grace_seconds()

      assert {:ok, _} =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )
    end

    test "create_device_registration/2 (R1) replaces a registration past its maximum age" do
      {:ok, first} = device_registration_fixture()
      assert :ok = Devices.extend_device_registration_by_id(first.id, max_age: false)

      set_registration(first,
        inserted_at:
          DateTime.utc_now()
          |> DateTime.add(-DevicesRegistrations.max_age_seconds() - 1)
          |> DateTime.truncate(:second)
      )

      # Its holder's secret doesn't keep it: the holder gets a new one too.
      opts = [registration_id: first.id, registration_secret: first.secret]
      assert {:ok, renewed} = Devices.create_device_registration(registration_attrs(first), opts)
      assert renewed.id != first.id

      assert {:ok, second} = device_registration_fixture(%{hardware_id: "hw-aged"})
      set_registration(second, inserted_at: ~U[2020-01-01 00:00:00Z])
      assert {:ok, third} = device_registration_fixture(%{hardware_id: "hw-aged"})
      assert third.id != second.id
    end

    test "create_device_registration/2 (R1) replaces a registration nobody keeps alive" do
      {:ok, first} = device_registration_fixture()
      assert :ok = Devices.extend_device_registration_by_id(first.id)

      # Valid for another hour (the node holding its socket died without
      # releasing it), but not refreshed for 151 s.
      set_registration(first,
        updated_at: DateTime.utc_now() |> DateTime.add(-151) |> DateTime.truncate(:second)
      )

      assert {:ok, second} = device_registration_fixture(%{hardware_id: first.hardware_id})
      assert second.id != first.id
    end

    test "create_device_registration/2 retries when the pincode is taken" do
      {:ok, taken} = device_registration_fixture(%{pincode: "TAKEN12345"})

      # The first pincode collides; the retry draws a new one.
      attrs = registration_attrs(%{hardware_id: "hw-collide", pincode: taken.pincode})
      assert {:ok, registration} = Devices.create_device_registration(attrs)
      assert registration.pincode != taken.pincode
      assert byte_size(registration.pincode) == 10
    end

    test "create_device_registration/2 refuses an overlong hardware id" do
      attrs = registration_attrs(%{hardware_id: String.duplicate("a", 256)})
      assert {:error, %Ecto.Changeset{} = changeset} = Devices.create_device_registration(attrs)
      assert changeset.errors[:hardware_id]
    end

    test "random_pincode/0 draws 10 symbols uniformly from the alphabet" do
      symbols = ~c"123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
      draws = for _ <- 1..1000, do: Devices.random_pincode()

      assert Enum.all?(draws, &(byte_size(&1) == 10))
      assert Enum.all?(draws, fn p -> Enum.all?(String.to_charlist(p), &(&1 in symbols)) end)

      # 10_000 symbols over 35 buckets: about 286 each. Loose chi-square bound
      # (34 degrees of freedom; 100 is far beyond p = 0.0001).
      counts = draws |> Enum.flat_map(&String.to_charlist/1) |> Enum.frequencies()
      assert map_size(counts) == 35
      expected = 10_000 / 35

      chi2 =
        Enum.reduce(counts, 0, fn {_, n}, acc -> acc + :math.pow(n - expected, 2) / expected end)

      assert chi2 < 100
    end

    test "pincodes come from :crypto, not :rand" do
      source = File.read!(Path.expand("../../lib/castmill/devices.ex", __DIR__))
      refute source =~ ":rand."
      assert source =~ ":crypto.strong_rand_bytes"
    end

    test "release_device_registration/1 leaves a short grace, which a rejoin undoes" do
      {:ok, registration} = device_registration_fixture()
      assert :ok = Devices.extend_device_registration_by_id(registration.id)

      assert :ok = Devices.release_device_registration({:id, registration.id})
      stored = Repo.get_by(DevicesRegistrations, id: registration.id)
      assert DateTime.diff(stored.expires_at, DateTime.utc_now()) <= 120

      assert :ok = Devices.extend_device_registration_by_id(registration.id)
      stored = Repo.get_by(DevicesRegistrations, id: registration.id)
      assert DateTime.diff(stored.expires_at, DateTime.utc_now()) > 59 * 60

      assert :ok =
               Devices.release_device_registration(
                 {:pincode, registration.hardware_id, String.downcase(registration.pincode)}
               )

      stored = Repo.get_by(DevicesRegistrations, id: registration.id)
      assert DateTime.diff(stored.expires_at, DateTime.utc_now()) <= 120
    end

    test "register_device/4 sends the token only after the commit, to the requester's topic" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      CastmillWeb.Endpoint.subscribe("registration:#{registration.id}")
      CastmillWeb.Endpoint.subscribe("register:#{registration.hardware_id}")

      assert {:ok, {device, token}} =
               Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "registration:" <> _,
        event: "device:registered",
        payload: %{device: %{id: id, token: ^token}}
      }

      assert id == device.id

      # Not bound yet: older players may listen on the hardware id topic.
      pincode = registration.pincode

      assert_receive %Phoenix.Socket.Broadcast{
        topic: "register:" <> _,
        payload: %{__pincode: ^pincode, device: %{token: ^token}}
      }
    end

    test "register_device/4 sends nothing on the hardware id topic once bound" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()
      :ok = Devices.bind_device_registration(registration)

      CastmillWeb.Endpoint.subscribe("register:#{registration.hardware_id}")
      CastmillWeb.Endpoint.subscribe("registration:#{registration.id}")

      assert {:ok, _} =
               Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert_receive %Phoenix.Socket.Broadcast{topic: "registration:" <> _}
      refute_receive %Phoenix.Socket.Broadcast{topic: "register:" <> _}, 50
    end

    test "register_device/4 sends nothing when the claim is rolled back" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()
      CastmillWeb.Endpoint.subscribe("registration:#{registration.id}")

      # No name: the device can't be created.
      assert {:error, _} = Devices.register_device(organization.id, registration.pincode, %{})
      refute_receive %Phoenix.Socket.Broadcast{}, 50
    end

    test "register_device/1 cannot register the same device twice" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      assert Devices.list_devices(%{organization_id: organization.id}) == []

      {:ok, devices_registration} = device_registration_fixture()

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]

      assert {:error, :invalid_pincode} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })
    end

    test "register_device/1 cannot register two devices with the same hardware_id" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      assert Devices.list_devices(%{organization_id: organization.id}) == []

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]

      {:ok, devices_registration} =
        device_registration_fixture(%{
          hardware_id: "some hardware id",
          pincode: "another pincode"
        })

      assert {:error, _} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "another device"
               })
    end

    test "list_devices/1 returns all devices" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]
    end

    test "update_device/1 updates the device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]

      update_attrs = %{name: "some updated name"}

      assert {:ok, device} = Devices.update_device(device, update_attrs)
      assert device.name == "some updated name"
    end

    test "delete_device/1 deletes the device and broadcasts removal notification" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_devices(%{organization_id: organization.id}) == [device]

      # Subscribe to PubSub to verify the broadcast
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")

      Devices.delete_device(device)

      # Verify the device was deleted
      assert Devices.list_devices(%{organization_id: organization.id}) == []

      # Verify that a device_removed command was broadcast
      assert_receive %{command: "device_removed"}, 1000
    end

    test "verify_device_token/2 verifies if a token is correct for a given device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert {:ok, _device} = Devices.verify_device_token(device.id, token)

      assert {:error, changeset} = Devices.update_device(device, %{token: "replacement"})
      assert Keyword.has_key?(changeset.errors, :token)
      assert {:ok, _device} = Devices.verify_device_token(device.id, token)
      assert {:error, _} = Devices.verify_device_token(device.id, "replacement")
    end

    test "recover_device/2 is blocked on the device's own IP while recovery is closed" do
      %{device: device} = registered_device()

      assert {:error, :recovery_blocked} =
               Devices.recover_device(device.hardware_id, ip: device.last_ip)
    end

    test "recover_device/2 returns a device with a valid token so the player can reconnect" do
      %{device: device, token: old_token, user: user} = registered_device()
      {:ok, _} = Devices.open_recovery_window(device, user, 60)

      assert {:ok, recovered_device} = Devices.recover_device(device.hardware_id, ip: "128.2.3.1")

      # The recovered device MUST carry a plain-text token so the controller can
      # include it in the HTTP response and the player can authenticate with it.
      assert is_binary(recovered_device.token)
      assert String.length(recovered_device.token) > 0
      assert {:ok, _} = Devices.verify_device_token(device.id, recovered_device.token)
      # The old token stops working.
      assert {:error, _} = Devices.verify_device_token(device.id, old_token)
    end

    test "recover_device/2 works once per window: it closes when the player connects" do
      %{device: device, user: user, organization: organization} = registered_device()
      {:ok, _} = Devices.open_recovery_window(device, user, 60)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      assert {:ok, _} = Devices.recover_device(device.hardware_id, ip: "128.2.3.1")
      assert "recovery_used" in event_codes(device)

      assert [%{metadata: %{"device_id" => device_id}, link: link}] =
               notifications(organization, "device_recovered")

      assert device_id == device.id
      assert link == "/org/#{organization.id}/devices?itemId=#{device.id}"

      # The response may be lost: until the player connects it can ask again.
      assert {:ok, recovered} = Devices.recover_device(device.hardware_id, ip: "128.2.3.1")
      assert Devices.get_device(device.id).autorecover_until
      assert length(notifications(organization, "device_recovered")) == 2

      {:ok, stale_join} = Devices.verify_device_token(device.id, recovered.token)

      assert {:ok, latest_recovery} =
               Devices.recover_device(device.hardware_id, ip: "128.2.3.1")

      # A token from the prior issuance cannot complete the newer recovery.
      assert :ok = Devices.complete_recovery(stale_join)
      assert Devices.get_device(device.id).autorecover_until

      {:ok, joined} = Devices.verify_device_token(device.id, latest_recovery.token)
      assert :ok = Devices.complete_recovery(joined)
      assert_receive %{autorecover_until: nil}

      stored = Devices.get_device(device.id)
      assert stored.autorecover_until == nil
      assert stored.recovery_issued_at == nil
      assert "recovery_completed" in event_codes(device)

      assert {:error, :recovery_blocked} =
               Devices.recover_device(device.hardware_id, ip: "128.2.3.1")

      assert length(notifications(organization, "device_recovered")) == 3

      # A later join is an ordinary one.
      assert :ok = Devices.complete_recovery(stored)
      assert length(notifications(organization, "device_recovered")) == 3
    end

    test "recover_device/2 refuses a window longer than 24 hours" do
      %{device: device} = registered_device()

      # Written by an older release (its default) during a rolling deploy.
      from(d in Devices.Device, where: d.id == ^device.id)
      |> Repo.update_all(set: [autorecover_until: ~U[9999-12-31 23:59:59Z]])

      assert {:error, :recovery_blocked} =
               Devices.recover_device(device.hardware_id, ip: "1.2.3.4")

      assert Devices.expire_recovery_windows() == 1
      assert Devices.get_device(device.id).autorecover_until == nil
      assert "recovery_window_capped" in event_codes(device)
    end

    test "reissue_claimed_registration/1 needs the requester's proof, once, in time" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      {:ok, {device, claim_token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert :error = Devices.reissue_claimed_registration({:secret, registration.id, "wrong"})

      assert :error =
               Devices.reissue_claimed_registration(
                 {:pincode, registration.hardware_id, "WRONGCODE1"}
               )

      Phoenix.PubSub.subscribe(
        Castmill.PubSub,
        Devices.credentials_revocation_topic(device.id)
      )

      assert {:ok, reissued} =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )

      assert reissued.id == device.id
      assert {:ok, _} = Devices.verify_device_token(device.id, reissued.token)
      assert {:error, _} = Devices.verify_device_token(device.id, claim_token)
      assert_receive %{event: "credentials_revoked"}
      assert "registration_resent" in event_codes(device)

      assert :error =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )

      assert :error =
               Devices.reissue_claimed_registration(
                 {:pincode, registration.hardware_id, registration.pincode}
               )
    end

    test "an authenticated device join retires its registration claim" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      {:ok, {device, token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert {:ok, joined} = Devices.authenticate_device_join(device.id, token)
      assert joined.token_hash == Devices.get_device(device.id).token_hash

      assert :error =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )

      assert :error =
               Devices.reissue_claimed_registration(
                 {:pincode, registration.hardware_id, registration.pincode}
               )
    end

    test "claim reissue is bound to the token generation created by the claim" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      {:ok, {device, _token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      from(d in Devices.Device, where: d.id == ^device.id)
      |> Repo.update_all(set: [token_hash: "a-different-token-generation"])

      assert :error =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )
    end

    test "recovery retires a pending registration claim" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()

      {:ok, {device, _token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      user = user_fixture()
      {:ok, _} = Devices.open_recovery_window(device, user, 60)
      assert {:ok, _} = Devices.recover_device(device.hardware_id)

      assert :error =
               Devices.reissue_claimed_registration(
                 {:secret, registration.id, registration.secret}
               )
    end

    test "purge_registration_claims/1 deletes claims past the handoff time" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, registration} = device_registration_fixture()
      {:ok, _} = Devices.register_device(organization.id, registration.pincode, %{name: "d"})

      assert Devices.purge_registration_claims() == 0

      later =
        DateTime.add(DateTime.utc_now(), Devices.DevicesRegistrationClaim.handoff_seconds() + 1)

      assert Devices.purge_registration_claims(later) == 1
    end

    test "recover_device/2 is blocked once the window ended" do
      %{device: device} = registered_device()
      past = DateTime.utc_now() |> DateTime.add(-1) |> DateTime.truncate(:second)

      from(d in Devices.Device, where: d.id == ^device.id)
      |> Repo.update_all(set: [autorecover_until: past])

      assert {:error, :recovery_blocked} =
               Devices.recover_device(device.hardware_id, ip: "1.2.3.4")
    end

    test "recover_device/2 records a blocked attempt at most once an hour" do
      Castmill.RateLimiter.clear()
      %{device: device} = registered_device()

      for _ <- 1..3, do: Devices.recover_device(device.hardware_id, ip: "1.2.3.4")

      assert Enum.count(event_codes(device), &(&1 == "recovery_blocked")) == 1
    end

    test "recover_device/2 closes the sockets joined with the old token" do
      %{device: device, user: user} = registered_device()
      {:ok, _} = Devices.open_recovery_window(device, user, 60)

      Phoenix.PubSub.subscribe(
        Castmill.PubSub,
        Devices.credentials_revocation_topic(device.id)
      )

      assert {:ok, _} = Devices.recover_device(device.hardware_id, ip: "1.2.3.4")
      assert_receive %{event: "credentials_revoked", token_hash: hash}
      assert is_binary(hash)
    end

    test "recover_device/2 with an unknown hardware id" do
      assert {:error, :not_found} = Devices.recover_device("unknown-hw", ip: "1.2.3.4")
    end

    test "open_recovery_window/3 allows 1 minute to 24 hours, and records who" do
      %{device: device, user: user} = registered_device()

      assert {:error, :invalid_duration} = Devices.open_recovery_window(device, user, 0)
      assert {:error, :invalid_duration} = Devices.open_recovery_window(device, user, 1441)
      assert {:error, :invalid_duration} = Devices.open_recovery_window(device, user, "60")

      assert {:ok, device} = Devices.open_recovery_window(device, user, 1440)
      assert_in_delta DateTime.diff(device.autorecover_until, DateTime.utc_now()), 86_400, 5

      assert {:ok, device} = Devices.close_recovery_window(device, user)
      assert device.autorecover_until == nil

      assert ["recovery_window_closed", "recovery_window_opened"] =
               device |> event_codes() |> Enum.filter(&String.starts_with?(&1, "recovery_window"))
    end

    test "expire_recovery_windows/1 closes ended windows and records it" do
      %{device: device, user: user} = registered_device()
      {:ok, _} = Devices.open_recovery_window(device, user, 1)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "device_updates:#{device.id}")

      assert Devices.expire_recovery_windows(DateTime.utc_now()) == 0
      assert Devices.expire_recovery_windows(DateTime.add(DateTime.utc_now(), 120)) == 1
      assert Devices.get_device(device.id).autorecover_until == nil
      assert "recovery_window_expired" in event_codes(device)
      assert_receive %{autorecover_until: nil}
    end

    test "add_channel/2 adds a channel to a device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_channels(device.id) == []

      channel =
        channel_fixture(%{organization_id: organization.id, timezone: "America/Sao_Paulo"})

      Devices.add_channel(device.id, channel.id)

      assert [
               %Castmill.Resources.Channel{
                 id: id,
                 inserted_at: inserted_at,
                 name: name,
                 organization_id: organization_id,
                 timezone: timezone
               }
             ] = Devices.list_channels(device.id)

      assert id == channel.id
      assert inserted_at == channel.inserted_at
      assert name == channel.name
      assert organization_id == channel.organization_id
      assert timezone == channel.timezone
    end

    test "list_channels_with_playback/2 adds what each channel plays and how many devices use it" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      device = device_fixture(%{organization_id: organization.id})
      other_device = device_fixture(%{organization_id: organization.id})

      morning = playlist_fixture(%{organization_id: organization.id, name: "Morning"})
      lunch = playlist_fixture(%{organization_id: organization.id, name: "Lunch menu"})

      own =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "UTC",
          default_playlist_id: morning.id
        })

      shared =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "UTC",
          default_playlist_id: morning.id
        })

      now = ~U[2025-01-15 12:00:00Z]

      channel_entry_fixture(shared.id, %{
        start: DateTime.add(now, -3600),
        end: DateTime.add(now, 3600),
        playlist_id: lunch.id
      })

      Devices.add_channel(device.id, own.id)
      Devices.add_channel(device.id, shared.id)
      Devices.add_channel(other_device.id, shared.id)

      assert [own_result, shared_result] = Devices.list_channels_with_playback(device.id, now)

      assert %{
               id: own_id,
               default_playlist_name: "Morning",
               current_playlist_name: "Morning",
               current_playlist_id: morning_id,
               scheduled: false,
               device_count: 1
             } = own_result

      assert own_id == own.id
      assert morning_id == morning.id

      assert %{
               default_playlist_name: "Morning",
               current_playlist_name: "Lunch menu",
               current_playlist_id: lunch_id,
               scheduled: true,
               device_count: 2
             } = shared_result

      assert lunch_id == lunch.id
    end

    test "remove_channel/2 removes channel from device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_channels(device.id) == []

      channel =
        channel_fixture(%{organization_id: organization.id, timezone: "America/Sao_Paulo"})

      Devices.add_channel(device.id, channel.id)

      assert [
               %Castmill.Resources.Channel{
                 id: id,
                 inserted_at: inserted_at,
                 name: name,
                 organization_id: organization_id,
                 timezone: timezone
               }
             ] = Devices.list_channels(device.id)

      assert id == channel.id
      assert inserted_at == channel.inserted_at
      assert name == channel.name
      assert organization_id == channel.organization_id
      assert timezone == channel.timezone

      Devices.remove_channel(device.id, channel.id)

      assert Devices.list_channels(device.id) == []
    end

    test "has_access_to_channel_entry/2 checks if a device has access to a given channel entry" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_channels(device.id) == []

      channel =
        channel_fixture(%{organization_id: organization.id, timezone: "America/Sao_Paulo"})

      playlist = playlist_fixture(%{organization_id: organization.id})

      entry_attrs = %{
        "name" => "some entry name",
        "start" => DateTime.to_unix(~U[2005-05-05 19:59:03Z]),
        "end" => DateTime.to_unix(~U[2005-05-05 21:59:03Z]),
        "playlist_id" => playlist.id
      }

      assert {:ok, entry} = Resources.add_channel_entry(channel.id, entry_attrs)

      assert Devices.has_access_to_channel_entry(device.id, entry.id) == false

      Devices.add_channel(device.id, channel.id)

      assert Devices.has_access_to_channel_entry(device.id, entry.id)

      Devices.remove_channel(device.id, channel.id)

      assert Devices.has_access_to_channel_entry(device.id, entry.id) == false
    end

    test "has_access_to_playlist/2 checks if a device has access to a given playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_channels(device.id) == []

      channel =
        channel_fixture(%{organization_id: organization.id, timezone: "America/Sao_Paulo"})

      playlist = playlist_fixture(%{organization_id: organization.id})

      entry_attrs = %{
        "name" => "some entry name",
        "start" => DateTime.to_unix(~U[2005-05-05 19:59:03Z]),
        "end" => DateTime.to_unix(~U[2005-05-05 21:59:03Z]),
        "timezone" => "Europe/Stockholm",
        "playlist_id" => playlist.id
      }

      assert {:ok, _entry} = Resources.add_channel_entry(channel.id, entry_attrs)

      assert Devices.has_access_to_playlist(device.id, playlist.id) == false

      Devices.add_channel(device.id, channel.id)

      assert Devices.has_access_to_playlist(device.id, playlist.id)

      Devices.remove_channel(device.id, channel.id)

      assert Devices.has_access_to_playlist(device.id, playlist.id) == false
    end

    test "has_access_to_playlist/2 checks if a device has access to a default playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{
          hardware_id: "default-playlist-hw-id",
          pincode: "default123"
        })

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "device with default playlist"
               })

      assert Devices.list_channels(device.id) == []

      # Create a playlist to be used as default
      default_playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Default Playlist"})

      # Create a channel with the default playlist
      channel =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "America/Sao_Paulo",
          default_playlist_id: default_playlist.id
        })

      # Device should not have access before channel is assigned
      assert Devices.has_access_to_playlist(device.id, default_playlist.id) == false

      # Assign channel to device
      Devices.add_channel(device.id, channel.id)

      # Now device should have access to the default playlist
      assert Devices.has_access_to_playlist(device.id, default_playlist.id)

      # Remove channel from device
      Devices.remove_channel(device.id, channel.id)

      # Device should no longer have access
      assert Devices.has_access_to_playlist(device.id, default_playlist.id) == false
    end

    test "has_access_to_playlist/2 grants access through either channel entry or default playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{
          hardware_id: "combined-access-hw-id",
          pincode: "combined123"
        })

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "device with combined access"
               })

      # Create two playlists
      default_playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Default Playlist"})

      entry_playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Entry Playlist"})

      # Create a channel with one playlist as default
      channel =
        channel_fixture(%{
          organization_id: organization.id,
          timezone: "Europe/Stockholm",
          default_playlist_id: default_playlist.id
        })

      # Add a channel entry with the other playlist
      entry_attrs = %{
        "name" => "scheduled entry",
        "start" => DateTime.to_unix(~U[2025-01-01 10:00:00Z]),
        "end" => DateTime.to_unix(~U[2025-01-01 18:00:00Z]),
        "playlist_id" => entry_playlist.id
      }

      assert {:ok, _entry} = Resources.add_channel_entry(channel.id, entry_attrs)

      # Assign channel to device
      Devices.add_channel(device.id, channel.id)

      # Device should have access to both playlists
      assert Devices.has_access_to_playlist(device.id, default_playlist.id)
      assert Devices.has_access_to_playlist(device.id, entry_playlist.id)

      # Create an unrelated playlist
      unrelated_playlist =
        playlist_fixture(%{organization_id: organization.id, name: "Unrelated"})

      # Device should NOT have access to unrelated playlist
      assert Devices.has_access_to_playlist(device.id, unrelated_playlist.id) == false
    end

    test "add_channel/2 can assign multiple channels to a device" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      assert Devices.list_channels(device.id) == []

      # Create multiple channels
      channel1 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 1",
          timezone: "America/New_York"
        })

      channel2 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 2",
          timezone: "Europe/London"
        })

      channel3 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 3",
          timezone: "Asia/Tokyo"
        })

      # Add all three channels to the device
      Devices.add_channel(device.id, channel1.id)
      Devices.add_channel(device.id, channel2.id)
      Devices.add_channel(device.id, channel3.id)

      # Verify all channels are assigned
      assigned_channels = Devices.list_channels(device.id)
      assert length(assigned_channels) == 3

      channel_ids = Enum.map(assigned_channels, & &1.id)
      assert channel1.id in channel_ids
      assert channel2.id in channel_ids
      assert channel3.id in channel_ids
    end

    test "add_channel/2 prevents adding the same channel twice" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      channel =
        channel_fixture(%{organization_id: organization.id, timezone: "America/Sao_Paulo"})

      # Add channel first time - should succeed
      assert {:ok, _} = Devices.add_channel(device.id, channel.id)
      assert length(Devices.list_channels(device.id)) == 1

      # Try to add the same channel again - should raise constraint error
      assert_raise Ecto.ConstraintError, fn ->
        Devices.add_channel(device.id, channel.id)
      end

      # Verify we still only have one channel (not duplicated)
      assert length(Devices.list_channels(device.id)) == 1
    end

    test "remove_channel/2 with multiple channels removes only the specified channel" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      {:ok, devices_registration} =
        device_registration_fixture(%{hardware_id: "some hardware id", pincode: "some pincode"})

      assert {:ok, {device, _token}} =
               Devices.register_device(organization.id, devices_registration.pincode, %{
                 name: "some device"
               })

      # Create and add multiple channels
      channel1 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 1",
          timezone: "America/New_York"
        })

      channel2 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 2",
          timezone: "Europe/London"
        })

      channel3 =
        channel_fixture(%{
          organization_id: organization.id,
          name: "Channel 3",
          timezone: "Asia/Tokyo"
        })

      Devices.add_channel(device.id, channel1.id)
      Devices.add_channel(device.id, channel2.id)
      Devices.add_channel(device.id, channel3.id)

      assert length(Devices.list_channels(device.id)) == 3

      # Remove one channel
      Devices.remove_channel(device.id, channel2.id)

      # Verify only 2 channels remain
      remaining_channels = Devices.list_channels(device.id)
      assert length(remaining_channels) == 2

      channel_ids = Enum.map(remaining_channels, & &1.id)
      assert channel1.id in channel_ids
      assert channel3.id in channel_ids
      refute channel2.id in channel_ids
    end

    defp registered_device do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      user = user_fixture()
      {:ok, registration} = device_registration_fixture()

      {:ok, {device, token}} =
        Devices.register_device(organization.id, registration.pincode, %{name: "some device"})

      %{device: device, token: token, user: user, organization: organization}
    end

    defp event_codes(device) do
      Devices.list_devices_events(%{
        device_id: device.id,
        page: 1,
        page_size: 100,
        key: "timestamp",
        direction: "descending"
      })
      |> Enum.map(& &1.code)
      |> Enum.reject(&is_nil/1)
    end

    defp notifications(organization, type) do
      Castmill.Notifications.list_organization_notifications(organization.id)
      |> Enum.filter(&(&1.type == type))
    end

    defp registration_attrs(registration) do
      %{
        version: "1.0.0",
        device_ip: "192.168.1.2",
        hardware_id: registration.hardware_id,
        timezone: "Europe/Amsterdam",
        user_agent: "some user agent"
      }
      |> Map.merge(Map.take(registration, [:pincode]))
    end

    defp set_registration(registration, fields) do
      from(r in DevicesRegistrations, where: r.hardware_id == ^registration.hardware_id)
      |> Repo.update_all(set: fields)
    end
  end

  describe "schedule_to_timers/1" do
    alias Castmill.Devices

    test "returns empty timers for nil" do
      assert Devices.schedule_to_timers(nil) == %{on: [], off: []}
    end

    test "returns empty timers for empty list" do
      assert Devices.schedule_to_timers([]) == %{on: [], off: []}
    end

    test "converts a basic schedule entry to on/off timers" do
      entries = [
        %{
          "startHour" => 8,
          "startMinute" => 0,
          "endHour" => 17,
          "endMinute" => 0,
          "days" => [0, 1, 2, 3, 4]
        }
      ]

      result = Devices.schedule_to_timers(entries)

      assert length(result.on) == 1
      assert length(result.off) == 1

      [on_timer] = result.on
      assert on_timer.hours == 8
      assert on_timer.minutes == 0
      assert Enum.sort(on_timer.weekDays) == ["FRI", "MON", "THU", "TUE", "WED"]

      [off_timer] = result.off
      assert off_timer.hours == 17
      assert off_timer.minutes == 0
      assert Enum.sort(off_timer.weekDays) == ["FRI", "MON", "THU", "TUE", "WED"]
    end

    test "normalizes endHour 24 to 0:00 on the next day with shifted weekdays" do
      # Mon-Fri schedule ending at 24:00 (midnight)
      entries = [
        %{
          "startHour" => 8,
          "startMinute" => 0,
          "endHour" => 24,
          "endMinute" => 0,
          "days" => [0, 1, 2, 3, 4]
        }
      ]

      result = Devices.schedule_to_timers(entries)

      [on_timer] = result.on
      assert on_timer.hours == 8
      assert on_timer.minutes == 0
      assert Enum.sort(on_timer.weekDays) == ["FRI", "MON", "THU", "TUE", "WED"]

      # Off timer should be at 0:00 with weekdays shifted by +1 (Tue-Sat)
      [off_timer] = result.off
      assert off_timer.hours == 0
      assert off_timer.minutes == 0
      assert Enum.sort(off_timer.weekDays) == ["FRI", "SAT", "THU", "TUE", "WED"]
    end

    test "normalizes endHour 24 wraps Sunday to Monday" do
      # Sunday (6) schedule ending at 24:00 should wrap to Monday (0)
      entries = [
        %{"startHour" => 9, "startMinute" => 0, "endHour" => 24, "endMinute" => 0, "days" => [6]}
      ]

      result = Devices.schedule_to_timers(entries)

      [on_timer] = result.on
      assert on_timer.hours == 9
      assert Enum.sort(on_timer.weekDays) == ["SUN"]

      # Sunday + 1 = day 0 = Monday
      [off_timer] = result.off
      assert off_timer.hours == 0
      assert off_timer.minutes == 0
      assert off_timer.weekDays == ["MON"]
    end

    test "merges timers with the same hour across entries" do
      entries = [
        %{
          "startHour" => 8,
          "startMinute" => 0,
          "endHour" => 17,
          "endMinute" => 0,
          "days" => [0, 1, 2]
        },
        %{
          "startHour" => 8,
          "startMinute" => 0,
          "endHour" => 17,
          "endMinute" => 0,
          "days" => [3, 4]
        }
      ]

      result = Devices.schedule_to_timers(entries)

      # Should merge into single on/off timers
      assert length(result.on) == 1
      assert length(result.off) == 1

      [on_timer] = result.on
      assert Enum.sort(on_timer.weekDays) == ["FRI", "MON", "THU", "TUE", "WED"]
    end

    test "unwraps entries map format" do
      schedule = %{
        "entries" => [
          %{
            "startHour" => 9,
            "startMinute" => 30,
            "endHour" => 18,
            "endMinute" => 0,
            "days" => [0]
          }
        ]
      }

      result = Devices.schedule_to_timers(schedule)

      [on_timer] = result.on
      assert on_timer.hours == 9
      assert on_timer.minutes == 30
    end

    test "MON-FRI 23-24 and TUE-SAT 00-03 merge into continuous 23-03 schedule" do
      # Entry 1: MON-FRI 23:00-24:00
      #   on@23:00 [MON..FRI], off@0:00 [TUE..SAT] (day-shifted)
      # Entry 2: TUE-SAT 00:00-03:00
      #   on@0:00 [TUE..SAT], off@3:00 [TUE..SAT]
      #
      # The on@0:00 and off@0:00 both have [TUE..SAT], so they cancel out.
      # Result: on@23:00 [MON..FRI], off@3:00 [TUE..SAT]
      entries = [
        %{
          "startHour" => 23,
          "startMinute" => 0,
          "endHour" => 24,
          "endMinute" => 0,
          "days" => [0, 1, 2, 3, 4]
        },
        %{
          "startHour" => 0,
          "startMinute" => 0,
          "endHour" => 3,
          "endMinute" => 0,
          "days" => [1, 2, 3, 4, 5]
        }
      ]

      result = Devices.schedule_to_timers(entries)

      # Only one on timer remains: 23:00 MON-FRI
      assert length(result.on) == 1
      [on_timer] = result.on
      assert on_timer.hours == 23
      assert on_timer.minutes == 0
      assert Enum.sort(on_timer.weekDays) == ["FRI", "MON", "THU", "TUE", "WED"]

      # Only one off timer remains: 03:00 TUE-SAT (midnight ones cancelled)
      assert length(result.off) == 1
      [off_timer] = result.off
      assert off_timer.hours == 3
      assert off_timer.minutes == 0
      assert Enum.sort(off_timer.weekDays) == ["FRI", "SAT", "THU", "TUE", "WED"]
    end

    test "week wrap-around: SUN 23-24 and MON 00-03 merge across week boundary" do
      # Entry 1: SUN 23:00-24:00
      #   on@23:00 [SUN], off@0:00 [MON] (day 6+1=0=MON)
      # Entry 2: MON 00:00-03:00
      #   on@0:00 [MON], off@3:00 [MON]
      #
      # on@0:00[MON] and off@0:00[MON] cancel → player on from SUN 23 to MON 03
      entries = [
        %{
          "startHour" => 23,
          "startMinute" => 0,
          "endHour" => 24,
          "endMinute" => 0,
          "days" => [6]
        },
        %{"startHour" => 0, "startMinute" => 0, "endHour" => 3, "endMinute" => 0, "days" => [0]}
      ]

      result = Devices.schedule_to_timers(entries)

      # Only on@23:00 SUN remains
      assert length(result.on) == 1
      [on_timer] = result.on
      assert on_timer.hours == 23
      assert on_timer.weekDays == ["SUN"]

      # Only off@3:00 MON remains (midnight pair cancelled)
      assert length(result.off) == 1
      [off_timer] = result.off
      assert off_timer.hours == 3
      assert off_timer.weekDays == ["MON"]
    end

    test "partial weekday overlap cancels only matching days" do
      # Entry 1: MON-WED 23:00-24:00
      #   off@0:00 [TUE,WED,THU]
      # Entry 2: TUE-SAT 00:00-03:00
      #   on@0:00 [TUE,WED,THU,FRI,SAT]
      #
      # Overlap at 0:00 is [TUE,WED,THU] → cancel those
      # Remaining: on@0:00 [FRI,SAT], off@0:00 is empty (deleted)
      entries = [
        %{
          "startHour" => 23,
          "startMinute" => 0,
          "endHour" => 24,
          "endMinute" => 0,
          "days" => [0, 1, 2]
        },
        %{
          "startHour" => 0,
          "startMinute" => 0,
          "endHour" => 3,
          "endMinute" => 0,
          "days" => [1, 2, 3, 4, 5]
        }
      ]

      result = Devices.schedule_to_timers(entries)

      # on timers: 23:00 [MON,TUE,WED] and 0:00 [FRI,SAT] (remaining after cancel)
      on_by_hour = Map.new(result.on, fn t -> {t.hours, t} end)
      assert Enum.sort(on_by_hour[23].weekDays) == ["MON", "TUE", "WED"]
      assert Enum.sort(on_by_hour[0].weekDays) == ["FRI", "SAT"]

      # off timers: only 3:00 [TUE-SAT] (midnight ones fully cancelled)
      off_by_hour = Map.new(result.off, fn t -> {t.hours, t} end)
      assert off_by_hour[0] == nil
      assert Enum.sort(off_by_hour[3].weekDays) == ["FRI", "SAT", "THU", "TUE", "WED"]
    end
  end

  describe "network device limit" do
    alias Castmill.Devices
    alias Castmill.Networks

    import Castmill.NetworksFixtures
    import Castmill.OrganizationsFixtures
    import Castmill.DevicesFixtures

    defp device_attrs(organization) do
      %{
        organization_id: organization.id,
        name: "Screen",
        last_ip: "192.168.1.2",
        hardware_id: "hw-#{System.unique_integer([:positive])}",
        token: "token-#{System.unique_integer([:positive])}",
        user_agent: "some user agent",
        timezone: "Europe/Amsterdam",
        version: "1.0.0"
      }
    end

    test "counts the devices of all the network's organizations together" do
      network = network_fixture()
      org_a = organization_fixture(%{network_id: network.id, name: "Organization A"})
      org_b = organization_fixture(%{network_id: network.id, name: "Organization B"})
      {:ok, _} = Networks.set_device_limit(network, 2)

      assert {:ok, _} = Devices.create_device(device_attrs(org_a))
      assert {:ok, _} = Devices.create_device(device_attrs(org_b))
      assert {:error, :quota_exceeded} = Devices.create_device(device_attrs(org_a))

      assert Devices.count_network_devices(network.id) == 2
    end

    test "does not limit networks without a limit or other networks" do
      network = network_fixture()
      other_network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      other_organization = organization_fixture(%{network_id: other_network.id})
      {:ok, _} = Networks.set_device_limit(other_network, 0)

      assert {:ok, _} = Devices.create_device(device_attrs(organization))
      assert {:ok, _} = Devices.create_device(device_attrs(organization))
      assert {:error, :quota_exceeded} = Devices.create_device(device_attrs(other_organization))
    end

    test "applies to registrations and keeps the pincode when refused" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      {:ok, _} = Networks.set_device_limit(network, 1)
      {:ok, _} = Devices.create_device(device_attrs(organization))

      {:ok, registration} = device_registration_fixture()

      assert {:error, :quota_exceeded} =
               Devices.register_device(organization.id, registration.pincode, %{name: "New"})

      assert Repo.get_by(Castmill.Devices.DevicesRegistrations, pincode: registration.pincode)

      {:ok, network} = Networks.set_device_limit(Repo.reload!(network), 2)
      assert network.max_devices == 2

      assert {:ok, {_device, _token}} =
               Devices.register_device(organization.id, registration.pincode, %{name: "New"})
    end

    test "cannot be changed through the network settings" do
      network = network_fixture()
      changeset = Castmill.Networks.Network.changeset(network, %{"max_devices" => 1_000})

      refute Map.has_key?(changeset.changes, :max_devices)
    end

    test "rejects negative limits and allows removing the limit" do
      network = network_fixture()

      assert {:error, changeset} = Networks.set_device_limit(network, -1)
      assert %{max_devices: [_]} = errors_on(changeset)
      assert {:ok, %{max_devices: nil}} = Networks.set_device_limit(network, nil)
    end
  end

  defp expire_registration(registration) do
    expired = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)

    Castmill.Devices.DevicesRegistrations
    |> where([d], d.hardware_id == ^registration.hardware_id)
    |> Castmill.Repo.update_all(set: [expires_at: expired])
  end
end
