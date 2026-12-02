defmodule Castmill.Notifications.EmailTest do
  use Castmill.DataCase

  import Castmill.OrganizationsFixtures
  import Castmill.NetworksFixtures
  import Swoosh.TestAssertions

  alias Castmill.Notifications
  alias Castmill.Notifications.Email
  alias Castmill.Notifications.Events
  alias Castmill.Notifications.Notification
  alias Castmill.Repo

  setup do
    network = network_fixture(%{name: "Acme Signage", domain: "app.acme.test"})
    org = organization_fixture(%{name: "Lobby Org", network_id: network.id})

    member = fn email, name, role ->
      user = user_fixture(%{email: email, name: name, network_id: network.id})
      {:ok, _} = Castmill.Organizations.add_user(org.id, user.id, role)
      user
    end

    %{
      org: org,
      admin: member.("admin@example.com", "Ada Admin", :admin),
      admin2: member.("admin2@example.com", "Bo Admin", :admin),
      manager: member.("devices@example.com", "Dee Manager", :device_manager),
      editor: member.("editor@example.com", "Ed Editor", :editor)
    }
  end

  test "levels" do
    assert Email.level("device_removal") == :security
    assert Email.level("invitation_accepted") == :security
    assert Email.level("device_offline_alert") == :alert
    assert Email.level("media_transcoded") == :info
  end

  test "a removed screen is emailed to the admins, not to other members", %{org: org} do
    {:ok, _} = Events.notify_device_removal("Lobby screen", org.id, "device-1")

    for to <- ["admin@example.com", "admin2@example.com"] do
      assert_email_sent(fn email ->
        assert email.to == [{"", to}]
        assert email.subject == "A screen was removed from Lobby Org"
        assert email.text_body =~ "Lobby screen"
        assert email.text_body =~ "https://app.acme.test/org/#{org.id}/devices"
      end)
    end

    refute_email_sent()
  end

  test "the admin who made the change isn't emailed about it", %{org: org, admin: admin} do
    {:ok, _} =
      Events.notify_device_removal("Lobby screen", org.id, "device-1", actor_id: admin.id)

    assert_email_sent(fn email ->
      assert email.to == [{"", "admin2@example.com"}]
      assert email.text_body =~ "by Ada Admin"
    end)

    refute_email_sent()
  end

  test "offline alerts go to admins and device managers", %{org: org} do
    {:ok, _} = Events.notify_device_offline_alert("Lobby screen", "device-1", org.id)

    recipients =
      for _ <- 1..3 do
        assert_receive {:email, %Swoosh.Email{to: [{_, to}], subject: subject}}
        assert subject == "A screen is offline in Lobby Org"
        to
      end

    assert Enum.sort(recipients) ==
             ["admin2@example.com", "admin@example.com", "devices@example.com"]

    refute_email_sent()
  end

  test "dashboard-only notifications aren't emailed", %{org: org} do
    {:ok, _} = Events.notify_media_transcoded("logo.png", 1, org.id)
    refute_email_sent()
  end

  test "pending notifications of a type are sent as one email, once", %{org: org} do
    # Inserted directly, as if the jobs were still waiting.
    for name <- ["Screen 1", "Screen 2", "Screen 3"] do
      Repo.insert!(%Notification{
        organization_id: org.id,
        type: "device_registration",
        actor_type: "device",
        metadata: %{"device_name" => name}
      })
    end

    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_registration"})

    for to <- ["admin@example.com", "admin2@example.com"] do
      assert_email_sent(fn email ->
        assert email.to == [{"", to}]
        assert email.subject == "3 screens were added to Lobby Org"
        assert email.text_body =~ "Screen 1"
        assert email.text_body =~ "Screen 3"
      end)
    end

    # The next job finds nothing left to send.
    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_registration"})
    refute_email_sent()

    assert Repo.all(from n in Notification, where: is_nil(n.emailed_at)) == []
  end

  test "old notifications are never emailed", %{org: org} do
    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      metadata: %{"device_name" => "Old screen"},
      inserted_at: DateTime.utc_now() |> DateTime.add(-2, :hour) |> DateTime.truncate(:second)
    })

    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_removal"})
    refute_email_sent()
  end

  test "notifications still appear in the dashboard", %{org: org, editor: editor} do
    {:ok, _} = Events.notify_device_removal("Lobby screen", org.id, "device-1")

    assert [%Notification{type: "device_removal"}] =
             Notifications.list_user_notifications(editor.id)
  end
end
