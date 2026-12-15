defmodule CastmillWeb.LegacyPlayerController do
  use CastmillWeb, :controller

  require Logger

  @max_log_bytes 32_768
  @max_log_entries 50

  def index(conn, _params) do
    case CastmillWeb.LegacyAdapter.file("index.html") do
      nil ->
        conn
        |> put_resp_content_type("text/html")
        |> send_resp(404, "Legacy player not available")

      html ->
        conn
        |> put_resp_content_type("text/html")
        |> put_resp_header("cache-control", "no-cache")
        |> send_resp(200, html)
    end
  end

  def log(conn, %{"payload" => payload}) do
    cond do
      byte_size(Jason.encode!(payload)) > @max_log_bytes ->
        conn |> put_status(:request_entity_too_large) |> json(%{error: "Log payload too large"})

      is_binary(payload) ->
        write_log(conn, "Legacy player log: ", payload)

      is_map(payload) and is_list(payload["logs"]) and
          length(payload["logs"]) <= @max_log_entries ->
        write_log(conn, "Legacy player logs: ", payload["logs"])

      true ->
        conn |> put_status(:bad_request) |> json(%{error: "Invalid log payload"})
    end
  end

  def log(conn, _params) do
    conn |> put_status(:bad_request) |> json(%{error: "Invalid log payload"})
  end

  defp write_log(conn, prefix, payload) do
    # The client address: X-Forwarded-For only counts when it was added by a
    # configured trusted proxy, so clients can't pick their own identity.
    case Castmill.LegacyPlayerLogRateLimiter.allow(Utils.RemoteIp.client_ip(conn)) do
      :ok ->
        Logger.info("#{prefix}#{inspect(payload)}")
        json(conn, %{ok: true})

      {:error, :rate_limited} ->
        conn |> put_status(:too_many_requests) |> json(%{error: "Log rate limit exceeded"})
    end
  end
end
