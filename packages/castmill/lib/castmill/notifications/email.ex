defmodule Castmill.Notifications.Email do
  @moduledoc """
  Emails the organization notifications that must not go unnoticed, so they
  aren't missed by users who don't keep the dashboard open.

  Every notification type has a level:

    * `:security`: changes to who and what belongs to the organization
      (screens added or removed, members joining or removed). Emailed to the
      organization's admins.
    * `:alert`: problems to act on (screens offline). Emailed to the
      notification's roles: admins and device managers by default.
    * `:info`: everything else, shown in the dashboard only.

  Notifications of the same type and organization are collected for a few
  minutes and sent as one email, so a site losing power sends one email
  listing its screens, not one per screen. Each notification is emailed at
  most once (`emailed_at`).
  """

  import Ecto.Query, warn: false

  alias Castmill.Accounts.User
  alias Castmill.EmailBrand
  alias Castmill.EmailDelivery
  alias Castmill.EmailLayout
  alias Castmill.Notifications
  alias Castmill.Notifications.Notification
  alias Castmill.Organizations.Organization
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.Repo
  alias Castmill.Workers.BullMQHelper

  @levels %{
    "device_registration" => :security,
    "device_removal" => :security,
    "invitation_accepted" => :security,
    "member_removed" => :security,
    "device_offline_alert" => :alert
  }

  # How long notifications are collected before the email goes out.
  @delay_seconds 300
  # Older notifications are never emailed (e.g. a job that ran very late).
  @max_age_seconds 3600
  # Items listed in one email; the rest are counted.
  @max_items 20

  @doc "The level of a notification type: `:security`, `:alert` or `:info`."
  def level(type), do: Map.get(@levels, type, :info)

  @doc """
  Schedules the email of an organization notification, if its type is
  emailed. One job per notification; the first one to run sends all of the
  type's pending notifications, the others find nothing left to send.
  """
  def schedule(%Notification{organization_id: org_id, type: type})
      when is_binary(org_id) do
    if level(type) == :info do
      :ok
    else
      BullMQHelper.add_job(
        "email",
        "notification_email",
        %{"organization_id" => org_id, "type" => type},
        delay: @delay_seconds
      )
      |> case do
        {:ok, _job} -> :ok
        {:error, reason} -> {:error, reason}
      end
    end
  end

  def schedule(_notification), do: :ok

  @doc "Sends the pending notifications of a type and organization (the email job)."
  def process(%{"organization_id" => org_id, "type" => type}) do
    with %Organization{} = org <- Repo.get(Organization, org_id),
         [_ | _] = notifications <- claim(org_id, type) do
      notifications = Notifications.put_actor_names(notifications)
      brand = EmailBrand.for_network(org.network_id)

      org_id
      |> recipients(type, notifications)
      |> Enum.each(fn email ->
        {html, text} = render(type, org, notifications, brand)

        Swoosh.Email.new()
        |> Swoosh.Email.to(email)
        |> EmailBrand.put_sender(brand)
        |> Swoosh.Email.subject(subject(type, org, length(notifications)))
        |> Swoosh.Email.html_body(html)
        |> Swoosh.Email.text_body(text)
        |> EmailDelivery.deliver(context: "notifications.#{type}")
      end)

      :ok
    else
      _nothing_to_send -> :ok
    end
  end

  # Marks the pending notifications as emailed and returns them, oldest
  # first. Atomic, so concurrent jobs never send one twice.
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
      |> Repo.update_all(set: [emailed_at: now])

    Enum.sort_by(notifications, & &1.inserted_at, DateTime)
  end

  # Email addresses of the members to tell. Users who were the actor of
  # every notification (they did it themselves) and excluded users are left
  # out.
  defp recipients(org_id, type, notifications) do
    roles = roles(type, notifications)

    skip =
      Enum.flat_map(notifications, &excluded_user_ids/1) ++
        case Enum.uniq_by(notifications, &{&1.actor_type, &1.actor_id}) do
          [%Notification{actor_type: "user", actor_id: id}] when is_binary(id) -> [id]
          _ -> []
        end

    from(ou in OrganizationsUsers,
      join: u in User,
      on: u.id == ou.user_id,
      where: ou.organization_id == ^org_id and ou.role in ^roles and u.id not in ^skip,
      where: not is_nil(u.email),
      select: u.email
    )
    |> Repo.all()
    |> Enum.uniq()
  end

  defp roles(type, notifications) do
    case level(type) do
      :security ->
        [:admin]

      :alert ->
        notifications
        |> Enum.flat_map(&(&1.roles || []))
        |> Enum.uniq()
        |> case do
          [] -> ["admin", "device_manager"]
          roles -> roles
        end
        |> Enum.flat_map(&to_role/1)
    end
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
      if type in ["invitation_accepted", "member_removed"],
        do: meta(n, "user_name"),
        else: meta(n, "device_name")

    by =
      case n do
        %Notification{actor_type: "user", actor_name: actor}
        when is_binary(actor) and actor != "" ->
          [" by ", {:strong, actor}]

        _ ->
          []
      end

    [{:strong, name || "Unnamed"}] ++
      by ++ [", " <> Calendar.strftime(n.inserted_at, "%Y-%m-%d %H:%M UTC")]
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

      "invitation_accepted" ->
        ["These people joined ", {:strong, org}, ":"]

      "member_removed" ->
        ["These members were removed from ", {:strong, org}, ":"]

      "device_offline_alert" ->
        ["These screens of ", {:strong, org}, " are offline:"]
    end
  end

  defp button(type) when type in ["invitation_accepted", "member_removed"], do: "View members"
  defp button(_type), do: "View screens"

  defp url(%EmailBrand{dashboard_url: nil}, _type, _org), do: nil

  defp url(%EmailBrand{dashboard_url: base}, type, %Organization{id: id})
       when type in ["invitation_accepted", "member_removed"],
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
