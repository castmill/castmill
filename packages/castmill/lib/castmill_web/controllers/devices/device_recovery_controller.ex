defmodule CastmillWeb.DeviceRecoveryController do
  @moduledoc """
  A device's recovery window in the dashboard: for how long a player that
  lost its credentials may recover the device (`POST /registrations` with its
  hardware id). Only admins and device managers (devices `:recover`), for at
  most 24 hours; a recovery closes it. See "Registration, pincodes and
  recovery" in `agents/systems/CASTMILL-OS.md`.
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Devices
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, action, %{"device_id" => device_id})
      when action in [:open, :close] do
    with {:ok, _} <- Ecto.UUID.cast(device_id),
         %{organization_id: org_id} <- Devices.get_device(device_id) do
      {:ok, Organizations.has_access(org_id, actor_id, "devices", :recover)}
    else
      _ -> {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash)

  @doc "PUT /dashboard/devices/:device_id/recovery `{minutes}`"
  def open(conn, %{"device_id" => device_id} = params) do
    with %{} = device <- Devices.get_device(device_id),
         {:ok, device} <- Devices.open_recovery_window(device, actor(conn), params["minutes"]) do
      json(conn, %{autorecover_until: device.autorecover_until})
    else
      nil ->
        not_found(conn)

      {:error, :invalid_duration} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{
          errors: %{
            minutes: [
              "must be a whole number of minutes from 1 to #{Devices.max_recovery_window_minutes()}"
            ]
          }
        })

      {:error, %Ecto.Changeset{} = changeset} ->
        {:error, changeset}
    end
  end

  @doc "DELETE /dashboard/devices/:device_id/recovery"
  def close(conn, %{"device_id" => device_id}) do
    with %{} = device <- Devices.get_device(device_id),
         {:ok, _device} <- Devices.close_recovery_window(device, actor(conn)) do
      json(conn, %{autorecover_until: nil})
    else
      nil -> not_found(conn)
      {:error, %Ecto.Changeset{} = changeset} -> {:error, changeset}
    end
  end

  defp actor(conn), do: conn.assigns[:current_actor] || conn.assigns[:current_user]

  defp not_found(conn), do: conn |> put_status(:not_found) |> json(%{error: "not_found"})
end
