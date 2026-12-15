defmodule CastmillWeb.DeviceHomeTest do
  # Not async: the tests change DASHBOARD_URL.
  use CastmillWeb.ConnCase, async: false

  import Castmill.NetworksFixtures

  # Stands in for a custom domains addon.
  defmodule Domains do
    def for_network(_network_id), do: ["signage.example.com"]
  end

  @warned {CastmillWeb.DeviceController, :no_dashboard_url_warned}

  setup do
    previous = System.get_env("DASHBOARD_URL")
    # Keeps the missing-dashboard warning out of the test output.
    :persistent_term.put(@warned, true)

    on_exit(fn ->
      :persistent_term.erase(@warned)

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

  test "prefers DASHBOARD_URL over the network's dashboard", %{conn: conn} do
    System.put_env("DASHBOARD_URL", "https://app.example.com")
    network_fixture(%{domain: "net.example.com"})

    assert html_response(get(conn, ~p"/"), 200) =~
             ~s(data-dashboard-url="https://app.example.com")
  end

  test "falls back to the dashboard of the only network", %{conn: conn} do
    System.delete_env("DASHBOARD_URL")
    network_fixture(%{domain: "net.example.com"})

    assert html_response(get(conn, ~p"/"), 200) =~
             ~s(data-dashboard-url="https://net.example.com")
  end

  test "prefers the only network's custom domain", %{conn: conn} do
    System.delete_env("DASHBOARD_URL")
    network_fixture(%{domain: "net.example.com"})
    Application.put_env(:castmill, :additional_domains_for_network, {Domains, :for_network})
    on_exit(fn -> Application.delete_env(:castmill, :additional_domains_for_network) end)

    assert html_response(get(conn, ~p"/"), 200) =~
             ~s(data-dashboard-url="https://signage.example.com")
  end

  test "omits the dashboard when there is no network", %{conn: conn} do
    System.delete_env("DASHBOARD_URL")

    refute html_response(get(conn, ~p"/"), 200) =~ "data-dashboard-url"
  end

  test "omits the dashboard when several networks could register the device",
       %{conn: conn} do
    System.delete_env("DASHBOARD_URL")
    network_fixture(%{domain: "one.example.com"})
    network_fixture(%{domain: "two.example.com"})

    refute html_response(get(conn, ~p"/"), 200) =~ "data-dashboard-url"
  end

  test "warns once when players get no dashboard for the QR code", %{conn: conn} do
    System.delete_env("DASHBOARD_URL")
    network_fixture(%{domain: "one.example.com"})
    network_fixture(%{domain: "two.example.com"})
    :persistent_term.erase(@warned)

    log = ExUnit.CaptureLog.capture_log(fn -> get(conn, ~p"/") end)
    assert log =~ "DASHBOARD_URL is not set"

    log = ExUnit.CaptureLog.capture_log(fn -> get(conn, ~p"/") end)
    refute log =~ "DASHBOARD_URL is not set"
  end
end
