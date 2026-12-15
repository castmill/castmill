defmodule Castmill.EmailCustomDomainTest do
  @moduledoc """
  Links in a network's emails point to its custom domain when it has one
  (`Castmill.Networks.public_domain/1`), not to the generated network domain.
  """
  # Not async: it configures the :additional_domains_for_network hook.
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Swoosh.TestAssertions

  alias Castmill.EmailBrand
  alias Castmill.Networks
  alias Castmill.Notifications.Events

  # Stands in for a custom domains addon: the network in
  # :custom_domain_test_network_id has two custom domains, oldest first.
  defmodule Domains do
    def for_network(network_id) do
      if network_id == Application.get_env(:castmill, :custom_domain_test_network_id),
        do: ["app.tpd.test", "signage.tpd.test"],
        else: []
    end

    def failing(_network_id), do: raise("boom")
  end

  setup do
    network = network_fixture(%{name: "TPD", domain: "net-tpd.castmill.test"})
    other = network_fixture(%{name: "Other", domain: "net-other.castmill.test"})

    Application.put_env(:castmill, :custom_domain_test_network_id, network.id)
    Application.put_env(:castmill, :additional_domains_for_network, {Domains, :for_network})

    on_exit(fn ->
      Application.delete_env(:castmill, :custom_domain_test_network_id)
      Application.delete_env(:castmill, :additional_domains_for_network)
    end)

    %{network: network, other: other}
  end

  test "a network's public domain is its first custom domain", %{network: network, other: other} do
    assert Networks.public_domain(network) == "app.tpd.test"
    assert Networks.public_domain(other) == "net-other.castmill.test"

    assert EmailBrand.for_network(network).dashboard_url == "https://app.tpd.test"
    assert EmailBrand.for_network(other).dashboard_url == "https://net-other.castmill.test"

    # Passkey setup links stay on the primary domain that passkeys belong to.
    assert Networks.dashboard_url(network) == "https://net-tpd.castmill.test"
  end

  test "falls back to the network domain when the hook fails", %{network: network} do
    Application.put_env(:castmill, :additional_domains_for_network, {Domains, :failing})

    assert ExUnit.CaptureLog.capture_log(fn ->
             assert Networks.public_domain(network) == "net-tpd.castmill.test"
           end) =~ "additional_domains_for_network failed"
  end

  test "notification emails link to the custom domain", %{network: network} do
    org = organization_fixture(%{name: "Lobby Org", network_id: network.id})
    admin = user_fixture(%{email: "admin@tpd.test", network_id: network.id})
    {:ok, _} = Castmill.Organizations.add_user(org.id, admin.id, :admin)

    {:ok, _} = Events.notify_device_removal("Lobby screen", org.id, "device-1")

    assert_email_sent(fn email ->
      assert email.text_body =~ "https://app.tpd.test/org/#{org.id}/devices"
      refute email.text_body =~ "net-tpd.castmill.test"
      true
    end)
  end

  test "invitations link to the custom domain", %{network: network} do
    org = organization_fixture(%{name: "Lobby Org", network_id: network.id})

    {:ok, _} = Castmill.Organizations.invite_user(org.id, "new@tpd.test", "member")

    assert_email_sent(fn email ->
      assert email.text_body =~ "https://app.tpd.test/invite-organization/?token="
      refute email.text_body =~ "net-tpd.castmill.test"
      true
    end)
  end

  test "team invitations link to the custom domain", %{network: network} do
    org = organization_fixture(%{name: "Lobby Org", network_id: network.id})
    team = Castmill.TeamsFixtures.team_fixture(%{organization_id: org.id})

    {:ok, _} = Castmill.Teams.add_invitation_to_team(org.id, team.id, "new@tpd.test")

    assert_email_sent(fn email ->
      assert email.text_body =~ "https://app.tpd.test/invite/?token="
      refute email.text_body =~ "net-tpd.castmill.test"
      true
    end)
  end
end
