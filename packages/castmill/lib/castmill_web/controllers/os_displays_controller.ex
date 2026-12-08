defmodule CastmillWeb.OsDisplaysController do
  @moduledoc """
  The "Screens" section of a Castmill OS device in the dashboard: the outputs
  of its PC and its video walls (castmill-os ADR-0013). Viewing needs
  permission to view devices; changing the layout and showing the screens'
  numbers need permission to update devices. Neither is possible on a PC
  that has devices of another organization (`Castmill.OsDisplays`).
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Devices
  alias Castmill.Organizations
  alias Castmill.OsDisplays
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, action, %{"device_id" => device_id})
      when action in [:show, :update, :identify] do
    permission = if action == :show, do: :show, else: :update

    case Devices.get_device(device_id) do
      nil ->
        {:ok, false}

      device ->
        {:ok, Organizations.has_access(device.organization_id, actor_id, "devices", permission)}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash, %{} when action in [:show, :update, :identify])

  @doc "GET /dashboard/devices/:device_id/displays"
  def show(conn, %{"device_id" => device_id}) do
    json(conn, %{displays: OsDisplays.view(Devices.get_device(device_id))})
  end

  @doc "PUT /dashboard/devices/:device_id/displays"
  def update(conn, %{"device_id" => device_id, "wall" => wall}) do
    case OsDisplays.set_wall(Devices.get_device(device_id), wall) do
      {:ok, view} -> json(conn, %{displays: view})
      {:error, reason} -> error(conn, reason)
    end
  end

  # The wall has to be named: `null` removes it, nothing at all is a mistake.
  def update(conn, _params), do: error(conn, {:invalid, "wall"})

  @doc "POST /dashboard/devices/:device_id/displays/identify"
  def identify(conn, %{"device_id" => device_id}) do
    case OsDisplays.identify(Devices.get_device(device_id)) do
      :ok -> json(conn, %{})
      {:error, reason} -> error(conn, reason)
    end
  end

  defp error(conn, :not_available),
    do: conn |> put_status(:not_found) |> json(%{error: "not_available"})

  defp error(conn, {:invalid, _}),
    do: conn |> put_status(:unprocessable_entity) |> json(%{error: "invalid"})

  defp error(conn, reason)
       when reason in [:output_in_two_walls, :output_not_available, :not_first_output, :shared_pc],
       do: conn |> put_status(:unprocessable_entity) |> json(%{error: to_string(reason)})
end
