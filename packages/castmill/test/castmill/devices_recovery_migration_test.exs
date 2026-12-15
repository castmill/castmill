defmodule Castmill.DevicesRecoveryMigrationTest do
  use Castmill.DataCase, async: true

  import Castmill.DevicesFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Ecto.Query

  alias Castmill.Devices.Device
  alias Castmill.Repo
  alias Castmill.Repo.Migrations.CloseUnboundedDeviceRecoveryWindows

  unless Code.ensure_loaded?(CloseUnboundedDeviceRecoveryWindows) do
    Code.require_file(
      "../../priv/repo/migrations/20261215100000_close_unbounded_device_recovery_windows.exs",
      __DIR__
    )
  end

  test "closes every recovery window: none was opened by an admin or device manager" do
    organization = organization_fixture(%{network_id: network_fixture().id})

    [forever, week, hour, closed] =
      for _ <- 1..4, do: device_fixture(%{organization_id: organization.id})

    in_an_hour = DateTime.utc_now() |> DateTime.add(3600) |> DateTime.truncate(:second)
    in_a_week = DateTime.utc_now() |> DateTime.add(7 * 86_400) |> DateTime.truncate(:second)

    set_until(forever, ~U[9999-12-31 23:59:59Z])
    set_until(week, in_a_week)
    set_until(hour, in_an_hour)

    # One batch (the migration repeats it until no row changes).
    assert %{num_rows: 3} = Repo.query!(CloseUnboundedDeviceRecoveryWindows.close_unbounded_sql())
    assert %{num_rows: 0} = Repo.query!(CloseUnboundedDeviceRecoveryWindows.close_unbounded_sql())

    for device <- [forever, week, hour, closed], do: assert(until(device) == nil)
  end

  defp set_until(device, value) do
    from(d in Device, where: d.id == ^device.id)
    |> Repo.update_all(set: [autorecover_until: value])
  end

  defp until(device), do: Repo.get!(Device, device.id).autorecover_until
end
