defmodule CastmillWeb.AddonApiRoutesTest do
  use CastmillWeb.ConnCase, async: false

  defmodule PageAddon do
    def component_info, do: %{id: "pages"}
    def public_api_routes, do: [{:get, "/page", CastmillWeb.AddonApiRoutesTest, :page}]
  end

  def page(conn, _params) do
    conn
    |> Plug.Conn.put_resp_content_type("text/html")
    |> Plug.Conn.send_resp(200, "<p>Hello</p>")
  end

  setup do
    previous = Application.get_env(:castmill, :external_addons)
    Application.put_env(:castmill, :external_addons, [{PageAddon, []}])
    on_exit(fn -> Application.put_env(:castmill, :external_addons, previous || []) end)
    :ok
  end

  test "public addon routes can serve pages to HTML-only clients", %{conn: conn} do
    conn =
      conn
      |> put_req_header("accept", "text/html")
      |> get("/api/addons/pages/page")

    assert html_response(conn, 200) =~ "Hello"
  end
end
