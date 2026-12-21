defmodule Castmill.DevicesJoinLockingTest do
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.DevicesFixtures
  import Castmill.LockingHelpers
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Devices
  alias Castmill.Devices.Device
  alias Castmill.Devices.DevicesRegistrationClaim
  alias Castmill.Organizations.Organization
  alias Castmill.Repo
  alias Castmill.Networks.Network
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
    network = network_fixture()
    organization = organization_fixture(%{network: network})
    {:ok, registration} = device_registration_fixture()

    {:ok, {device, token}} =
      Devices.register_device(organization.id, registration.pincode, %{name: "Join lock test"})

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)
      Repo.delete_all(from(d in Device, where: d.id == ^device.id))
      Repo.delete_all(from(o in Organization, where: o.id == ^organization.id))

      # The network's default plan refers back to it.
      Repo.update_all(from(n in Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Network, where: n.id == ^network.id))
    end)

    %{device: device, token: token}
  end

  test "a verified token cannot retire claims after its generation changes",
       %{device: fixture_device, token: token} do
    device = Devices.get_device(fixture_device.id)

    # Rehashing the same plaintext creates a new credential generation that
    # would still pass Argon2 verification if verification happened after lock.
    replacement_hash =
      Device.credential_changeset(device, token).changes.token_hash

    refute replacement_hash == device.token_hash

    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    # Otherwise it dies with the test process and stopping it below exits,
    # which skips the cleanup of the unsandboxed rows.
    Process.unlink(holder)

    on_exit(fn ->
      if Process.alive?(holder), do: GenServer.stop(holder)
    end)

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(
      holder,
      "SELECT id FROM devices WHERE id = $1 FOR UPDATE",
      [Ecto.UUID.dump!(device.id)]
    )

    task = session_async(fn -> Devices.authenticate_device_join(device.id, token) end)
    await_waiting(task)

    Postgrex.query!(
      holder,
      "UPDATE devices SET token_hash = $2 WHERE id = $1",
      [Ecto.UUID.dump!(device.id), replacement_hash]
    )

    Postgrex.query!(holder, "COMMIT", [])

    assert {:error, :unauthorized} = Task.await(task, 10_000)

    assert Repo.aggregate(
             from(c in DevicesRegistrationClaim, where: c.device_id == ^device.id),
             :count,
             :id
           ) == 1
  end
end
