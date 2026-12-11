defmodule CastmillWeb.AndromoteDeviceController do
  @moduledoc """
  Device-side Andromote API: enrollment and the heartbeat/long poll for
  session requests. See `agents/systems/ANDROMOTE.md`.
  """
  use CastmillWeb, :controller

  alias Castmill.Andromote
  alias Castmill.Andromote.Notifier

  # Below the common 60 s idle timeout of proxies and the HTTP server.
  @max_wait_s 50
  @enroll_limit_per_minute 20

  def enroll(conn, params) do
    ip = Andromote.client_ip(conn)

    with :ok <- Castmill.RateLimiter.allow({:andromote_enroll, ip}, @enroll_limit_per_minute) do
      case Andromote.enroll(params, ip) do
        {:active, installation, token} ->
          json(conn, %{status: "active", device_id: installation.device_id, token: token})

        {:pending, installation} ->
          conn
          |> put_status(:accepted)
          |> json(%{status: "pending", device_id: installation.device_id})

        {:error, :unknown_device} ->
          conn |> put_status(:not_found) |> json(%{status: "unknown_device"})

        {:error, :revoked} ->
          conn |> put_status(:forbidden) |> json(%{status: "revoked"})

        {:error, :invalid} ->
          conn |> put_status(:bad_request) |> json(%{status: "invalid"})
      end
    else
      {:error, :rate_limited} ->
        conn |> put_status(:too_many_requests) |> json(%{status: "rate_limited"})
    end
  end

  def poll(conn, params) do
    case authenticate(conn) do
      nil ->
        conn |> put_status(:unauthorized) |> json(%{status: "unauthorized"})

      installation ->
        ip = Andromote.client_ip(conn)
        installation = Andromote.heartbeat(installation, params, ip)
        # Keyed by installation: a removed device's installation is still polled.
        installation_id = installation.id
        topic = Andromote.installation_topic(installation_id)

        # Subscribe before checking so a request in between is not missed.
        :ok = Notifier.subscribe(topic)

        session =
          case Andromote.open_session(installation_id) do
            nil ->
              if Andromote.update_waiting?(installation),
                do: nil,
                else: wait_for_session(installation_id, wait_ms(params))

            session ->
              session
          end

        Notifier.unsubscribe(topic)

        cond do
          # The token may have been rotated or revoked while waiting; do not hand out a
          # relay grant for a session to a request with a stale token.
          session && not still_authenticated?(conn, installation_id) ->
            conn |> put_status(:unauthorized) |> json(%{status: "unauthorized"})

          session ->
            json(conn, %{session: Andromote.device_session_payload(session)})

          true ->
            json(conn, idle_response(installation_id))
        end
    end
  end

  # No session: the update to install, if one was requested (old agents ignore it).
  defp idle_response(installation_id) do
    case Andromote.get_installation_by_id(installation_id) do
      %{} = installation ->
        case Andromote.device_update_payload(installation) do
          nil -> %{session: nil, poll_interval: 1}
          update -> %{session: nil, poll_interval: 1, update: update}
        end

      nil ->
        %{session: nil, poll_interval: 1}
    end
  end

  @doc """
  Checks a token without recording a poll. A new agent version calls it from
  its preflight, before it is installed.
  """
  def ping(conn, _params) do
    case authenticate(conn) do
      nil -> conn |> put_status(:unauthorized) |> json(%{status: "unauthorized"})
      _installation -> json(conn, %{status: "ok"})
    end
  end

  defp wait_for_session(_installation_id, 0), do: nil

  defp wait_for_session(installation_id, ms) do
    receive do
      {:andromote, "session_requested", _} -> Andromote.open_session(installation_id)
      {:andromote, "update_requested", _} -> nil
    after
      ms -> nil
    end
  end

  defp wait_ms(%{"wait" => wait}) when is_integer(wait),
    do: (wait |> max(0) |> min(@max_wait_s)) * 1000

  defp wait_ms(_), do: 0

  defp still_authenticated?(conn, installation_id) do
    match?(%{id: ^installation_id}, authenticate(conn))
  end

  defp authenticate(conn) do
    case get_req_header(conn, "authorization") do
      ["Bearer " <> token] -> Andromote.authenticate_token(String.trim(token))
      _ -> nil
    end
  end
end
