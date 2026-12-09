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
  # old addon after a deploy. A digest of the bundle in its address makes a
  # changed bundle a new address, and leaves an identical rebuild cached.
  # Read on every listing: once per dashboard load, a few megabytes in all.
  defp versioned(%{path: path} = info) when is_binary(path) do
    file = Application.app_dir(:castmill, Path.join("priv/static/assets/addons", path))

    with false <- String.contains?(path, "?"),
         {:ok, content} <- File.read(file) do
      digest = :sha256 |> :crypto.hash(content) |> Base.url_encode64(padding: false)
      %{info | path: "#{path}?v=#{binary_part(digest, 0, 16)}"}
    else
      _ -> info
    end
  end

  defp versioned(info), do: info
end
