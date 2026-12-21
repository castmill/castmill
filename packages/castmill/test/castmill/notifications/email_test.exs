defmodule Castmill.Notifications.EmailTest do
  use Castmill.DataCase

  import ExUnit.CaptureLog
  import Castmill.OrganizationsFixtures
  import Castmill.NetworksFixtures
  import Swoosh.TestAssertions

  alias Castmill.Notifications
  alias Castmill.Notifications.Email
  alias Castmill.Notifications.Events
  alias Castmill.Notifications.Notification
  alias Castmill.Notifications.NotificationEmailDelivery
  alias Castmill.Repo

  defmodule ErrorMailerAdapter do
    use Swoosh.Adapter, required_config: []

    @impl true
    def deliver(_email, _config), do: {:error, :provider_error}
  end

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
    assert Email.level("device_recovered") == :security
    assert Email.level("invitation_accepted") == :security
    assert Email.level("device_offline_alert") == :alert
    assert Email.level("media_transcoded") == :info
  end

  test "a removed screen is emailed to the admins, not to other members", %{org: org} do
    {:ok, _} = Events.notify_device_removal("Lobby screen", org.id, "device-1")

    emails = sent_emails(2)

    for to <- ["admin@example.com", "admin2@example.com"] do
      email = Map.fetch!(emails, to)
      assert email.subject == "A screen was removed from Lobby Org"
      assert email.text_body =~ "Lobby screen"
      assert email.text_body =~ "https://app.acme.test/org/#{org.id}/devices"
    end

    refute_email_sent()
  end

  test "a recovered screen is emailed to the admins", %{org: org} do
    device_id = Ecto.UUID.generate()
    {:ok, _} = Events.notify_device_recovered("Lobby screen", device_id, org.id)

    emails = sent_emails(2)

    for to <- ["admin@example.com", "admin2@example.com"] do
      email = Map.fetch!(emails, to)
      assert email.subject == "A screen was recovered in Lobby Org"
      assert email.text_body =~ "recovered by a player that had lost its credentials"
      assert email.text_body =~ "Lobby screen"
    end

    refute_email_sent()

    assert [%{type: "device_recovered", roles: ["admin", "device_manager"]}] =
             Notifications.list_organization_notifications(org.id)

    assert Email.subject("device_recovered", org, 3) == "3 screens were recovered in Lobby Org"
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

  test "alert digests include only items authorized for each recipient", %{org: org} do
    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_offline_alert",
      roles: ["admin"],
      actor_type: "system",
      metadata: %{"device_name" => "Admin screen"}
    })

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_offline_alert",
      roles: ["device_manager"],
      actor_type: "system",
      metadata: %{"device_name" => "Manager screen"}
    })

    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_offline_alert"})

    emails =
      for _ <- 1..3 do
        assert_receive {:email, %Swoosh.Email{} = email}
        email
      end

    for to <- ["admin@example.com", "admin2@example.com"] do
      assert email = Enum.find(emails, &(&1.to == [{"", to}]))
      assert email.text_body =~ "Admin screen"
      refute email.text_body =~ "Manager screen"
    end

    assert email = Enum.find(emails, &(&1.to == [{"", "devices@example.com"}]))
    assert email.text_body =~ "Manager screen"
    refute email.text_body =~ "Admin screen"

    refute_email_sent()
  end

  test "exclusions filter individual digest items", %{org: org} do
    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_registration",
      actor_type: "system",
      metadata: %{
        "device_name" => "Admin 1 screen",
        "excluded_user_ids" => [user_id(org.id, "admin@example.com")]
      }
    })

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_registration",
      actor_type: "system",
      metadata: %{
        "device_name" => "Admin 2 screen",
        "excluded_user_ids" => [user_id(org.id, "admin2@example.com")]
      }
    })

    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_registration"})

    emails = sent_emails(2)

    for {to, included, excluded} <- [
          {"admin@example.com", "Admin 2 screen", "Admin 1 screen"},
          {"admin2@example.com", "Admin 1 screen", "Admin 2 screen"}
        ] do
      email = Map.fetch!(emails, to)
      assert email.text_body =~ included
      refute email.text_body =~ excluded
    end

    refute_email_sent()
  end

  test "recipients with no authorized items get no digest", %{
    org: org,
    admin: admin,
    admin2: admin2
  } do
    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_registration",
      actor_type: "system",
      metadata: %{
        "device_name" => "Private screen",
        "excluded_user_ids" => [admin.id, admin2.id]
      }
    })

    :ok = Email.process(%{"organization_id" => org.id, "type" => "device_registration"})

    assert Repo.all(NotificationEmailDelivery) == []
    refute_email_sent()
  end

  test "failed delivery remains in the outbox and can be retried", %{org: org} do
    previous_mailer = Application.get_env(:castmill, Castmill.Mailer)

    on_exit(fn ->
      Application.put_env(:castmill, Castmill.Mailer, previous_mailer)
    end)

    Application.put_env(:castmill, Castmill.Mailer, adapter: ErrorMailerAdapter)

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      actor_type: "system",
      metadata: %{
        "device_name" => "Retry screen",
        "excluded_user_ids" => [user_id(org.id, "admin2@example.com")]
      }
    })

    capture_log(fn ->
      assert {:error, :provider_error} =
               Email.process(%{"organization_id" => org.id, "type" => "device_removal"})
    end)

    assert [%NotificationEmailDelivery{delivered_at: nil, claimed_at: nil}] =
             Repo.all(NotificationEmailDelivery)

    Application.put_env(:castmill, Castmill.Mailer, adapter: Swoosh.Adapters.Test)
    :ok = Email.recover_pending()

    assert_email_sent(fn email ->
      assert email.to == [{"", "admin@example.com"}]
      assert email.text_body =~ "Retry screen"
    end)

    assert [%NotificationEmailDelivery{delivered_at: %DateTime{}}] =
             Repo.all(NotificationEmailDelivery)
  end

  test "an email kept for a retry is not sent after a temporary membership ends", %{
    org: org,
    admin2: admin2
  } do
    ends_at = DateTime.utc_now() |> DateTime.add(600) |> DateTime.truncate(:second)

    Repo.get_by!(Castmill.Organizations.OrganizationsUsers,
      organization_id: org.id,
      user_id: admin2.id
    )
    |> Ecto.Changeset.change(expires_at: ends_at)
    |> Repo.update!()

    previous_mailer = Application.get_env(:castmill, Castmill.Mailer)
    on_exit(fn -> Application.put_env(:castmill, Castmill.Mailer, previous_mailer) end)
    Application.put_env(:castmill, Castmill.Mailer, adapter: ErrorMailerAdapter)

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      actor_type: "system",
      metadata: %{"device_name" => "Retry screen"}
    })

    capture_log(fn ->
      assert {:error, :provider_error} =
               Email.process(%{"organization_id" => org.id, "type" => "device_removal"})
    end)

    deliveries = Map.new(Repo.all(NotificationEmailDelivery), &{&1.recipient_email, &1})

    # The permanent admin's copy lives as long as the notification is news;
    # the temporary admin's only as long as their access.
    assert deliveries["admin2@example.com"].expires_at == ends_at
    assert DateTime.compare(deliveries["admin@example.com"].expires_at, ends_at) == :gt

    deliveries["admin2@example.com"]
    |> Ecto.Changeset.change(
      expires_at: DateTime.utc_now() |> DateTime.add(-1) |> DateTime.truncate(:second)
    )
    |> Repo.update!()

    Application.put_env(:castmill, Castmill.Mailer, adapter: Swoosh.Adapters.Test)
    :ok = Email.recover_pending()

    assert_email_sent(fn email -> assert email.to == [{"", "admin@example.com"}] end)
    refute_email_sent()

    assert [%NotificationEmailDelivery{recipient_email: "admin@example.com"}] =
             Repo.all(NotificationEmailDelivery)
  end

  test "a rejected delivery doesn't block the rest of the batch", %{org: org} do
    previous_mailer = Application.get_env(:castmill, Castmill.Mailer)

    on_exit(fn ->
      Application.put_env(:castmill, Castmill.Mailer, previous_mailer)
    end)

    Application.put_env(:castmill, Castmill.Mailer, adapter: ErrorMailerAdapter)

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      actor_type: "system",
      metadata: %{"device_name" => "Batch screen"}
    })

    capture_log(fn ->
      assert {:error, :provider_error} =
               Email.process(%{"organization_id" => org.id, "type" => "device_removal"})
    end)

    deliveries = Repo.all(NotificationEmailDelivery)
    assert length(deliveries) == 2
    assert Enum.all?(deliveries, &is_nil(&1.claimed_at))
  end

  test "pending deliveries expire with their oldest notification", %{org: org} do
    previous_mailer = Application.get_env(:castmill, Castmill.Mailer)

    on_exit(fn ->
      Application.put_env(:castmill, Castmill.Mailer, previous_mailer)
    end)

    Application.put_env(:castmill, Castmill.Mailer, adapter: ErrorMailerAdapter)

    inserted_at =
      DateTime.utc_now()
      |> DateTime.add(-30, :minute)
      |> DateTime.truncate(:second)

    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      actor_type: "system",
      metadata: %{"device_name" => "Expiring screen"},
      inserted_at: inserted_at
    })

    capture_log(fn ->
      assert {:error, :provider_error} =
               Email.process(%{"organization_id" => org.id, "type" => "device_removal"})
    end)

    deliveries = Repo.all(NotificationEmailDelivery)
    assert length(deliveries) == 2
    assert Enum.all?(deliveries, &(&1.expires_at == DateTime.add(inserted_at, 3600)))

    expired_at = DateTime.utc_now() |> DateTime.add(-1, :second) |> DateTime.truncate(:second)
    Repo.update_all(NotificationEmailDelivery, set: [expires_at: expired_at])
    Application.put_env(:castmill, Castmill.Mailer, adapter: Swoosh.Adapters.Test)

    :ok = Email.recover_pending()

    assert Repo.all(NotificationEmailDelivery) == []
    refute_email_sent()
  end

  test "the recovery worker schedules pending notification emails", %{org: org} do
    Repo.insert!(%Notification{
      organization_id: org.id,
      type: "device_removal",
      email_scheduling_enabled: true,
      actor_type: "system",
      metadata: %{"device_name" => "Recovered screen"}
    })

    :ok = Email.recover_pending()

    for {_to, email} <- sent_emails(2) do
      assert email.text_body =~ "Recovered screen"
    end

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

    emails = sent_emails(2)

    for to <- ["admin@example.com", "admin2@example.com"] do
      email = Map.fetch!(emails, to)
      assert email.subject == "3 screens were added to Lobby Org"
      assert email.text_body =~ "Screen 1"
      assert email.text_body =~ "Screen 3"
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

  test "support access is emailed to admins and the support person", %{org: org, admin: admin} do
    assert Email.level("support_access_granted") == :security

    staff =
      user_fixture(%{
        email: "support@example.com",
        name: "Sam Support",
        network_id: org.network_id,
        network_role: :manager
      })

    {:ok, grant} = Castmill.SupportAccess.grant(org, staff, actor_id: staff.id)
    emails = sent_emails(2)
    assert emails["admin@example.com"].subject == "Support staff got access to Lobby Org"
    assert emails["admin@example.com"].text_body =~ "Sam Support"
    # The end date reads like other dates, not as raw ISO 8601
    assert emails["admin@example.com"].text_body =~
             ~r/until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/

    assert emails["admin@example.com"].text_body =~ "/org/#{org.id}/organization"

    {:ok, _} = Castmill.SupportAccess.end_grant(grant, :revoked, admin.id)
    emails = sent_emails(2)
    assert emails["support@example.com"].subject == "Your support access to Lobby Org ended"
    assert emails["support@example.com"].text_body =~ "an administrator ended it"
    assert emails["admin2@example.com"].subject == "Support access to Lobby Org ended"
    refute_email_sent()
  end

  test "a support person who becomes an admin gets one email about it", %{
    org: org,
    admin: admin
  } do
    staff =
      user_fixture(%{
        email: "support@example.com",
        network_id: org.network_id,
        network_role: :manager
      })

    {:ok, grant} = Castmill.SupportAccess.grant(org, staff, actor_id: staff.id)
    _ = sent_emails(2)

    {:ok, _} = Castmill.SupportAccess.convert(grant, "admin", admin.id)
    emails = sent_emails(2)
    assert emails["support@example.com"].subject == "Your support access to Lobby Org ended"
    assert emails["admin2@example.com"].subject == "Support access to Lobby Org ended"
    refute_email_sent()
  end

  # The emails sent, by recipient: recipients are emailed in no set order.
  defp sent_emails(count) do
    for _ <- 1..count, into: %{} do
      assert_receive {:email, %Swoosh.Email{to: [{_, to}]} = email}
      {to, email}
    end
  end

  defp user_id(org_id, email) do
    Repo.one(
      from(ou in Castmill.Organizations.OrganizationsUsers,
        join: u in Castmill.Accounts.User,
        on: u.id == ou.user_id,
        where: ou.organization_id == ^org_id and u.email == ^email,
        select: u.id
      )
    )
  end
end
