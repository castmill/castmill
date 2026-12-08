defmodule CastmillWeb.AddonsController do
  use CastmillWeb, :controller
  require Logger

  alias Castmill.Accounts

  action_fallback(CastmillWeb.FallbackController)

  @doc """
    List all addons available for the current signed-in user.
  """
  def index(conn, _params) do
    user = conn.assigns[:current_user]

    if is_nil(user) do
      conn
      |> put_status(:unauthorized)
      |> json(%{message: "Not logged in"})
    else
      conn
      |> put_status(:ok)
      |> json(user |> Accounts.list_addons(conn.assigns[:network_id]) |> Enum.map(&versioned/1))
    end
  end

  # An addon's bundle keeps its name across deploys (/assets/addons/devices.js),
  # and browsers and CDNs keep it for hours whatever the server's cache
  # headers say (Cloudflare replaces them). The dashboard would then run an
  # old addon after a deploy. The bundle's size and time of change in its
  # address make a changed bundle a new address.
  defp versioned(%{path: path} = info) when is_binary(path) do
    file = Application.app_dir(:castmill, Path.join("priv/static/assets/addons", path))

    with false <- String.contains?(path, "?"),
         {:ok, %File.Stat{size: size, mtime: mtime}} <- File.stat(file, time: :posix) do
      %{info | path: "#{path}?v=#{Integer.to_string(mtime, 36)}#{Integer.to_string(size, 36)}"}
    else
      _ -> info
    end
  end

  defp versioned(info), do: info
end
