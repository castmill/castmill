defmodule CastmillWeb.DeviceHomeTest do
  # Not async: the tests change DASHBOARD_URL.
  use CastmillWeb.ConnCase, async: false

  setup do
    previous = System.get_env("DASHBOARD_URL")

    on_exit(fn ->
      if previous,
        do: System.put_env("DASHBOARD_URL", previous),
        else: System.delete_env("DASHBOARD_URL")
    end)
  end

  test "gives the hosted player the dashboard of this server", %{conn: conn} do
    System.put_env("DASHBOARD_URL", "https://app.example.com")

    assert html_response(get(conn, ~p"/"), 200) =~
             ~s(data-dashboard-url="https://app.example.com")
  end

  test "omits the dashboard when it is not configured", %{conn: conn} do
    System.delete_env("DASHBOARD_URL")

    refute html_response(get(conn, ~p"/"), 200) =~ "data-dashboard-url"
  end
end
