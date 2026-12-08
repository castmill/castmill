defmodule CastmillWeb.AddonsCacheTest do
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  defmodule BundledAddon do
    def component_info,
      do: %Castmill.Addons.ComponentInfo{id: "bundled", name: "Bundled", path: "/cache_test.js"}
  end

  defmodule MissingAddon do
    def component_info,
      do: %Castmill.Addons.ComponentInfo{id: "missing", name: "Missing", path: "/not_built.js"}
  end

  setup do
    previous = Application.get_env(:castmill, :external_addons)
    Application.put_env(:castmill, :external_addons, [{BundledAddon, []}, {MissingAddon, []}])
    bundle = Application.app_dir(:castmill, "priv/static/assets/addons/cache_test.js")
    File.mkdir_p!(Path.dirname(bundle))

    on_exit(fn ->
      Application.put_env(:castmill, :external_addons, previous || [])
      File.rm(bundle)
    end)

    %{bundle: bundle, network: network_fixture()}
  end

  defp paths(conn, network) do
    user = user_fixture(%{network_id: network.id})

    conn
    |> Plug.Test.init_test_session(user_id: user.id)
    |> assign(:current_user, user)
    |> put_req_header("accept", "application/json")
    |> put_req_header("origin", network.domain)
    |> get("/dashboard/addons")
    |> json_response(200)
    |> Map.new(&{&1["id"], &1["path"]})
  end

  test "an addon's bundle gets a new address when it changes", %{
    conn: conn,
    bundle: bundle,
    network: network
  } do
    File.write!(bundle, "export default 1;")
    %{"bundled" => first, "missing" => missing} = paths(conn, network)
    assert first =~ ~r{^/cache_test\.js\?v=[0-9A-Za-z_-]{16}$}
    # A bundle that isn't there keeps its plain address.
    assert missing == "/not_built.js"

    # Unchanged: the same address, so it stays cached.
    assert paths(conn, network)["bundled"] == first

    # A deploy replaces the bundle: the dashboard is told another address,
    # also when the new one has the same size and time of change.
    stat = File.stat!(bundle)
    File.write!(bundle, "export default 2;")
    File.touch!(bundle, stat.mtime)
    assert File.stat!(bundle).size == stat.size
    second = paths(conn, network)["bundled"]
    refute second == first

    # The same bytes written again (a rebuild without changes) keep it.
    File.write!(bundle, "export default 2;")
    assert paths(conn, network)["bundled"] == second
  end
end
