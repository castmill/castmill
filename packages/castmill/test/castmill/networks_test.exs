defmodule Castmill.NetworksTest do
  use Castmill.DataCase

  import ExUnit.CaptureLog
  import Swoosh.TestAssertions

  defmodule RaisingMailerAdapter do
    use Swoosh.Adapter, required_config: []

    @impl true
    def deliver(_email, _config), do: raise(ArgumentError, "forced mailer failure")
  end

  alias Castmill.Networks

  @moduletag :networks

  describe "networks" do
    alias Castmill.Networks.Network

    import Castmill.NetworksFixtures

    @invalid_attrs %{copyright: nil, domain: nil, email: nil, logo: nil, name: nil}

    test "list_networks/0 returns all networks" do
      network = network_fixture()
      # Reload to get the default_plan_id that was set after creation
      reloaded_network = Networks.get_network(network.id)
      assert Networks.list_networks() == [reloaded_network]
    end

    test "get_network/1 returns the network with given id" do
      network = network_fixture()
      # The returned network should match (with default_plan_id)
      reloaded_network = Networks.get_network(network.id)
      assert reloaded_network.id == network.id
      assert reloaded_network.default_plan_id != nil
    end

    test "dashboard_url uses HTTP only for loopback hosts" do
      assert Networks.dashboard_url(%Network{domain: "localhost:3000"}) ==
               "http://localhost:3000"

      assert Networks.dashboard_url(%Network{domain: "127.0.0.1:3000"}) ==
               "http://127.0.0.1:3000"

      assert Networks.dashboard_url(%Network{domain: "localhost.example.com"}) ==
               "https://localhost.example.com"

      assert Networks.dashboard_url(%Network{domain: "127.0.0.1.example.com"}) ==
               "https://127.0.0.1.example.com"
    end

    test "create_network/1 with valid data creates a network" do
      valid_attrs = %{
        copyright: "some copyright",
        domain: "some.domain.com",
        email: "some@email.com",
        logo: "some logo",
        name: "some name"
      }

      assert {:ok, %Network{} = network} = Networks.create_network(valid_attrs)
      assert network.copyright == valid_attrs.copyright
      assert network.domain == valid_attrs.domain
      assert network.email == valid_attrs.email
      assert network.logo == valid_attrs.logo
      assert network.name == valid_attrs.name
    end

    test "create_network/1 with invalid data returns error changeset" do
      assert {:error, %Ecto.Changeset{}} = Networks.create_network(@invalid_attrs)
    end

    test "update_network/2 with valid data updates the network" do
      network = network_fixture()

      update_attrs = %{
        copyright: "some updated copyright",
        domain: "some-updated.domain",
        email: "some@updated.email.com",
        logo: "some updated logo",
        name: "some updated name"
      }

      assert {:ok, %Network{} = network} = Networks.update_network(network, update_attrs)
      assert network.copyright == update_attrs.copyright
      assert network.domain == update_attrs.domain
      assert network.email == update_attrs.email
      assert network.logo == update_attrs.logo
      assert network.name == update_attrs.name
    end

    test "update_network/2 with invalid data returns error changeset" do
      network = network_fixture()
      assert {:error, %Ecto.Changeset{}} = Networks.update_network(network, @invalid_attrs)
      # Compare the reloaded network (both will have default_plan_id)
      reloaded_network = Networks.get_network(network.id)
      assert reloaded_network.id == network.id
    end

    test "delete_network/1 deletes the network" do
      network = network_fixture()
      assert {:ok, %Network{}} = Networks.delete_network(network)
      assert nil == Networks.get_network(network.id)
    end

    test "delete_network/1 deletes its unfinished uploads' staged inputs" do
      network = network_fixture()

      organization =
        Castmill.OrganizationsFixtures.organization_fixture(%{network_id: network.id})

      path = Path.join(System.tmp_dir!(), "network-staged-#{System.unique_integer([:positive])}")
      File.write!(path, "staged")
      on_exit(fn -> File.rm(path) end)

      {:ok, _media} =
        Castmill.Resources.create_media(
          %{
            name: "Upload",
            organization_id: organization.id,
            mimetype: "image/png",
            status: :uploading
          },
          upload_uri: "file://" <> path,
          reserve_storage: 1
        )

      assert {:ok, %Network{}} = Networks.delete_network(network)
      refute File.exists?(path)
    end

    test "delete_network/1 deletes its organizations' media files and feed media" do
      Castmill.PublicStorage.Fake.install()
      network = network_fixture()

      organization =
        Castmill.OrganizationsFixtures.organization_fixture(%{network_id: network.id})

      name = "network-#{System.unique_integer([:positive])}.png"

      dir =
        Path.join([Application.app_dir(:castmill), "priv", "static", "medias", organization.id])

      File.mkdir_p!(dir)
      on_exit(fn -> File.rm_rf(dir) end)
      path = Path.join(dir, name)
      File.write!(path, "png")

      {:ok, _file} =
        Castmill.Files.create_file(%{
          name: name,
          uri: "http://localhost/medias/#{organization.id}/#{name}",
          size: 3,
          mimetype: "image/png",
          organization_id: organization.id
        })

      feed =
        %Castmill.Feeds.Feed{}
        |> Castmill.Feeds.Feed.create_changeset(organization.id, %{name: "Posts"})
        |> Repo.insert!()

      key = "feeds/#{feed.id}/photo.jpg"
      url = "https://example.com/photo.jpg"

      feed_media =
        Repo.insert!(%Castmill.Feeds.FeedMedia{
          feed_id: feed.id,
          organization_id: organization.id,
          original_url: url,
          url_hash: Castmill.Feeds.FeedMedia.hash_url(url),
          storage_key: key,
          status: "ready"
        })

      assert {:ok, %Network{}} = Networks.delete_network(network)
      refute File.exists?(path)
      assert_received {:feed_media_deleted, ^key}
      refute Repo.get(Castmill.Feeds.FeedMedia, feed_media.id)
    end

    test "change_network/1 returns a network changeset" do
      network = network_fixture()
      assert %Ecto.Changeset{} = Networks.change_network(network)
    end

    test "create_network/1 automatically creates and assigns a default plan" do
      valid_attrs = %{
        copyright: "some copyright",
        domain: "auto-plan-test.com",
        email: "auto@plan.com",
        logo: "some logo",
        name: "Auto Plan Test Network"
      }

      assert {:ok, %Network{} = network} = Networks.create_network(valid_attrs)

      # Reload the network to get the default_plan_id
      reloaded_network = Networks.get_network(network.id)

      # Should have a default_plan_id assigned
      assert reloaded_network.default_plan_id != nil

      # The plan should exist
      plans = Castmill.Quotas.list_plans(network.id)
      assert length(plans) == 1

      default_plan = List.first(plans)
      assert default_plan.id == reloaded_network.default_plan_id
      assert default_plan.name == "Default Plan"
    end

    test "organizations in new network inherit default plan quotas" do
      valid_attrs = %{
        copyright: "some copyright",
        domain: "org-inherit-test.com",
        email: "inherit@test.com",
        logo: "some logo",
        name: "Org Inherit Test Network"
      }

      assert {:ok, %Network{} = network} = Networks.create_network(valid_attrs)

      # Create an organization in this network
      org =
        Castmill.OrganizationsFixtures.organization_fixture(%{
          network_id: network.id,
          name: "Test Org"
        })

      # Organization should inherit quotas from network's default plan
      assert Castmill.Quotas.get_quota_for_organization(org.id, "teams") == 10
      assert Castmill.Quotas.get_quota_for_organization(org.id, "medias") == 1000
      assert Castmill.Quotas.get_quota_for_organization(org.id, "playlists") == 50
      assert Castmill.Quotas.get_quota_for_organization(org.id, "devices") == 20
      assert Castmill.Quotas.get_quota_for_organization(org.id, "channels") == 20
      assert Castmill.Quotas.get_quota_for_organization(org.id, "layouts") == 100
    end

    test "invitation_only defaults to true" do
      network = network_fixture()
      assert network.invitation_only == true
    end

    test "update_network/2 can enable invitation_only mode" do
      network = network_fixture()

      update_attrs = %{invitation_only: true}

      assert {:ok, %Network{} = updated_network} =
               Networks.update_network(network, update_attrs)

      assert updated_network.invitation_only == true
    end

    test "invitation_only_org_admins defaults to false" do
      network = network_fixture()
      assert network.invitation_only_org_admins == false
    end
  end

  describe "network invitations" do
    import Castmill.NetworksFixtures

    setup do
      previous_mailer_config = Application.get_env(:castmill, Castmill.Mailer)

      on_exit(fn ->
        Application.put_env(:castmill, Castmill.Mailer, previous_mailer_config)
      end)

      :ok
    end

    test "invite_user_to_new_organization/3 creates an invitation" do
      network = network_fixture()
      email = "newuser@example.com"
      org_name = "New Organization"

      assert {:ok, invitation} =
               Networks.invite_user_to_new_organization(network.id, email, org_name)

      assert invitation.email == email
      assert invitation.organization_name == org_name
      assert invitation.network_id == network.id
      assert invitation.status == "invited"
      assert invitation.token != nil
    end

    test "invite_user_to_new_organization/3 sends invitation email on success" do
      network = network_fixture()
      email = "invitation-success@example.com"
      org_name = "Success Org"

      assert {:ok, invitation} =
               Networks.invite_user_to_new_organization(network.id, email, org_name)

      assert invitation.email == email

      assert_email_sent(
        to: email,
        subject: "You're invited to join #{org_name} on #{network.name}"
      )
    end

    test "invite_user_to_new_organization/3 fails for existing user" do
      network = network_fixture()
      # Create a user and add them to the network
      {:ok, user} =
        Castmill.Accounts.create_user(%{
          name: "Test User",
          email: "existing@example.com"
        })

      {:ok, _} = Networks.add_user_to_network(user.id, network.id, :member)

      assert {:error, message} =
               Networks.invite_user_to_new_organization(
                 network.id,
                 "existing@example.com",
                 "New Org"
               )

      assert message =~ "already exists"
    end

    test "invite_user_to_new_organization/3 fails for duplicate invitation" do
      network = network_fixture()
      email = "duplicate@example.com"

      {:ok, _} = Networks.invite_user_to_new_organization(network.id, email, "Org 1")

      assert {:error, message} =
               Networks.invite_user_to_new_organization(network.id, email, "Org 2")

      assert message =~ "already exists"
    end

    test "get_network_invitation_by_token/1 returns invitation" do
      network = network_fixture()

      {:ok, invitation} =
        Networks.invite_user_to_new_organization(network.id, "test@example.com", "Test Org")

      found = Networks.get_network_invitation_by_token(invitation.token)
      assert found.id == invitation.id
      assert found.email == invitation.email
    end

    test "list_network_invitations/1 returns network invitations" do
      network = network_fixture()

      {:ok, _inv1} =
        Networks.invite_user_to_new_organization(network.id, "user1@example.com", "Org 1")

      {:ok, _inv2} =
        Networks.invite_user_to_new_organization(network.id, "user2@example.com", "Org 2")

      invitations = Networks.list_network_invitations(network.id)
      assert length(invitations) == 2
    end

    test "delete_network_invitation/1 removes invitation" do
      network = network_fixture()

      {:ok, invitation} =
        Networks.invite_user_to_new_organization(network.id, "delete@example.com", "Test Org")

      assert {:ok, _} = Networks.delete_network_invitation(invitation.id)
      assert Networks.get_network_invitation_by_token(invitation.token) == nil
    end

    test "invite_user_to_new_organization/3 returns ok even when email delivery fails" do
      Application.put_env(:castmill, Castmill.Mailer, adapter: RaisingMailerAdapter)

      network = network_fixture()
      email = "delivery-fail@example.com"

      {result, _log} =
        with_log(fn ->
          Networks.invite_user_to_new_organization(network.id, email, "New Org")
        end)

      assert {:ok, invitation} = result

      assert invitation.email == email

      persisted = Networks.get_network_invitation_by_token(invitation.token)
      assert persisted != nil
      assert persisted.email == email
      assert persisted.status == "invited"
    end
  end

  describe "list_network_domains/0" do
    import Castmill.NetworksFixtures

    test "returns primary domains from networks" do
      _network1 = network_fixture(%{domain: "net-aaa.example.com", name: "Net A"})
      _network2 = network_fixture(%{domain: "net-bbb.example.com", name: "Net B"})

      domains = Networks.list_network_domains()

      assert "net-aaa.example.com" in domains
      assert "net-bbb.example.com" in domains
    end

    test "includes additional domains from configured hook" do
      _network = network_fixture(%{domain: "primary.example.com", name: "Primary Net"})

      # Configure a hook that returns extra domains
      Application.put_env(
        :castmill,
        :additional_domain_sources,
        {__MODULE__, :mock_domain_source, []}
      )

      on_exit(fn -> Application.delete_env(:castmill, :additional_domain_sources) end)

      domains = Networks.list_network_domains()

      assert "primary.example.com" in domains
      assert "custom.example.com" in domains
      assert "extra.example.com" in domains
    end

    test "deduplicates domains from primary and additional sources" do
      _network = network_fixture(%{domain: "shared.example.com", name: "Shared Net"})

      Application.put_env(
        :castmill,
        :additional_domain_sources,
        {__MODULE__, :mock_domain_source_with_overlap, []}
      )

      on_exit(fn -> Application.delete_env(:castmill, :additional_domain_sources) end)

      domains = Networks.list_network_domains()

      # "shared.example.com" appears in both primary and additional — should appear once
      assert Enum.count(domains, &(&1 == "shared.example.com")) == 1
    end

    test "filters out non-binary, empty, and whitespace-only entries from additional sources" do
      _network = network_fixture(%{domain: "primary.example.com", name: "Filter Net"})

      Application.put_env(
        :castmill,
        :additional_domain_sources,
        {__MODULE__, :mock_bad_domain_source, []}
      )

      on_exit(fn -> Application.delete_env(:castmill, :additional_domain_sources) end)

      domains = Networks.list_network_domains()

      assert "primary.example.com" in domains
      assert "valid.example.com" in domains
      # nil, 123, "", and whitespace-only strings should be filtered out
      refute nil in domains
      refute "" in domains
      refute "  " in domains
      assert Enum.all?(domains, &is_binary/1)
    end

    test "returns only primary domains when additional source is not configured" do
      _network = network_fixture(%{domain: "only-primary.example.com", name: "Only Primary"})

      Application.delete_env(:castmill, :additional_domain_sources)

      domains = Networks.list_network_domains()

      assert "only-primary.example.com" in domains
    end

    test "returns primary domains when additional source raises" do
      _network = network_fixture(%{domain: "primary.example.com", name: "Error Net"})

      Application.put_env(
        :castmill,
        :additional_domain_sources,
        {__MODULE__, :mock_raising_source, []}
      )

      on_exit(fn -> Application.delete_env(:castmill, :additional_domain_sources) end)

      {domains, log} = with_log(fn -> Networks.list_network_domains() end)

      assert "primary.example.com" in domains
      assert log =~ "additional_domain_sources failed"
    end

    test "returns primary domains when additional source returns non-list" do
      _network = network_fixture(%{domain: "primary.example.com", name: "NonList Net"})

      Application.put_env(
        :castmill,
        :additional_domain_sources,
        {__MODULE__, :mock_nonlist_source, []}
      )

      on_exit(fn -> Application.delete_env(:castmill, :additional_domain_sources) end)

      domains = Networks.list_network_domains()

      assert "primary.example.com" in domains
    end

    # Mock functions for domain source hooks
    def mock_domain_source, do: ["custom.example.com", "extra.example.com"]
    def mock_domain_source_with_overlap, do: ["shared.example.com", "another.example.com"]
    def mock_bad_domain_source, do: ["valid.example.com", nil, 123, "", "  "]
    def mock_raising_source, do: raise(RuntimeError, "boom")
    def mock_nonlist_source, do: :not_a_list
  end

  describe "accept_network_invitation_transactional/2" do
    import Castmill.OrganizationsFixtures
    import Castmill.NetworksFixtures

    test "adds a user from another network to the inviting network" do
      network = network_fixture()
      other_network = network_fixture()
      user = user_fixture(%{network_id: other_network.id})

      {:ok, invitation} =
        %Castmill.Networks.NetworkInvitation{}
        |> Castmill.Networks.NetworkInvitation.changeset(%{
          email: user.email,
          organization_name: "Invited Org #{System.unique_integer([:positive])}",
          network_id: network.id,
          token: "token-#{System.unique_integer([:positive])}"
        })
        |> Castmill.Repo.insert()

      assert {:ok, organization} =
               Networks.accept_network_invitation_transactional(invitation.token, user.id)

      assert organization.network_id == network.id
      assert %{role: :member} = Networks.get_network_membership(user.id, network.id)
      assert %{role: :member} = Networks.get_network_membership(user.id, other_network.id)
    end
  end
end
