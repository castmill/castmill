defmodule Castmill.Tags do
  @moduledoc """
  The Tags context.

  This module provides functions for managing tags and tag groups, which allow
  users to organize their resources (medias, devices, playlists, channels)
  according to their own taxonomy.

  ## Key Concepts

  - **Tags**: User-defined labels for organizing resources
  - **Tag Groups**: Optional categories for organizing tags (e.g., "Location", "Campaign")
  - **Resource Tags**: Association between tags and resources (polymorphic)

  ## Usage Examples

      # Create a tag
      {:ok, tag} = Tags.create_tag(%{
        name: "London Office",
        color: "#3B82F6",
        organization_id: org_id
      })

      # Tag a resource
      {:ok, _} = Tags.tag_resource(tag.id, :media, media_id)

      # Get all resources with specific tags
      media_ids = Tags.get_resource_ids_with_tags(:media, [tag_id1, tag_id2], :any)

      # Filter query by tags
      query = Tags.filter_by_tags(Media.base_query(), :media, [tag_id1, tag_id2])
  """

  import Ecto.Query, warn: false
  alias Castmill.Repo

  alias Castmill.Tags.Tag
  alias Castmill.Tags.TagGroup
  alias Castmill.Tags.ResourceTag
  alias Castmill.Organizations.Organization

  # ============================================================================
  # Tag Groups
  # ============================================================================

  @doc """
  Returns the list of tag groups for an organization.

  ## Options

    * `:preload_tags` - When true, preloads the tags for each group

  ## Examples

      iex> list_tag_groups(org_id)
      [%TagGroup{}, ...]

      iex> list_tag_groups(org_id, preload_tags: true)
      [%TagGroup{tags: [%Tag{}, ...]}, ...]
  """
  def list_tag_groups(organization_id, opts \\ []) do
    query =
      TagGroup.base_query()
      |> TagGroup.where_organization_id(organization_id)
      |> TagGroup.order_by_position()

    query =
      if Keyword.get(opts, :preload_tags, false) do
        from(tg in query, preload: [:tags])
      else
        query
      end

    Repo.all(query)
  end

  @doc """
  Gets a single tag group.

  Raises `Ecto.NoResultsError` if the Tag group does not exist.
  """
  def get_tag_group!(id), do: Repo.get!(TagGroup, id)

  @doc """
  Gets a single tag group by id, returning nil if not found.
  """
  def get_tag_group(id), do: Repo.get(TagGroup, id)

  @doc """
  Gets a tag group of the given organization by id, returning nil if it does
  not exist, belongs to another organization or the id is malformed.
  """
  def get_tag_group(organization_id, id) do
    case parse_integer_id(id) do
      {:ok, id} -> Repo.get_by(TagGroup, id: id, organization_id: organization_id)
      :error -> nil
    end
  end

  @doc """
  Creates a tag group. Returns `{:error, :quota_exceeded}` when the
  organization's `tag_groups` quota is used up.
  """
  def create_tag_group(attrs \\ %{}) do
    create_with_quota(attrs, TagGroup, :tag_groups)
  end

  @doc """
  Updates a tag group.
  """
  def update_tag_group(%TagGroup{} = tag_group, attrs) do
    tag_group
    |> TagGroup.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Deletes a tag group.

  Tags in the group will have their tag_group_id set to nil (not deleted).
  """
  def delete_tag_group(%TagGroup{} = tag_group) do
    Repo.delete(tag_group)
  end

  # ============================================================================
  # Tags
  # ============================================================================

  @doc """
  Returns the list of tags for an organization.

  ## Options

    * `:tag_group_id` - Filter by tag group
    * `:preload_tag_group` - When true, preloads the tag group

  ## Examples

      iex> list_tags(org_id)
      [%Tag{}, ...]

      iex> list_tags(org_id, tag_group_id: 1)
      [%Tag{}, ...]
  """
  def list_tags(organization_id, opts \\ []) do
    query =
      Tag.base_query()
      |> Tag.where_organization_id(organization_id)
      |> Tag.where_tag_group_id(Keyword.get(opts, :tag_group_id))
      |> Tag.order_by_position()

    query =
      if Keyword.get(opts, :preload_tag_group, false) do
        Tag.preload_tag_group(query)
      else
        query
      end

    Repo.all(query)
  end

  @doc """
  Gets a single tag.

  Raises `Ecto.NoResultsError` if the Tag does not exist.
  """
  def get_tag!(id), do: Repo.get!(Tag, id)

  @doc """
  Gets a single tag by id, returning nil if not found.
  """
  def get_tag(id), do: Repo.get(Tag, id)

  @doc """
  Gets a tag of the given organization by id, returning nil if it does not
  exist, belongs to another organization or the id is malformed.
  """
  def get_tag(organization_id, id) do
    case parse_integer_id(id) do
      {:ok, id} -> Repo.get_by(Tag, id: id, organization_id: organization_id)
      :error -> nil
    end
  end

  @doc """
  Returns `{:ok, tag_ids}` (as integers) when every given tag id belongs to
  the organization, otherwise `:error`.
  """
  def organization_tag_ids(organization_id, tag_ids) when is_list(tag_ids) do
    with {:ok, ids} <- parse_integer_ids(tag_ids) do
      unique_ids = Enum.uniq(ids)

      count =
        from(t in Tag,
          where: t.organization_id == ^organization_id and t.id in ^unique_ids,
          select: count(t.id)
        )
        |> Repo.one()

      if count == length(unique_ids), do: {:ok, ids}, else: :error
    end
  end

  def organization_tag_ids(_organization_id, _tag_ids), do: :error

  @doc """
  Returns `{:ok, resource_ids}` when every resource of the given type and ids
  belongs to the organization, otherwise `:error`. Malformed ids, unsupported
  types and empty lists return `:error`.

  Resource ids may be given as strings or integers; devices use UUIDs, other
  resource types integer ids. The returned ids are strings in canonical form
  (lowercase hyphenated UUIDs, decimal integers), in the given order, which is
  how resource tags store them.
  """
  def organization_resource_ids(organization_id, resource_type, resource_ids)
      when is_list(resource_ids) and resource_ids != [] do
    with {:ok, schema} <- resource_schema(resource_type),
         {:ok, ids} <- cast_resource_ids_strict(resource_type, resource_ids) do
      unique_ids = Enum.uniq(ids)

      count =
        from(r in schema,
          where: r.organization_id == ^organization_id and r.id in ^unique_ids,
          select: count(r.id)
        )
        |> Repo.one()

      if count == length(unique_ids),
        do: {:ok, Enum.map(ids, &to_string/1)},
        else: :error
    else
      _ -> :error
    end
  end

  def organization_resource_ids(_organization_id, _resource_type, _resource_ids), do: :error

  defp resource_schema(:media), do: {:ok, Castmill.Resources.Media}
  defp resource_schema(:device), do: {:ok, Castmill.Devices.Device}
  defp resource_schema(:playlist), do: {:ok, Castmill.Resources.Playlist}
  defp resource_schema(:channel), do: {:ok, Castmill.Resources.Channel}
  defp resource_schema(_), do: :error

  defp cast_resource_ids_strict(:device, ids) do
    Enum.reduce_while(ids, {:ok, []}, fn id, {:ok, acc} ->
      case cast_uuid(id) do
        {:ok, uuid} -> {:cont, {:ok, [uuid | acc]}}
        :error -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, acc} -> {:ok, Enum.reverse(acc)}
      :error -> :error
    end
  end

  defp cast_resource_ids_strict(_type, ids), do: parse_integer_ids(ids)

  # Only textual UUIDs; Ecto.UUID.cast/1 also accepts raw 16-byte binaries.
  defp cast_uuid(id) when is_binary(id) and byte_size(id) > 16, do: Ecto.UUID.cast(id)
  defp cast_uuid(_), do: :error

  defp parse_integer_ids(ids) do
    Enum.reduce_while(ids, {:ok, []}, fn id, {:ok, acc} ->
      case parse_integer_id(id) do
        {:ok, int} -> {:cont, {:ok, [int | acc]}}
        :error -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, acc} -> {:ok, Enum.reverse(acc)}
      :error -> :error
    end
  end

  # Ids are Postgres bigints; larger values cannot match a row and would make
  # the query raise.
  @max_bigint 9_223_372_036_854_775_807

  defp parse_integer_id(id) when is_integer(id) and id > 0 and id <= @max_bigint, do: {:ok, id}

  defp parse_integer_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {int, ""} -> parse_integer_id(int)
      _ -> :error
    end
  end

  defp parse_integer_id(_), do: :error

  @doc """
  Creates a tag. Returns `{:error, :quota_exceeded}` when the organization's
  `tags` quota is used up.
  """
  def create_tag(attrs \\ %{}) do
    create_with_quota(attrs, Tag, :tags)
  end

  # Without an organization the changeset reports the missing field instead.
  defp check_quota(attrs, schema, resource) do
    organization_id = attrs[:organization_id] || attrs["organization_id"]

    if is_nil(organization_id) or
         Castmill.Quotas.get_quota_used_for_organization(organization_id, schema) <
           Castmill.Quotas.get_quota_for_organization(organization_id, resource),
       do: :ok,
       else: {:error, :quota_exceeded}
  end

  defp create_with_quota(attrs, schema, resource) do
    organization_id = attrs[:organization_id] || attrs["organization_id"]

    Ecto.Multi.new()
    |> Ecto.Multi.run(:quota, fn repo, _changes ->
      if organization_id do
        repo.one(
          from(o in Organization,
            where: o.id == ^organization_id,
            lock: "FOR UPDATE",
            select: o.id
          )
        )
      end

      check_quota(attrs, schema, resource)
      |> case do
        :ok -> {:ok, :checked}
        error -> error
      end
    end)
    |> Ecto.Multi.insert(:record, fn _changes ->
      apply(schema, :changeset, [struct(schema), attrs])
    end)
    |> Repo.transaction()
    |> case do
      {:ok, %{record: record}} -> {:ok, record}
      {:error, :quota, :quota_exceeded, _changes} -> {:error, :quota_exceeded}
      {:error, :record, changeset, _changes} -> {:error, changeset}
    end
  end

  @doc """
  Updates a tag.
  """
  def update_tag(%Tag{} = tag, attrs) do
    tag
    |> Tag.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Deletes a tag.

  This will also delete all resource_tags associations.
  """
  def delete_tag(%Tag{} = tag) do
    Repo.delete(tag)
  end

  @doc """
  Returns the default color palette for tags.
  """
  def color_palette, do: Tag.color_palette()

  # ============================================================================
  # Resource Tags
  # ============================================================================

  @doc """
  Gets tags for a specific resource.

  ## Examples

      iex> get_resource_tags(:media, 42)
      [%Tag{}, ...]
  """
  def get_resource_tags(resource_type, resource_id) do
    from(t in Tag,
      join: rt in ResourceTag,
      on: rt.tag_id == t.id,
      where: rt.resource_type == ^resource_type and rt.resource_id == ^resource_id,
      order_by: [asc: t.position, asc: t.name]
    )
    |> Repo.all()
  end

  @doc """
  Tags a resource with a specific tag.

  ## Examples

      iex> tag_resource(tag_id, :media, 42)
      {:ok, %ResourceTag{}}

      iex> tag_resource(invalid_tag_id, :media, 42)
      {:error, %Ecto.Changeset{}}
  """
  def tag_resource(tag_id, resource_type, resource_id) do
    %ResourceTag{}
    |> ResourceTag.changeset(%{
      tag_id: tag_id,
      resource_type: resource_type,
      resource_id: resource_id
    })
    |> Repo.insert(on_conflict: :nothing)
  end

  @doc """
  Untags a resource (removes a specific tag from it).

  ## Examples

      iex> untag_resource(tag_id, :media, 42)
      {:ok, %ResourceTag{}}

      iex> untag_resource(tag_id, :media, non_existent_id)
      {:error, :not_found}
  """
  def untag_resource(tag_id, resource_type, resource_id) do
    case Repo.get_by(ResourceTag,
           tag_id: tag_id,
           resource_type: resource_type,
           resource_id: resource_id
         ) do
      nil -> {:error, :not_found}
      resource_tag -> Repo.delete(resource_tag)
    end
  end

  @doc """
  Sets the tags for a resource, replacing all existing tags.

  ## Examples

      iex> set_resource_tags(:media, 42, [tag_id1, tag_id2])
      {:ok, [%ResourceTag{}, ...]}
  """
  def set_resource_tags(resource_type, resource_id, tag_ids) when is_list(tag_ids) do
    Repo.transaction(fn ->
      # Delete existing tags
      from(rt in ResourceTag,
        where: rt.resource_type == ^resource_type and rt.resource_id == ^resource_id
      )
      |> Repo.delete_all()

      # Insert new tags
      now = DateTime.utc_now() |> DateTime.truncate(:second)

      entries =
        tag_ids
        |> Enum.map(fn tag_id ->
          %{
            tag_id: tag_id,
            resource_type: resource_type,
            resource_id: resource_id,
            inserted_at: now,
            updated_at: now
          }
        end)

      case entries do
        [] ->
          []

        _ ->
          {_, inserted_tags} = Repo.insert_all(ResourceTag, entries, returning: true)
          inserted_tags
      end
    end)
  end

  @doc """
  Adds multiple tags to a resource (without removing existing tags).

  ## Examples

      iex> add_tags_to_resource(:media, 42, [tag_id1, tag_id2])
      {:ok, [%ResourceTag{}, ...]}
  """
  def add_tags_to_resource(resource_type, resource_id, tag_ids) when is_list(tag_ids) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    entries =
      tag_ids
      |> Enum.map(fn tag_id ->
        %{
          tag_id: tag_id,
          resource_type: resource_type,
          resource_id: resource_id,
          inserted_at: now,
          updated_at: now
        }
      end)

    case entries do
      [] ->
        {:ok, []}

      _ ->
        {_, inserted_tags} =
          Repo.insert_all(ResourceTag, entries, on_conflict: :nothing, returning: true)

        {:ok, inserted_tags}
    end
  end

  @doc """
  Removes all tags from a resource.

  ## Examples

      iex> clear_resource_tags(:media, 42)
      {count, nil}
  """
  def clear_resource_tags(resource_type, resource_id) do
    from(rt in ResourceTag,
      where: rt.resource_type == ^resource_type and rt.resource_id == ^resource_id
    )
    |> Repo.delete_all()
  end

  # ============================================================================
  # Tag Filtering for Queries
  # ============================================================================

  @doc """
  Gets resource IDs that match the given tag filters.

  ## Options

    * `:mode` - `:any` (OR logic) or `:all` (AND logic). Default: `:any`

  ## Examples

      # Resources with ANY of the tags
      iex> get_resource_ids_with_tags(:media, [1, 2, 3], :any)
      [1, 2, 5, 8]

      # Resources with ALL of the tags
      iex> get_resource_ids_with_tags(:media, [1, 2], :all)
      [2, 8]
  """
  def get_resource_ids_with_tags(resource_type, tag_ids, mode \\ :any)

  def get_resource_ids_with_tags(_resource_type, [], _mode), do: []

  def get_resource_ids_with_tags(resource_type, tag_ids, :any) do
    ResourceTag.resource_ids_with_any_tags(resource_type, tag_ids)
    |> Repo.all()
  end

  def get_resource_ids_with_tags(resource_type, tag_ids, :all) do
    ResourceTag.resource_ids_with_all_tags(resource_type, tag_ids)
    |> Repo.all()
  end

  @doc """
  Filters a query to resources that are missing tags from the given tag group.
  """
  def filter_missing_tag_group(query, resource_type, tag_group_id, opts \\ [])

  def filter_missing_tag_group(query, _resource_type, nil, _opts), do: query

  def filter_missing_tag_group(query, resource_type, tag_group_id, opts)
      when is_integer(tag_group_id) do
    id_field = Keyword.get(opts, :id_field, :id)
    parent_alias = parent_alias_for_query(query, resource_type)

    build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, parent_alias)
  end

  def filter_missing_tag_group(query, _resource_type, _tag_group_id, _opts), do: query

  defp build_missing_tag_group_query(
         query,
         resource_type,
         tag_group_id,
         id_field,
         :resource_query
       ) do
    from(q in query,
      as: :resource_query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:resource_query) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, :media) do
    from(q in query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:media) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, :playlist) do
    from(q in query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:playlist) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, :channel) do
    from(q in query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:channel) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, :device) do
    from(q in query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:device) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp build_missing_tag_group_query(query, resource_type, tag_group_id, id_field, :resource) do
    from(q in query,
      where:
        not exists(
          from(rt in ResourceTag,
            join: t in Tag,
            on: t.id == rt.tag_id,
            where:
              rt.resource_type == ^resource_type and
                t.tag_group_id == ^tag_group_id and
                rt.resource_id == parent_as(:resource) |> field(^id_field) |> type(:string),
            select: 1
          )
        )
    )
  end

  defp parent_alias_for_query(query, resource_type) do
    aliases = Map.keys(query.aliases || %{})

    case aliases do
      [] ->
        :resource_query

      _ ->
        default_alias_for_resource_type(resource_type)
    end
  end

  defp default_alias_for_resource_type(:media), do: :media
  defp default_alias_for_resource_type(:playlist), do: :playlist
  defp default_alias_for_resource_type(:channel), do: :channel
  defp default_alias_for_resource_type(:device), do: :device
  defp default_alias_for_resource_type(:layout), do: :resource
  defp default_alias_for_resource_type(_), do: :resource_query

  @doc """
  Filters a query to only include resources with the given tags.

  This is useful for adding tag filtering to existing resource queries.

  ## Options

    * `:mode` - `:any` (OR logic) or `:all` (AND logic). Default: `:any`
    * `:id_field` - The field name for the resource ID in the query. Default: `:id`

  ## Examples

      # In a resource context (e.g., Medias):
      def list_medias(org_id, opts) do
        query = Media.base_query()
        |> Media.where_organization_id(org_id)

        tag_ids = Keyword.get(opts, :tag_ids, [])
        query = Tags.filter_by_tags(query, :media, tag_ids)

        Repo.all(query)
      end
  """
  def filter_by_tags(query, _resource_type, []), do: query

  def filter_by_tags(query, resource_type, tag_ids, opts \\ []) when is_list(tag_ids) do
    mode = Keyword.get(opts, :mode, :any)
    id_field = Keyword.get(opts, :id_field, :id)

    resource_ids = get_resource_ids_with_tags(resource_type, tag_ids, mode)

    case resource_ids do
      [] ->
        # No resources match - return empty result
        from(q in query, where: false)

      ids ->
        # resource_ids are stored as strings. For resources with integer PKs
        # (media, playlist, channel) we convert them back to integers so the
        # IN clause matches the column type. For UUID PKs (device) we keep
        # them as strings — Ecto handles the binary_id cast automatically.
        typed_ids = cast_resource_ids(resource_type, ids)
        from(q in query, where: field(q, ^id_field) in ^typed_ids)
    end
  end

  # Devices use binary_id (UUID) primary keys — keep as strings.
  # Filter out any non-UUID values (e.g. garbage from pre-migration data).
  defp cast_resource_ids(:device, ids) do
    Enum.filter(ids, &valid_uuid?/1)
  end

  # All other resource types use integer primary keys.
  # Filter out any values that can't be parsed as integers.
  defp cast_resource_ids(_type, ids) do
    ids
    |> Enum.flat_map(fn id ->
      case Integer.parse(id) do
        {int_val, ""} -> [int_val]
        _ -> []
      end
    end)
  end

  # Validates that a string is a valid UUID (8-4-4-4-12 hex format).
  defp valid_uuid?(str) when is_binary(str) do
    Regex.match?(~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i, str)
  end

  defp valid_uuid?(_), do: false

  # ============================================================================
  # Bulk Operations
  # ============================================================================

  @doc """
  Adds a tag to multiple resources at once.

  ## Examples

      iex> bulk_tag_resources(tag_id, :media, [1, 2, 3, 4, 5])
      {:ok, 5}
  """
  def bulk_tag_resources(tag_id, resource_type, resource_ids) when is_list(resource_ids) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    entries =
      resource_ids
      |> Enum.map(fn resource_id ->
        %{
          tag_id: tag_id,
          resource_type: resource_type,
          resource_id: resource_id,
          inserted_at: now,
          updated_at: now
        }
      end)

    case entries do
      [] ->
        {:ok, 0}

      _ ->
        {count, _} = Repo.insert_all(ResourceTag, entries, on_conflict: :nothing)
        {:ok, count}
    end
  end

  @doc """
  Removes a tag from multiple resources at once.

  ## Examples

      iex> bulk_untag_resources(tag_id, :media, [1, 2, 3, 4, 5])
      {:ok, 5}
  """
  def bulk_untag_resources(tag_id, resource_type, resource_ids) when is_list(resource_ids) do
    {count, _} =
      from(rt in ResourceTag,
        where:
          rt.tag_id == ^tag_id and rt.resource_type == ^resource_type and
            rt.resource_id in ^resource_ids
      )
      |> Repo.delete_all()

    {:ok, count}
  end

  # ============================================================================
  # Statistics
  # ============================================================================

  @doc """
  Counts the number of resources tagged with a specific tag.

  ## Examples

      iex> count_resources_with_tag(tag_id)
      42

      iex> count_resources_with_tag(tag_id, :media)
      15
  """
  def count_resources_with_tag(tag_id, resource_type \\ nil) do
    query = from(rt in ResourceTag, where: rt.tag_id == ^tag_id)

    query =
      if resource_type do
        from(rt in query, where: rt.resource_type == ^resource_type)
      else
        query
      end

    Repo.aggregate(query, :count)
  end

  @doc """
  Returns tag usage statistics for an organization.

  ## Examples

      iex> get_tag_usage_stats(org_id)
      [%{tag: %Tag{}, count: 42}, ...]
  """
  def get_tag_usage_stats(organization_id) do
    from(t in Tag,
      left_join: rt in ResourceTag,
      on: rt.tag_id == t.id,
      where: t.organization_id == ^organization_id,
      group_by: t.id,
      select: %{tag: t, count: count(rt.resource_id)},
      order_by: [desc: count(rt.resource_id), asc: t.name]
    )
    |> Repo.all()
  end
end
