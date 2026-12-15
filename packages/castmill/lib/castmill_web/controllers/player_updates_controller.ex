defmodule CastmillWeb.PlayerUpdatesController do
  @moduledoc """
  The installed and newest app and firmware versions of a device, for the
  dashboard's update hints (see `Castmill.PlayerUpdates`). Needs permission
  to view devices.
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Devices
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, :show, %{"device_id" => device_id}) do
    case Devices.get_device(device_id) do
      nil ->
        {:ok, false}

      device ->
        {:ok, Organizations.has_access(device.organization_id, actor_id, "devices", :show)}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash, %{} when action in [:show])

  @doc "GET /dashboard/devices/:device_id/updates"
  def show(conn, %{"device_id" => device_id}) do
    case Devices.get_device(device_id) do
      nil -> {:error, :not_found}
      device -> json(conn, Castmill.PlayerUpdates.updates_for(device))
    end
  end
end
