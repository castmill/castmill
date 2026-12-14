defmodule Castmill.Quotas do
  @moduledoc """
  The Quotas context.
  """
  import Ecto.Query, warn: false
  require Castmill.Organizations.OrganizationsUsers
  alias Castmill.Repo
  alias Castmill.Quotas.Plan
  alias Castmill.Quotas.PlansQuotas
  alias Castmill.Quotas.PlansOrganizations

  alias Castmill.Quotas.QuotasNetworks
  alias Castmill.Quotas.QuotasOrganizations

  # Resources whose plan/quota max values are stored in MB
  @mb_resources ~w(storage max_upload_size)a ++ ~w(storage max_upload_size)

  defp mb_to_bytes(mb), do: mb * 1_024 * 1_024

  @doc """
    Create a plan based on a list of resource types and their max values.
  """
  def create_plan(name, network_id, quotas) do
    plan = Repo.insert!(%Plan{name: name, network_id: network_id})

    Enum.each(quotas, fn quota ->
      Repo.insert!(%PlansQuotas{plan_id: plan.id, resource: quota.resource, max: quota.max})
    end)

    plan
  end

  @doc """
    Returns the list of plans
  """
  def list_plans() do
    Repo.all(Plan)
  end

  def list_plans(network_id) do
    Repo.all(from(plans in Plan, where: plans.network_id == ^network_id))
  end

  @doc """
    Delete a given plan
  """
  def delete_plan(id) do
    Plan
    |> where(id: ^id)
    |> Repo.delete_all()
  end

  @doc """
    Assign a given quota to a given network
  """
  def assign_quota_to_network(network_id, resource, max) do
    Repo.insert!(%QuotasNetworks{network_id: network_id, resource: resource, max: max})
  end

  @doc """
    Update a given quota for a given network
  """
  def update_quota_for_network(network_id, resource, max) do
    Repo.update_all(
      from(quotas in QuotasNetworks,
        where: quotas.network_id == ^network_id,
        where: quotas.resource == ^resource
      ),
      set: [max: max]
    )
  end

  @doc """
    Assign a given plan to a given organization
  """
  def assign_plan_to_organization(plan_id, organization_id) do
    Repo.insert!(%PlansOrganizations{plan_id: plan_id, organization_id: organization_id})
  end

  @doc """
    Set the default plan for a network.
    This plan will be used as fallback for all organizations in the network
    that don't have a specific plan assigned.
  """
  def set_network_default_plan(network_id, plan_id) do
    network = Repo.get!(Castmill.Networks.Network, network_id)

    network
    |> Castmill.Networks.Network.changeset(%{default_plan_id: plan_id})
    |> Repo.update()
  end

  @doc """
    Returns the quota for a given resource in a given organization. The quota
    is resolved in the following order:
    1. Organization-specific quota override
    2. Organization's assigned plan quota (if the plan has this resource)
    3. Network's default plan quota (using network.default_plan_id)
    4. Network's direct quota
    5. Returns zero as final fallback

    Note: If an organization has an assigned plan but that plan doesn't define
    a quota for the requested resource, it falls back to step 3 (network's default plan)
    rather than returning 0. This ensures backward compatibility when new resource
    types are added to the system.
  """
  def get_quota_for_organization(_organization_id, "widgets"), do: 0
  def get_quota_for_organization(_organization_id, :widgets), do: 0

  def get_quota_for_organization(organization_id, resource) do
    # 1. Check for organization-specific quota override
    organization_quota =
      Repo.one(
        from(quotas in QuotasOrganizations,
          where: quotas.organization_id == ^organization_id,
          where: quotas.resource == ^resource
        )
      )

    if organization_quota do
      organization_quota.max
    else
      # 2. Check for organization's assigned plan
      po =
        Repo.one(
          from(plans_organizations in PlansOrganizations,
            where: plans_organizations.organization_id == ^organization_id
          )
        )

      if po do
        plan_id = po.plan_id

        plan_quotas =
          Repo.one(
            from(plans_quotas in PlansQuotas,
              where: plans_quotas.plan_id == ^plan_id,
              where: plans_quotas.resource == ^resource
            )
          )

        if plan_quotas do
          plan_quotas.max
        else
          # Plan exists but doesn't have this resource quota
          # Fall back to network's default plan
          get_quota_from_network_default_plan(organization_id, resource)
        end
      else
        # 3. Fall back to network's default plan
        get_quota_from_network_default_plan(organization_id, resource)
      end
    end
  end

  @doc """
    Returns the quota for a given resource in a given organization, normalised to
    bytes for storage-related resources (`:storage`, `"storage"`,
    `:max_upload_size`, `"max_upload_size"`).

    For all other resources the raw count is returned unchanged.
    This is the preferred API when you need to **compare** a quota limit with
    actual byte-level usage (file sizes, upload sizes, etc.).
  """
  def get_quota_for_organization_bytes(organization_id, resource) do
    raw = get_quota_for_organization(organization_id, resource)

    if resource in @mb_resources do
      mb_to_bytes(raw)
    else
      raw
    end
  end

  # Get quota from the network's default plan.
  # Uses the network's default_plan_id field to find the default plan.
  defp get_quota_from_network_default_plan(organization_id, resource) do
    # Get the organization with its network preloaded
    org =
      Repo.one(
        from(o in Castmill.Organizations.Organization,
          where: o.id == ^organization_id,
          join: n in assoc(o, :network),
          preload: [network: n]
        )
      )

    if org && org.network && org.network.default_plan_id do
      # Get the quota from the default plan
      plan_quota =
        Repo.one(
          from(plans_quotas in PlansQuotas,
            where: plans_quotas.plan_id == ^org.network.default_plan_id,
            where: plans_quotas.resource == ^resource
          )
        )

      if plan_quota do
        plan_quota.max
      else
        # Fall back to network's direct quotas
        get_quota_for_network(org.network.id, resource)
      end
    else
      # Fall back to network's direct quotas if no default plan
      if org && org.network_id do
        get_quota_for_network(org.network_id, resource)
      else
        0
      end
    end
  end

  @doc """
    Returns the quota for a given resource in a given network. The quota
    is based on the network's quotas if the network has one,
    otherwise it's done against the network plan.
  """
  def get_quota_for_network(network_id, resource) do
    network_quotas =
      Repo.one(
        from(quotas in QuotasNetworks,
          where: quotas.network_id == ^network_id,
          where: quotas.resource == ^resource
        )
      )

    if network_quotas do
      network_quotas.max
    else
      0
    end
  end

  @doc """
    Returns the list of quotas for a given network.
  """
  def get_all_quotas_for_network(network_id) do
    Repo.all(from(quotas in QuotasNetworks, where: quotas.network_id == ^network_id))
  end

  @doc """
    Check if organization has enough quota for a given resource.
    The check is done against against the organization quotas if the organization has one,
    otherwise it's done against the organization plan.

    Returns true if the organization has enough quota, false otherwise.
  """
  def has_organization_enough_quota?(organization_id, resource, amount) do
    max_quota = get_quota_for_organization(organization_id, resource)
    max_quota >= amount
  end

  @doc """
    Check if network has enough quota for a given resource.
    The check is done against against the network's quotas if the network has one,
    otherwise it's done against the network plan.

    Returns true if the network has enough quota, false otherwise.
  """
  def has_network_enough_quota?(network_id, resource, amount) do
    max_quota = get_quota_for_network(network_id, resource)
    max_quota >= amount
  end

  @doc """
  Takes the storage quota lock of the organization's network (or of the
  organization when it has none) until the current transaction ends. Every
  storage writer (media uploads, feed media copies, widget designer assets)
  takes it before checking the storage it may use (`check_storage/2`) and
  holds it until the usage is committed, so concurrent writes in a network
  cannot exceed its limits together.

  It first locks the organization (`Castmill.Organizations.lock_organization/1`),
  so the network it reads stays current. Lock order: call it, or
  `Castmill.Organizations.lock_organization/1` explicitly, before locking or
  inserting any row of the organization (media, files, widgets); otherwise the
  writer can deadlock with the organization's deletion, which locks the
  organization and then its rows. Feed locks are the only exception and may
  come first (deletion takes them first too). Only the advisory storage lock
  itself should be taken as late as possible, since it serializes the network.
  """
  def lock_storage(organization_id) do
    network_id =
      case Castmill.Organizations.lock_organization(organization_id) do
        {:ok, network_id} -> network_id
        {:error, :not_found} -> nil
      end

    Repo.query!("SELECT pg_advisory_xact_lock(hashtext($1))", [
      "storage-quota:#{network_id || organization_id}"
    ])

    :ok
  end

  @doc """
  Reserves `bytes` of storage for the current transaction: takes
  `lock_storage/1` and runs `check_storage/2`. Call it in the transaction that
  commits the usage (as late as possible, it serializes the network's writes).
  """
  def reserve_storage(organization_id, bytes) do
    lock_storage(organization_id)
    check_storage(organization_id, bytes)
  end

  @doc """
  Whether an organization may store `bytes` more: within its `storage`
  quota and, when its network has one, within the network's storage limit
  (`networks.max_storage_mb`), which all of the network's organizations
  share. Returns `:ok`, `{:error, :quota_exceeded}` or
  `{:error, :network_storage_exceeded}`.
  """
  def check_storage(organization_id, bytes) do
    used = get_quota_used_for_organization(organization_id, :storage)
    quota = get_quota_for_organization_bytes(organization_id, :storage)

    cond do
      used + bytes > quota ->
        {:error, :quota_exceeded}

      not network_storage_available?(organization_id, bytes) ->
        {:error, :network_storage_exceeded}

      true ->
        :ok
    end
  end

  defp network_storage_available?(organization_id, bytes) do
    limit =
      from(o in Castmill.Organizations.Organization,
        join: n in assoc(o, :network),
        where: o.id == ^organization_id,
        select: {n.id, n.max_storage_mb}
      )
      |> Repo.one()

    case limit do
      {network_id, max_mb} when is_integer(max_mb) ->
        get_network_storage_used(network_id) + bytes <= mb_to_bytes(max_mb)

      _ ->
        true
    end
  end

  @doc """
  Bytes stored by all organizations of a network: their media files, copied
  feed media and widget designer assets.
  """
  def get_network_storage_used(network_id) do
    media_bytes =
      from(m in Castmill.Resources.Media,
        join: o in Castmill.Organizations.Organization,
        on: o.id == m.organization_id,
        join: fm in Castmill.Files.FilesMedias,
        on: fm.media_id == m.id,
        join: f in Castmill.Files.File,
        on: f.id == fm.file_id,
        where: o.network_id == ^network_id,
        select: type(coalesce(sum(f.size), 0), :integer)
      )
      |> Repo.one()

    upload_bytes =
      from(m in Castmill.Resources.Media,
        join: o in Castmill.Organizations.Organization,
        on: o.id == m.organization_id,
        where: o.network_id == ^network_id
      )
      |> media_upload_bytes()

    media_bytes + upload_bytes + Castmill.Feeds.Media.network_storage_used(network_id) +
      Castmill.Widgets.Authoring.network_storage_used(network_id)
  end

  @doc """
  The media `meta` key holding the bytes an upload reserved
  (`reserve_storage/2`) until it is transcoded and its files count instead.
  """
  def upload_reservation_key, do: "upload_size"

  @doc """
  Hours an upload reservation lasts without progress. A media whose
  transcoder has not reported progress for this long (its job was lost) stops
  reserving storage, and `Castmill.Workers.JobRecovery` marks it `:failed`
  instead of retrying it.
  """
  def upload_reservation_ttl_hours, do: 24

  @doc """
  When an upload reservation taken or renewed now expires
  (`upload_reservation_ttl_hours/0` from now), for the media `reserved_until`.
  """
  def upload_reservation_expiry do
    DateTime.utc_now()
    |> DateTime.add(upload_reservation_ttl_hours() * 3600, :second)
    |> DateTime.truncate(:second)
  end

  @doc """
  Narrows a media `query` to the media whose upload still reserves storage:
  it is still `:uploading` or `:transcoding` and its `reserved_until` has not
  passed. Such media has no files yet, so the size its upload reserved counts
  instead and concurrent uploads cannot exceed the limits. `:ready` and
  `:failed` are terminal: media in them never reserves storage nor matches
  the transcoders' updates again, however it got there.

  Only the server sets `reserved_until`: `Castmill.Resources.create_media/2`
  when it reserves the upload, and the transcoders, which only update media
  matching this query and renew it with each progress update
  (`Castmill.Resources.update_media_transcode/2`). They end the reservation
  (clearing `reserved_until`) by storing the files and setting the media
  `:ready`, or by setting it `:failed`, under the storage lock
  (`Castmill.Resources.complete_media_transcode/3`,
  `Castmill.Resources.fail_media_transcode/4`). Other media edits (a rename)
  neither extend nor bring back a reservation.
  """
  def reserving_uploads(query), do: from(m in query, where: ^live_upload_reservation())

  @doc """
  Narrows a media `query` to the `:uploading` or `:transcoding` media whose
  upload no longer reserves storage (the complement of `reserving_uploads/1`
  among those statuses), which `Castmill.Workers.JobRecovery` marks `:failed`.

  The predicate reads each row's own `reserved_until`, so an update waiting
  on a transcoder renewing the reservation rechecks the renewed deadline.
  """
  def expired_uploads(query) do
    from(m in query,
      where: m.status in [:uploading, :transcoding],
      where: ^dynamic([m], not coalesce(^live_upload_reservation(), false))
    )
  end

  defp live_upload_reservation do
    now = DateTime.utc_now()
    dynamic([m], m.status in [:uploading, :transcoding] and m.reserved_until > ^now)
  end

  defp media_upload_bytes(query) do
    from(m in reserving_uploads(query),
      select:
        type(
          coalesce(
            sum(
              fragment(
                "CASE WHEN jsonb_typeof(?->?) = 'number' THEN (?->>?)::numeric ELSE 0 END",
                m.meta,
                ^upload_reservation_key(),
                m.meta,
                ^upload_reservation_key()
              )
            ),
            0
          ),
          :integer
        )
    )
    |> Repo.one()
  end

  @doc """
    Check the amount of quota used for a given resource in a given organization.
    i.e. how many resources of a given type are used in a given organization.

    For storage, returns the total file size in bytes.
    For other resources, returns the count.

    To compare usage against a quota limit, pair this with
    `get_quota_for_organization_bytes/2` which returns storage/max_upload_size
    quotas already converted to bytes.
  """
  def get_quota_used_for_organization(organization_id, :storage) do
    # Sum the size of all files associated with media in the organization
    from(m in Castmill.Resources.Media,
      join: fm in Castmill.Files.FilesMedias,
      on: fm.media_id == m.id,
      join: f in Castmill.Files.File,
      on: f.id == fm.file_id,
      where: m.organization_id == ^organization_id,
      select: sum(f.size)
    )
    |> Repo.one()
    |> case do
      nil -> 0
      size -> size
    end
    |> Kernel.+(
      media_upload_bytes(
        from(m in Castmill.Resources.Media, where: m.organization_id == ^organization_id)
      )
    )
    |> Kernel.+(Castmill.Feeds.Media.storage_used(organization_id))
    |> Kernel.+(Castmill.Widgets.Authoring.storage_used(organization_id))
  end

  def get_quota_used_for_organization(organization_id, Castmill.Organizations.OrganizationsUsers) do
    # Count the people in the organization. AI agents are users too, but they
    # have their own quota (:agents). Network support staff with a support
    # grant are free: they count once made permanent members.
    from(ou in Castmill.Organizations.OrganizationsUsers,
      join: u in Castmill.Accounts.User,
      on: u.id == ou.user_id,
      where: ou.organization_id == ^organization_id and not u.is_agent,
      where: is_nil(ou.support_grant_id),
      where: Castmill.Organizations.OrganizationsUsers.active_membership?(ou),
      select: count(ou.user_id)
    )
    |> Repo.one()
  end

  def get_quota_used_for_organization(organization_id, Castmill.Widgets.WidgetConfig) do
    # Count widget instances (widgets_config) linked to playlist items in the organization.
    from(wc in Castmill.Widgets.WidgetConfig,
      join: pi in Castmill.Resources.PlaylistItem,
      on: wc.playlist_item_id == pi.id,
      join: p in Castmill.Resources.Playlist,
      on: pi.playlist_id == p.id,
      where: p.organization_id == ^organization_id,
      select: count(wc.id)
    )
    |> Repo.one()
  end

  def get_quota_used_for_organization(organization_id, schema_module) do
    from(r in schema_module,
      where: r.organization_id == ^organization_id,
      select: count(r.id)
    )
    |> Repo.one()
  end

  @doc """
    Add a quota for a network
  """
  def add_quota_to_network(network_id, resource, max) do
    Repo.insert!(%QuotasNetworks{network_id: network_id, resource: resource, max: max})
  end

  @doc """
    Returns the list of quotas for an organization.
  """
  def list_quotas(organization_id) do
    Repo.all(
      from(quotas in QuotasOrganizations, where: quotas.organization_id == ^organization_id)
    )
  end

  @doc """
  Sets an organization's override for `resource`, or removes it with `nil`
  so the organization's plan applies again. For trusted callers (root admin
  tools, SaaS add-ons); the dashboard API cannot change quotas.
  """
  def set_organization_quota(organization_id, resource, nil) do
    from(q in QuotasOrganizations,
      where: q.organization_id == ^organization_id and q.resource == ^resource
    )
    |> Repo.delete_all()

    :ok
  end

  def set_organization_quota(organization_id, resource, max) when is_integer(max) and max >= 0 do
    add_quota_to_organization(organization_id, resource, max)
    :ok
  end

  @doc "The resources organizations can have quotas for."
  def organization_quota_resources, do: Ecto.Enum.values(QuotasOrganizations, :resource)

  @doc """
    Add a quota for an organization.
  """
  def add_quota_to_organization(organization_id, resource, max) do
    Repo.insert!(
      %QuotasOrganizations{
        organization_id: organization_id,
        resource: resource,
        max: max
      },
      on_conflict: {:replace, [:max, :updated_at]},
      conflict_target: [:organization_id, :resource]
    )
  end

  @doc """
    Update a quota for an organization.
  """
  def update_quota(%QuotasOrganizations{} = quotas_organization, attrs) do
    quotas_organization
    |> QuotasOrganizations.changeset(attrs)
    |> Repo.update()
  end
end
