defmodule Castmill.Notifications.Email do
  @moduledoc """
  Emails the organization notifications that must not go unnoticed, so they
  aren't missed by users who don't keep the dashboard open.

  Every notification type has a level:

    * `:security`: changes to who and what belongs to the organization
      (screens added, removed or recovered, members joining or removed). Emailed to the
      organization's admins.
    * `:alert`: problems to act on (screens offline). Emailed to the
      notification's roles: admins and device managers by default.
    * `:info`: everything else, shown in the dashboard only.

  Notifications of the same type and organization are collected for a few
  minutes and sent as one email, so a site losing power sends one email
  listing its screens, not one per screen. Claimed notifications and their
  recipient-specific deliveries are persisted together so failed deliveries
  can be retried.
  """

  import Ecto.Query, warn: false

  require Castmill.Organizations.OrganizationsUsers

  alias Castmill.Accounts.User
  alias Castmill.EmailBrand
  alias Castmill.EmailDelivery
  alias Castmill.EmailLayout
  alias Castmill.Notifications
  alias Castmill.Notifications.Notification
  alias Castmill.Notifications.NotificationEmailDelivery
  alias Castmill.Organizations.Organization
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.Repo
  alias Castmill.Workers.BullMQHelper

  @levels %{
    "device_registration" => :security,
    "device_removal" => :security,
    "device_recovered" => :security,
    "invitation_accepted" => :security,
    "member_removed" => :security,
    "support_access_granted" => :security,
    "support_access_extended" => :security,
    "support_access_ended" => :security,
    "device_offline_alert" => :alert
  }

  # Notifications about people, which link to the members page.
  @member_types [
    "invitation_accepted",
    "member_removed",
    "support_access_granted",
    "support_access_extended",
    "support_access_ended"
  ]

  # How long notifications are collected before the email goes out.
  @delay_seconds 300
  # Older notifications are never emailed (e.g. a job that ran very late).
  @max_age_seconds 3600
  # Items listed in one email; the rest are counted.
  @max_items 20
  @recovery_interval_ms 60_000
  @schedule_recovery_after_seconds 900
  @delivery_lease_seconds 300
  @delivery_batch_size 50

  @doc "The level of a notification type: `:security`, `:alert` or `:info`."
  def level(type), do: Map.get(@levels, type, :info)

  @doc """
  Schedules the email of an organization notification, if its type is
  emailed. One job per notification; the first one to run sends all of the
  type's pending notifications, the others find nothing left to send.
  """
  def schedule(%Notification{id: id, organization_id: org_id, type: type})
      when is_integer(id) and is_binary(org_id) do
    if level(type) == :info do
      :ok
    else
      case enqueue(org_id, type, @delay_seconds) do
        :ok ->
          mark_scheduled([id])

        result ->
          result
      end
    end
  end

  def schedule(_notification), do: :ok

  @doc false
  def ensure_scheduled do
    BullMQHelper.upsert_scheduler(
      "email",
      "notification_email_recovery",
      %{every: @recovery_interval_ms},
      "notification_email_recovery",
      %{},
      attempts: 3
    )
  end

  @doc false
  def recover_pending do
    now = DateTime.utc_now() |> DateTime.truncate(:second)
    stale_before = DateTime.add(now, -@schedule_recovery_after_seconds)
    oldest_allowed = DateTime.add(now, -@max_age_seconds)
    email_types = Map.keys(@levels)

    pending =
      from(n in Notification,
        where:
          n.type in ^email_types and n.email_scheduling_enabled and is_nil(n.emailed_at) and
            (is_nil(n.email_scheduled_at) or n.email_scheduled_at < ^stale_before) and
            n.inserted_at > ^oldest_allowed,
        select: {n.organization_id, n.type, n.id}
      )
      |> Repo.all()

    result =
      pending
      |> Enum.group_by(fn {org_id, type, _id} -> {org_id, type} end)
      |> Enum.reduce_while(:ok, fn {{org_id, type}, notifications}, :ok ->
        ids = Enum.map(notifications, &elem(&1, 2))

        case enqueue(org_id, type, 0) do
          :ok ->
            mark_scheduled(ids)
            {:cont, :ok}

          {:error, reason} ->
            {:halt, {:error, reason}}
        end
      end)

    with :ok <- result do
      deliver_pending()
    end
  end

  @doc "Sends the pending notifications of a type and organization (the email job)."
  def process(%{"organization_id" => org_id, "type" => type}) do
    case Repo.get(Organization, org_id) do
      %Organization{} = org ->
        with :ok <- claim_and_create_deliveries(org, type),
             :ok <- deliver_pending() do
          :ok
        end

      nil ->
        :ok
    end
  end

  defp enqueue(org_id, type, delay) do
    case BullMQHelper.add_job(
           "email",
           "notification_email",
           %{"organization_id" => org_id, "type" => type},
           delay: delay
         ) do
      {:ok, _job} -> :ok
      {:error, reason} -> {:error, reason}
    end
  end

  defp mark_scheduled(ids) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    from(n in Notification, where: n.id in ^ids and is_nil(n.emailed_at))
    |> Repo.update_all(set: [email_scheduled_at: now])

    :ok
  end

  # Claim notifications and persist one recipient-specific delivery per email
  # in a single transaction. A failure to create any delivery rolls back the
  # claim, leaving the notification available to the recovery worker.
  defp claim_and_create_deliveries(org, type) do
    Repo.transaction(fn ->
      notifications = claim(org.id, type)

      if notifications != [] do
        brand = EmailBrand.for_network(org.network_id)

        notifications
        |> Notifications.put_actor_names()
        |> recipients(type)
        |> Enum.each(fn {email, recipient_notifications, access_ends_at} ->
          {html, text} = render(type, org, recipient_notifications, brand)

          email_data =
            Swoosh.Email.new()
            |> Swoosh.Email.to(email)
            |> EmailBrand.put_sender(brand)
            |> Swoosh.Email.subject(subject(type, org, length(recipient_notifications)))
            |> Swoosh.Email.html_body(html)
            |> Swoosh.Email.text_body(text)
            |> EmailDelivery.serialize_email(context: "notifications.#{type}")

          Repo.insert!(%NotificationEmailDelivery{
            recipient_email: email,
            email_data: email_data,
            expires_at: earliest(expiration(recipient_notifications), access_ends_at)
          })
        end)
      end

      :ok
    end)
    |> case do
      {:ok, :ok} -> :ok
      {:error, reason} -> {:error, reason}
    end
  end

  # Marks pending notifications as emailed and returns them, oldest first.
  # The caller inserts the corresponding outbox rows in this same transaction.
  defp claim(org_id, type) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)
    since = DateTime.add(now, -@max_age_seconds)

    {_count, notifications} =
      from(n in Notification,
        where:
          n.organization_id == ^org_id and n.type == ^type and is_nil(n.emailed_at) and
            n.inserted_at > ^since,
        select: n
      )
      |> Repo.update_all(set: [emailed_at: now, email_scheduling_enabled: false])

    Enum.sort_by(notifications, & &1.inserted_at, DateTime)
  end

  # Every recipient gets only the notifications their role permits and that
  # don't exclude them. Users sharing an address still receive one digest.
  #
  # Returns `{email, notifications, access_ends_at}`. A delivery can be
  # retried long after it was written, so it carries the moment a temporary
  # membership stops permitting any of its notifications (nil for never) and
  # is dropped then instead of sent.
  defp recipients(notifications, type) do
    org_id = hd(notifications).organization_id

    roles =
      notifications
      |> Enum.flat_map(&notification_roles(type, &1))
      |> Enum.uniq()

    members =
      from(ou in OrganizationsUsers,
        join: u in User,
        on: u.id == ou.user_id,
        where: ou.organization_id == ^org_id and ou.role in ^roles,
        where: OrganizationsUsers.active_membership?(ou),
        where: not is_nil(u.email),
        select: {u.id, u.email, ou.role, ou.expires_at}
      )
      |> Repo.all()

    single_actor_id =
      case Enum.uniq_by(notifications, &{&1.actor_type, &1.actor_id}) do
        [%Notification{actor_type: "user", actor_id: id}] when is_binary(id) -> id
        _ -> nil
      end

    members
    |> Enum.group_by(&elem(&1, 1))
    |> Enum.flat_map(fn {email, email_members} ->
      eligible_members =
        Enum.reject(email_members, fn {user_id, _email, _role, _expires_at} ->
          user_id == single_actor_id
        end)

      # Each allowed notification with the end of the access that permits it.
      allowed =
        Enum.flat_map(notifications, fn notification ->
          allowed_roles =
            notification_roles(type, notification)
            |> Enum.map(&to_string/1)

          eligible_members
          |> Enum.filter(fn {user_id, _email, role, _expires_at} ->
            user_id not in excluded_user_ids(notification) and
              to_string(role) in allowed_roles
          end)
          |> Enum.map(&elem(&1, 3))
          |> case do
            [] -> []
            ends -> [{notification, latest(ends)}]
          end
        end)

      access_ends_at =
        allowed |> Enum.map(&elem(&1, 1)) |> Enum.reduce(nil, &earliest/2)

      if allowed == [],
        do: [],
        else: [{email, Enum.map(allowed, &elem(&1, 0)), access_ends_at}]
    end)
  end

  # nil is "never": the latest of several ends is nil when any is.
  defp latest(ends) do
    if Enum.any?(ends, &is_nil/1), do: nil, else: Enum.max(ends, DateTime)
  end

  defp earliest(nil, other), do: other
  defp earliest(one, nil), do: one
  defp earliest(one, other), do: Enum.min([one, other], DateTime)

  defp notification_roles(type, _notification)
       when type in [
              "device_registration",
              "device_removal",
              "device_recovered",
              "invitation_accepted",
              "member_removed",
              "support_access_granted",
              "support_access_extended",
              "support_access_ended"
            ],
       do: [:admin]

  defp notification_roles("device_offline_alert", notification) do
    case List.wrap(notification.roles) do
      [] ->
        [:admin, :device_manager]

      roles ->
        roles
        |> Enum.flat_map(&to_role/1)
        |> Enum.uniq()
    end
  end

  defp notification_roles(_type, _notification), do: []

  defp deliver_pending do
    with {:ok, deliveries} <- claim_pending_deliveries() do
      Enum.reduce(deliveries, :ok, fn delivery, result ->
        if expired?(delivery.expires_at) do
          from(d in NotificationEmailDelivery, where: d.id == ^delivery.id)
          |> Repo.delete_all()

          result
        else
          email = EmailDelivery.deserialize_email(delivery.email_data)
          context = delivery.email_data["context"] || "notifications"

          case EmailDelivery.deliver_now(email, context: context) do
            {:ok, _email} ->
              now = DateTime.utc_now() |> DateTime.truncate(:second)

              from(d in NotificationEmailDelivery, where: d.id == ^delivery.id)
              |> Repo.update_all(set: [delivered_at: now, claimed_at: nil])

              result

            {:error, reason} ->
              from(d in NotificationEmailDelivery, where: d.id == ^delivery.id)
              |> Repo.update_all(set: [claimed_at: nil])

              if result == :ok, do: {:error, reason}, else: result
          end
        end
      end)
    end
  end

  defp claim_pending_deliveries do
    now = DateTime.utc_now() |> DateTime.truncate(:second)
    stale_before = DateTime.add(now, -@delivery_lease_seconds)
    batch_size = @delivery_batch_size

    Repo.transaction(fn ->
      from(d in NotificationEmailDelivery,
        where: not is_nil(d.expires_at) and d.expires_at <= ^now
      )
      |> Repo.delete_all()

      deliveries =
        from(d in NotificationEmailDelivery,
          where:
            is_nil(d.delivered_at) and
              (is_nil(d.expires_at) or d.expires_at > ^now) and
              (is_nil(d.claimed_at) or d.claimed_at < ^stale_before),
          order_by: [asc: d.inserted_at, asc: d.id],
          limit: ^batch_size,
          lock: "FOR UPDATE SKIP LOCKED"
        )
        |> Repo.all()

      ids = Enum.map(deliveries, & &1.id)

      if ids != [] do
        from(d in NotificationEmailDelivery, where: d.id in ^ids)
        |> Repo.update_all(set: [claimed_at: now])
      end

      deliveries
    end)
  end

  defp expiration(notifications) do
    notifications
    |> Enum.min_by(& &1.inserted_at, DateTime)
    |> Map.fetch!(:inserted_at)
    |> DateTime.add(@max_age_seconds)
  end

  defp expired?(nil), do: false

  defp expired?(%DateTime{} = expires_at) do
    DateTime.compare(expires_at, DateTime.utc_now()) != :gt
  end

  defp to_role(role) when is_atom(role), do: [role]

  defp to_role(role) when is_binary(role) do
    [String.to_existing_atom(role)]
  rescue
    ArgumentError -> []
  end

  defp excluded_user_ids(%Notification{metadata: metadata}) do
    ids = (metadata || %{})["excluded_user_ids"] || (metadata || %{})[:excluded_user_ids] || []
    Enum.filter(ids, &is_binary/1)
  end

  # ---- content -----------------------------------------------------------------

  @doc false
  def subject(type, %Organization{name: org}, count) do
    one? = count == 1

    case type do
      "device_registration" ->
        if one?, do: "A screen was added to #{org}", else: "#{count} screens were added to #{org}"

      "device_removal" ->
        if one?,
          do: "A screen was removed from #{org}",
          else: "#{count} screens were removed from #{org}"

      "device_recovered" ->
        if one?,
          do: "A screen was recovered in #{org}",
          else: "#{count} screens were recovered in #{org}"

      "invitation_accepted" ->
        if one?, do: "A member joined #{org}", else: "#{count} members joined #{org}"

      "member_removed" ->
        if one?,
          do: "A member was removed from #{org}",
          else: "#{count} members were removed from #{org}"

      "device_offline_alert" ->
        if one?,
          do: "A screen is offline in #{org}",
          else: "#{count} screens are offline in #{org}"

      "support_access_granted" ->
        if one?,
          do: "Support staff got access to #{org}",
          else: "#{count} support staff got access to #{org}"

      "support_access_extended" ->
        "Support access to #{org} was extended"

      "support_access_ended" ->
        "Support access to #{org} ended"
    end
  end

  defp render(type, %Organization{} = org, notifications, brand) do
    subject = subject(type, org, length(notifications))
    {shown, rest} = Enum.split(notifications, @max_items)

    items =
      Enum.map(shown, fn n -> {:text, item(type, n)} end) ++
        if(rest == [], do: [], else: [{:text, "…and #{length(rest)} more."}])

    url = url(brand, type, org)

    EmailLayout.render(brand,
      subject: subject,
      preheader: subject <> ".",
      blocks:
        [{:heading, subject}, {:text, intro(type, org)}] ++
          items ++
          if(url, do: [{:button, button(type), url}, {:link, url}], else: []) ++
          [{:note, note(type)}]
    )
  end

  defp item(type, %Notification{} = n) do
    name =
      if type in @member_types,
        do: meta(n, "user_name"),
        else: meta(n, "device_name")

    until =
      case {type, meta(n, "expires_at")} do
        {"support_access_ended", _} ->
          []

        {"support_access_" <> _, expires_at} when not is_nil(expires_at) ->
          [" until " <> Castmill.SupportAccess.Notifier.format_date(expires_at)]

        _ ->
          []
      end

    by =
      case n do
        %Notification{actor_type: "user", actor_name: actor}
        when is_binary(actor) and actor != "" ->
          [" by ", {:strong, actor}]

        _ ->
          []
      end

    [{:strong, name || "Unnamed"}] ++
      until ++ by ++ [", " <> Calendar.strftime(n.inserted_at, "%Y-%m-%d %H:%M UTC")]
  end

  defp meta(%Notification{metadata: metadata}, key) do
    (metadata || %{})[key] || (metadata || %{})[String.to_existing_atom(key)]
  end

  defp intro(type, %Organization{name: org}) do
    case type do
      "device_registration" ->
        ["These screens were added to ", {:strong, org}, ":"]

      "device_removal" ->
        ["These screens were removed from ", {:strong, org}, " and no longer play its content:"]

      "device_recovered" ->
        [
          "These screens of ",
          {:strong, org},
          " were recovered by a player that had lost its credentials. If nobody in your organization reinstalled them, check them now:"
        ]

      "invitation_accepted" ->
        ["These people joined ", {:strong, org}, ":"]

      "member_removed" ->
        ["These members were removed from ", {:strong, org}, ":"]

      "device_offline_alert" ->
        ["These screens of ", {:strong, org}, " are offline:"]

      "support_access_granted" ->
        ["Network support staff can now work in ", {:strong, org}, ", for a limited time:"]

      "support_access_extended" ->
        ["Support access to ", {:strong, org}, " was extended:"]

      "support_access_ended" ->
        ["Support access to ", {:strong, org}, " ended:"]
    end
  end

  defp button(type) when type in @member_types, do: "View members"
  defp button(_type), do: "View screens"

  defp url(%EmailBrand{dashboard_url: nil}, _type, _org), do: nil

  defp url(%EmailBrand{dashboard_url: base}, type, %Organization{id: id})
       when type in @member_types,
       do: "#{base}/org/#{id}/organization"

  defp url(%EmailBrand{dashboard_url: base}, _type, %Organization{id: id}),
    do: "#{base}/org/#{id}/devices"

  defp note(type) do
    case level(type) do
      :security ->
        "You're receiving this because you're an admin of this organization. If you didn't expect this change, check who has access to the organization."

      :alert ->
        "You're receiving this because you manage this organization's screens."
    end
  end
end
