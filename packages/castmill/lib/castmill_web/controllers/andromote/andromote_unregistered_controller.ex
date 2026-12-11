defmodule CastmillWeb.AndromoteUnregisteredController do
  @moduledoc """
  Dashboard API for Andromote installations of removed devices ("unregistered"
  devices). They belong to the organization the device was last registered in;
  only its admins and device managers may list and connect to them.
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Andromote
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, _action, %{"organization_id" => organization_id}) do
    case Ecto.UUID.cast(organization_id) do
      {:ok, org_id} -> {:ok, Andromote.can_access_unregistered?(org_id, actor_id)}
      :error -> {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash)

  def index(conn, %{"organization_id" => organization_id}) do
    json(conn, %{data: Andromote.list_unregistered(organization_id)})
  end

  def create_session(conn, %{"organization_id" => org_id, "installation_id" => id} = params) do
    user_id = user_id(conn)
    video = if is_map(params["video"]), do: params["video"], else: %{}

    # Once registered again, the device's own (team-based) access applies.
    with %{device_id: nil} = installation <- Andromote.get_organization_installation(org_id, id),
         {:ok, session} <-
           Andromote.create_installation_session(installation, user_id,
             ip: Andromote.client_ip(conn),
             video: video
           ) do
      conn
      |> put_status(:created)
      |> json(%{
        session: %{id: session.id, status: session.status},
        token: Andromote.sign_relay_token(session.id, "viewer", user_id, root?(conn)),
        relay_path: Andromote.relay_path(),
        device_name: installation.device_name
      })
    else
      {:error, :not_enrolled} -> error(conn, :conflict, "not_enrolled")
      {:error, :updating} -> error(conn, :conflict, "updating")
      {:error, _} -> error(conn, :conflict, "session_conflict")
      _ -> error(conn, :not_found, "not_found")
    end
  end

  def session_token(conn, %{"organization_id" => org_id, "installation_id" => id, "id" => sid}) do
    user_id = user_id(conn)

    case session_of(org_id, id, sid) do
      %{status: status, user_id: ^user_id} = session when status != "ended" ->
        json(conn, %{
          session: %{id: session.id, status: session.status},
          token: Andromote.sign_relay_token(session.id, "viewer", user_id, root?(conn)),
          relay_path: Andromote.relay_path()
        })

      %{status: "ended", end_reason: reason} ->
        error(conn, :gone, "ended", %{reason: reason})

      %{} ->
        error(conn, :forbidden, "not_session_owner")

      nil ->
        error(conn, :not_found, "not_found")
    end
  end

  def end_session(conn, %{"organization_id" => org_id, "installation_id" => id, "id" => sid}) do
    case session_of(org_id, id, sid) do
      %{} = session ->
        Andromote.end_session(session, "stopped", user_id: user_id(conn))
        send_resp(conn, :no_content, "")

      nil ->
        error(conn, :not_found, "not_found")
    end
  end

  # The session must belong to this organization's installation.
  defp session_of(org_id, installation_id, session_id) do
    with %{id: inst_id} <- Andromote.get_organization_installation(org_id, installation_id),
         %{installation_id: ^inst_id} = session <- Andromote.get_session(session_id) do
      session
    else
      _ -> nil
    end
  end

  defp user_id(conn) do
    actor = conn.assigns[:current_actor] || conn.assigns[:current_user]
    actor && actor.id
  end

  defp root?(conn) do
    actor = conn.assigns[:current_actor] || conn.assigns[:current_user]
    actor && Map.get(actor, :is_root, false) == true
  end

  defp error(conn, status, code, extra \\ %{}) do
    conn |> put_status(status) |> json(Map.merge(%{error: code}, extra))
  end
end
