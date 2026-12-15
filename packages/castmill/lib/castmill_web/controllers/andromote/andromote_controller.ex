defmodule CastmillWeb.AndromoteController do
  @moduledoc "Dashboard API for Andromote remote management of a device."
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Andromote
  alias Castmill.Devices
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, action, %{"device_id" => device_id}) do
    with {:ok, _} <- Ecto.UUID.cast(device_id),
         %{organization_id: org_id} <- Devices.get_device(device_id) do
      matrix_action = if action == :show, do: :show, else: :remote_access
      {:ok, Organizations.has_access(org_id, actor_id, "devices", matrix_action)}
    else
      _ -> {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  defp device_name(device_id) do
    case Devices.get_device(device_id) do
      %{name: name} -> name
      _ -> nil
    end
  end

  plug(AuthorizeDash)

  def show(conn, %{"device_id" => device_id}) do
    json(conn, Andromote.status(device_id))
  end

  def approve(conn, %{"device_id" => device_id}) do
    case Andromote.approve(device_id, user_id(conn)) do
      {:ok, _} -> json(conn, Andromote.status(device_id))
      {:error, :not_found} -> error(conn, :not_found, "not_found")
      {:error, :invalid_state} -> error(conn, :conflict, "invalid_state")
    end
  end

  def revoke(conn, %{"device_id" => device_id}) do
    case Andromote.revoke(device_id, user_id(conn)) do
      {:ok, _} -> json(conn, Andromote.status(device_id))
      {:error, :not_found} -> error(conn, :not_found, "not_found")
    end
  end

  def create_session(conn, %{"device_id" => device_id} = params) do
    user_id = user_id(conn)
    video = if is_map(params["video"]), do: params["video"], else: %{}

    case Andromote.create_session(device_id, user_id,
           ip: Andromote.client_ip(conn),
           video: video
         ) do
      {:ok, session} ->
        conn
        |> put_status(:created)
        |> json(%{
          session: %{id: session.id, status: session.status},
          token: Andromote.sign_relay_token(session.id, "viewer", user_id, root?(conn)),
          relay_path: Andromote.relay_path(),
          device_name: device_name(device_id)
        })

      {:error, :not_enrolled} ->
        error(conn, :conflict, "not_enrolled")

      {:error, :updating} ->
        error(conn, :conflict, "updating")

      {:error, _} ->
        error(conn, :conflict, "session_conflict")
    end
  end

  def session_token(conn, %{"device_id" => device_id, "id" => id}) do
    user_id = user_id(conn)

    case Andromote.get_session(id) do
      %{device_id: ^device_id, status: status, user_id: ^user_id} = session
      when status != "ended" ->
        json(conn, %{
          session: %{id: session.id, status: session.status},
          token: Andromote.sign_relay_token(session.id, "viewer", user_id, root?(conn)),
          relay_path: Andromote.relay_path()
        })

      %{device_id: ^device_id, status: "ended", end_reason: reason} ->
        error(conn, :gone, "ended", %{reason: reason})

      %{device_id: ^device_id} ->
        error(conn, :forbidden, "not_session_owner")

      _ ->
        error(conn, :not_found, "not_found")
    end
  end

  def end_session(conn, %{"device_id" => device_id, "id" => id}) do
    case Andromote.get_session(id) do
      %{device_id: ^device_id} = session ->
        Andromote.end_session(session, "stopped", user_id: user_id(conn))
        send_resp(conn, :no_content, "")

      _ ->
        error(conn, :not_found, "not_found")
    end
  end

  @doc "Asks the agent to update itself to the newest Andromote version."
  def update(conn, %{"device_id" => device_id}) do
    case Andromote.request_update(device_id, user_id(conn)) do
      {:ok, _} -> json(conn, Andromote.status(device_id))
      {:error, :not_found} -> error(conn, :not_found, "not_found")
      {:error, reason} -> error(conn, :conflict, Atom.to_string(reason))
    end
  end

  def events(conn, %{"device_id" => device_id} = params) do
    json(
      conn,
      Andromote.list_events(device_id, int(params["page"], 1), int(params["page_size"], 20))
    )
  end

  def connections(conn, %{"device_id" => device_id} = params) do
    json(conn, %{data: Andromote.list_connections(device_id, int(params["limit"], 10))})
  end

  defp user_id(conn) do
    actor = conn.assigns[:current_actor] || conn.assigns[:current_user]
    actor && actor.id
  end

  defp root?(conn) do
    actor = conn.assigns[:current_actor] || conn.assigns[:current_user]
    actor && Map.get(actor, :is_root, false) == true
  end

  defp int(nil, default), do: default

  defp int(value, default) when is_binary(value) do
    case Integer.parse(value) do
      {n, ""} -> n
      _ -> default
    end
  end

  defp int(value, _default) when is_integer(value), do: value
  defp int(_, default), do: default

  defp error(conn, status, code, extra \\ %{}) do
    conn |> put_status(status) |> json(Map.merge(%{error: code}, extra))
  end
end
