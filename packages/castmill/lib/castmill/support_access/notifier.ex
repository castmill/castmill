defmodule Castmill.SupportAccess.Notifier do
  @moduledoc """
  Notifications of support grants (see `Castmill.SupportAccess`).

  The organization gets a `support_access_granted`, `_extended` or `_ended`
  notification (`:security` level: emailed to its admins, see
  `Castmill.Notifications.Email`). The support person gets an in-app
  notification and an email when someone else extended or ended their
  access, and is then excluded from the organization one, so each person
  gets one notification (and one email) per event. Emails are in English,
  branded for the network.
  """

  require Logger

  alias Castmill.Accounts
  alias Castmill.EmailBrand
  alias Castmill.EmailDelivery
  alias Castmill.EmailLayout
  alias Castmill.Notifications
  alias Castmill.SupportAccess.SupportGrant

  @types_key "organizations.notifications.types"

  def granted(%SupportGrant{} = grant) do
    notify_organization(
      grant,
      "support_access_granted",
      "supportAccessGranted",
      grant.granted_by_id,
      []
    )
  end

  def extended(%SupportGrant{} = grant, actor_id) do
    notify(grant, "support_access_extended", "supportAccessExtended", actor_id)
  end

  def ended(%SupportGrant{} = grant) do
    notify(grant, "support_access_ended", "supportAccessEnded", grant.ended_by_id)
  end

  # The support person is told when someone else changed their access. That
  # personal notification replaces the organization one for them (they may
  # still be a member, e.g. after an extension or a conversion).
  defp notify(grant, type, key, actor_id) do
    support_user = support_user(grant, actor_id)
    excluded = if support_user, do: [support_user.id], else: []
    notify_organization(grant, type, key, actor_id, excluded)
    if support_user, do: notify_support_user(support_user, grant, type, key, actor_id)
  end

  defp support_user(%SupportGrant{user_id: nil}, _actor_id), do: nil
  defp support_user(%SupportGrant{user_id: actor_id}, actor_id), do: nil
  defp support_user(%SupportGrant{user_id: user_id}, _actor_id), do: Accounts.get_user(user_id)

  # Organization notifications need the organization (gone once deleted).
  defp notify_organization(%SupportGrant{organization_id: nil}, _type, _key, _actor, _excl),
    do: :ok

  defp notify_organization(grant, type, key, actor_id, excluded_user_ids) do
    metadata =
      if excluded_user_ids == [],
        do: metadata(grant),
        else: Map.put(metadata(grant), :excluded_user_ids, excluded_user_ids)

    Notifications.create_organization_notification(%{
      organization_id: grant.organization_id,
      title_key: "#{@types_key}.#{key}.title",
      description_key: "#{@types_key}.#{key}.description",
      type: type,
      actor_id: actor_id,
      actor_type: if(actor_id, do: "user", else: "system"),
      link: "/org/#{grant.organization_id}/organization",
      metadata: metadata
    })
    |> log_error(type)
  end

  defp notify_support_user(user, grant, type, key, actor_id) do
    Notifications.create_user_notification(%{
      user_id: user.id,
      title_key: "#{@types_key}.#{key}.titleSelf",
      description_key: "#{@types_key}.#{key}.descriptionSelf",
      type: type,
      actor_id: actor_id,
      actor_type: if(actor_id, do: "user", else: "system"),
      metadata: metadata(grant)
    })
    |> log_error(type)

    email_support_user(user, grant, type)
  end

  defp metadata(grant) do
    %{
      grant_id: grant.id,
      organization_id: grant.organization_id,
      organization_name: grant.organization_name,
      user_name: grant.user_name,
      user_email: grant.user_email,
      role: grant.role,
      origin: grant.origin,
      expires_at: grant.expires_at,
      reason: grant.end_reason
    }
  end

  defp email_support_user(user, grant, type) do
    brand = EmailBrand.for_network(grant.network_id)
    subject = subject(type, grant)

    url =
      if brand.dashboard_url && type == "support_access_extended",
        do: "#{brand.dashboard_url}/org/#{grant.organization_id}/organization"

    {html, text} =
      EmailLayout.render(brand,
        subject: subject,
        preheader: subject <> ".",
        blocks:
          [{:heading, subject}, {:text, body(type, grant)}] ++
            if(url, do: [{:button, "Open organization", url}], else: []) ++
            [
              {:note,
               "You're receiving this because you had support access to this organization."}
            ]
      )

    Swoosh.Email.new()
    |> Swoosh.Email.to(user.email)
    |> EmailBrand.put_sender(brand)
    |> Swoosh.Email.subject(subject)
    |> Swoosh.Email.html_body(html)
    |> Swoosh.Email.text_body(text)
    |> EmailDelivery.deliver(context: "support_access.#{type}")
    |> log_error(type)
  end

  @doc false
  def subject("support_access_extended", grant),
    do: "Your support access to #{grant.organization_name} was extended"

  def subject("support_access_ended", grant),
    do: "Your support access to #{grant.organization_name} ended"

  defp body("support_access_extended", grant) do
    [
      "You can work in ",
      {:strong, grant.organization_name},
      " until ",
      format_date(grant.expires_at),
      "."
    ]
  end

  defp body("support_access_ended", grant) do
    [
      "Your access to ",
      {:strong, grant.organization_name},
      " ended",
      reason_text(grant.end_reason),
      "."
    ]
  end

  defp reason_text("expired"), do: " because its time was up"
  defp reason_text("revoked"), do: ": an administrator ended it"
  defp reason_text("converted"), do: ": you are now a permanent member"
  defp reason_text("staff_removed"), do: " because you are no longer network staff"
  defp reason_text("cancelled"), do: " because the organization was deleted"

  defp reason_text("network_changed"),
    do: " because the organization moved to another network"

  defp reason_text(_reason), do: ""

  @doc """
  A grant's date for emails, "2026-12-28 10:00 UTC". Also takes the ISO 8601
  string a notification's metadata holds.
  """
  def format_date(%DateTime{} = date), do: Calendar.strftime(date, "%Y-%m-%d %H:%M UTC")

  def format_date(date) when is_binary(date) do
    case DateTime.from_iso8601(date) do
      {:ok, date, _offset} -> format_date(date)
      _ -> date
    end
  end

  def format_date(_date), do: "-"

  defp log_error({:error, reason} = error, type) do
    Logger.error("Could not send the #{type} support access notification: #{inspect(reason)}")
    error
  end

  defp log_error(result, _type), do: result
end
