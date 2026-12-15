defmodule Castmill.Workers.RecoveryWindowSweepTest do
  use Castmill.DataCase, async: true

  import Castmill.DevicesFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Ecto.Query

  alias Castmill.Devices.Device
  alias Castmill.Workers.RecoveryWindowSweep

  test "closes ended recovery windows and those over the 24-hour cap" do
    organization = organization_fixture(%{network_id: network_fixture().id})
    ended = device_fixture(%{organization_id: organization.id})
    open = device_fixture(%{organization_id: organization.id})
    forever = device_fixture(%{organization_id: organization.id})
    past = DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
    future = DateTime.utc_now() |> DateTime.add(3600) |> DateTime.truncate(:second)

    from(d in Device, where: d.id == ^ended.id) |> Repo.update_all(set: [autorecover_until: past])

    from(d in Device, where: d.id == ^open.id)
    |> Repo.update_all(set: [autorecover_until: future])

    from(d in Device, where: d.id == ^forever.id)
    |> Repo.update_all(set: [autorecover_until: ~U[9999-12-31 23:59:59Z]])

    assert RecoveryWindowSweep.process(
             BullMQ.Job.new("maintenance", "recovery_window_sweep", %{})
           ) == :ok

    assert Repo.get!(Device, ended.id).autorecover_until == nil
    assert Repo.get!(Device, open.id).autorecover_until == future
    assert Repo.get!(Device, forever.id).autorecover_until == nil
    assert {:ok, _} = RecoveryWindowSweep.ensure_scheduled()
  end
end
