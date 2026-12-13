defmodule CastmillWeb.TagController do
  @moduledoc """
  Controller for managing tags and tag groups.

  Provides CRUD operations for:
  - Tags: User-defined labels for organizing resources
  - Tag Groups: Optional categories for organizing tags
  - Resource Tags: Associations between tags and resources
  """

  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Tags
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  # ============================================================================
  # Access Control
  # ============================================================================

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, action, %{"organization_id" => organization_id})
      when action in [
             :list_tags,
             :list_tag_groups,
             :show_tag,
             :show_tag_group,
             :get_resource_tags,
             :color_palette,
             :stats
           ] do
    # Read access requires being a member of the organization, whatever the role
    {:ok,
     Organizations.has_any_role?(organization_id, actor_id, Castmill.Organizations.Role.core())}
  end

  def check_access(actor_id, action, %{"organization_id" => organization_id})
      when action in [
             :create_tag,
             :update_tag,
             :delete_tag,
             :create_tag_group,
             :update_tag_group,
             :delete_tag_group,
             :tag_resource,
             :untag_resource,
             :set_resource_tags,
             :bulk_tag,
             :bulk_untag
           ] do
    # Write access requires admin or manager role
    {:ok, Organizations.has_any_role?(organization_id, actor_id, [:admin, :manager])}
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash)

  # ============================================================================
  # Tag Groups
  # ============================================================================

  @doc """
  Lists all tag groups for an organization.

  GET /api/dashboard/organizations/:organization_id/tag-groups
  """
  def list_tag_groups(conn, %{"organization_id" => organization_id} = params) do
    preload_tags = Map.get(params, "preload_tags", "false") == "true"

    tag_groups = Tags.list_tag_groups(organization_id, preload_tags: preload_tags)

    conn
    |> put_status(:ok)
    |> json(%{data: tag_groups})
  end

  @doc """
  Gets a single tag group.

  GET /api/dashboard/organizations/:organization_id/tag-groups/:id
  """
  def show_tag_group(conn, %{"organization_id" => organization_id, "id" => id}) do
    case Tags.get_tag_group(organization_id, id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Tag group not found"})

      tag_group ->
        conn
        |> put_status(:ok)
        |> json(%{data: tag_group})
    end
  end

  @doc """
  Creates a new tag group.

  POST /api/dashboard/organizations/:organization_id/tag-groups
  """
  def create_tag_group(conn, %{"organization_id" => organization_id} = params) do
    attrs =
      params
      |> Map.take(["name", "color", "icon", "position"])
      |> Map.put("organization_id", organization_id)

    case Tags.create_tag_group(attrs) do
      {:ok, tag_group} ->
        conn
        |> put_status(:created)
        |> json(%{data: tag_group})

      {:error, :quota_exceeded} ->
        quota_exceeded(conn, "The organization's tag group quota is used up")

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_errors(changeset)})
    end
  end

  @doc """
  Updates a tag group.

  PUT /api/dashboard/organizations/:organization_id/tag-groups/:id
  """
  def update_tag_group(conn, %{"organization_id" => organization_id, "id" => id} = params) do
    case Tags.get_tag_group(organization_id, id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Tag group not found"})

      tag_group ->
        attrs = Map.take(params, ["name", "color", "icon", "position"])

        case Tags.update_tag_group(tag_group, attrs) do
          {:ok, updated} ->
            conn
            |> put_status(:ok)
            |> json(%{data: updated})

          {:error, changeset} ->
            conn
            |> put_status(:unprocessable_entity)
            |> json(%{errors: format_errors(changeset)})
        end
    end
  end

  @doc """
  Deletes a tag group.

  DELETE /api/dashboard/organizations/:organization_id/tag-groups/:id
  """
  def delete_tag_group(conn, %{"organization_id" => organization_id, "id" => id}) do
    case Tags.get_tag_group(organization_id, id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Tag group not found"})

      tag_group ->
        case Tags.delete_tag_group(tag_group) do
          {:ok, _} ->
            conn
            |> put_status(:ok)
            |> json(%{success: true})

          {:error, changeset} ->
            conn
            |> put_status(:unprocessable_entity)
            |> json(%{errors: format_errors(changeset)})
        end
    end
  end

  # ============================================================================
  # Tags
  # ============================================================================

  @doc """
  Lists all tags for an organization.

  GET /api/dashboard/organizations/:organization_id/tags

  Query params:
    - tag_group_id: Filter by tag group
    - preload_tag_group: Include tag group data (true/false)
  """
  def list_tags(conn, %{"organization_id" => organization_id} = params) do
    opts = [
      tag_group_id: Map.get(params, "tag_group_id"),
      preload_tag_group: Map.get(params, "preload_tag_group", "false") == "true"
    ]

    tags = Tags.list_tags(organization_id, opts)

    conn
    |> put_status(:ok)
    |> json(%{data: tags})
  end

  @doc """
  Gets a single tag.

  GET /api/dashboard/organizations/:organization_id/tags/:id
  """
  def show_tag(conn, %{"organization_id" => organization_id, "id" => id}) do
    case Tags.get_tag(organization_id, id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Tag not found"})

      tag ->
        conn
        |> put_status(:ok)
        |> json(%{data: tag})
    end
  end

  @doc """
  Creates a new tag.

  POST /api/dashboard/organizations/:organization_id/tags
  """
  def create_tag(conn, %{"organization_id" => organization_id} = params) do
    attrs =
      params
      |> Map.take(["name", "color", "position", "tag_group_id"])
      |> Map.put("organization_id", organization_id)

    with :ok <- check_tag_group(organization_id, attrs) do
      case Tags.create_tag(attrs) do
        {:ok, tag} ->
          conn
          |> put_status(:created)
          |> json(%{data: tag})

        {:error, :quota_exceeded} ->
          quota_exceeded(conn, "The organization's tag quota is used up")

        {:error, changeset} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{errors: format_errors(changeset)})
      end
    else
      {:error, :tag_group_not_found} -> tag_group_not_found(conn)
    end
  end

  @doc """
  Updates a tag.

  PUT /api/dashboard/organizations/:organization_id/tags/:id
  """
  def update_tag(conn, %{"organization_id" => organization_id, "id" => id} = params) do
    attrs = Map.take(params, ["name", "color", "position", "tag_group_id"])

    with {:tag, %{} = tag} <- {:tag, Tags.get_tag(organization_id, id)},
         :ok <- check_tag_group(organization_id, attrs) do
      case Tags.update_tag(tag, attrs) do
        {:ok, updated} ->
          conn
          |> put_status(:ok)
          |> json(%{data: updated})

        {:error, changeset} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{errors: format_errors(changeset)})
      end
    else
      {:tag, nil} -> not_found(conn, "Tag not found")
      {:error, :tag_group_not_found} -> tag_group_not_found(conn)
    end
  end

  @doc """
  Deletes a tag.

  DELETE /api/dashboard/organizations/:organization_id/tags/:id
  """
  def delete_tag(conn, %{"organization_id" => organization_id, "id" => id}) do
    case Tags.get_tag(organization_id, id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Tag not found"})

      tag ->
        case Tags.delete_tag(tag) do
          {:ok, _} ->
            conn
            |> put_status(:ok)
            |> json(%{success: true})

          {:error, changeset} ->
            conn
            |> put_status(:unprocessable_entity)
            |> json(%{errors: format_errors(changeset)})
        end
    end
  end

  @doc """
  Returns the default color palette for tags.

  GET /api/dashboard/organizations/:organization_id/tags/colors
  """
  def color_palette(conn, _params) do
    conn
    |> put_status(:ok)
    |> json(%{data: Tags.color_palette()})
  end

  # ============================================================================
  # Resource Tags
  # ============================================================================

  @doc """
  Gets tags for a specific resource.

  GET /api/dashboard/organizations/:organization_id/:resource_type/:resource_id/tags
  """
  def get_resource_tags(conn, %{
        "organization_id" => organization_id,
        "resource_type" => resource_type,
        "resource_id" => resource_id
      }) do
    with {:ok, type, resource_id} <-
           organization_resource(organization_id, resource_type, resource_id) do
      tags = Tags.get_resource_tags(type, resource_id)

      conn
      |> put_status(:ok)
      |> json(%{data: tags})
    else
      error -> scope_error(conn, error)
    end
  end

  @doc """
  Adds a tag to a resource.

  POST /api/dashboard/organizations/:organization_id/:resource_type/:resource_id/tags
  """
  def tag_resource(conn, %{
        "organization_id" => organization_id,
        "resource_type" => resource_type,
        "resource_id" => resource_id,
        "tag_id" => tag_id
      }) do
    with {:ok, type, resource_id} <-
           organization_resource(organization_id, resource_type, resource_id),
         {:ok, tag} <- organization_tag(organization_id, tag_id) do
      case Tags.tag_resource(tag.id, type, resource_id) do
        {:ok, resource_tag} ->
          conn
          |> put_status(:created)
          |> json(%{data: resource_tag})

        {:error, changeset} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{errors: format_errors(changeset)})
      end
    else
      error -> scope_error(conn, error)
    end
  end

  @doc """
  Removes a tag from a resource.

  DELETE /api/dashboard/organizations/:organization_id/:resource_type/:resource_id/tags/:tag_id
  """
  def untag_resource(conn, %{
        "organization_id" => organization_id,
        "resource_type" => resource_type,
        "resource_id" => resource_id,
        "tag_id" => tag_id
      }) do
    with {:ok, type, resource_id} <-
           organization_resource(organization_id, resource_type, resource_id),
         {:ok, tag} <- organization_tag(organization_id, tag_id),
         {:ok, _} <- Tags.untag_resource(tag.id, type, resource_id) do
      conn
      |> put_status(:ok)
      |> json(%{success: true})
    else
      {:error, :tag_not_found} -> not_found(conn, "Tag not found on resource")
      {:error, :not_found} -> not_found(conn, "Tag not found on resource")
      error -> scope_error(conn, error)
    end
  end

  @doc """
  Sets all tags for a resource (replaces existing tags).

  PUT /api/dashboard/organizations/:organization_id/:resource_type/:resource_id/tags

  Body: { "tag_ids": [1, 2, 3] }

  Every tag must belong to the organization; otherwise nothing is changed.
  """
  def set_resource_tags(conn, %{
        "organization_id" => organization_id,
        "resource_type" => resource_type,
        "resource_id" => resource_id,
        "tag_ids" => tag_ids
      })
      when is_list(tag_ids) do
    with {:ok, type, resource_id} <-
           organization_resource(organization_id, resource_type, resource_id),
         {:ok, tag_ids_int} <- organization_tag_ids(organization_id, tag_ids) do
      case Tags.set_resource_tags(type, resource_id, tag_ids_int) do
        {:ok, resource_tags} ->
          conn
          |> put_status(:ok)
          |> json(%{data: resource_tags})

        {:error, reason} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{error: reason})
      end
    else
      error -> scope_error(conn, error)
    end
  end

  # ============================================================================
  # Bulk Operations
  # ============================================================================

  @doc """
  Adds a tag to multiple resources at once.

  POST /api/dashboard/organizations/:organization_id/tags/:tag_id/bulk

  Body: { "resource_type": "media", "resource_ids": [1, 2, 3] }

  Every resource must belong to the organization; otherwise nothing is changed.
  """
  def bulk_tag(conn, %{
        "organization_id" => organization_id,
        "tag_id" => tag_id,
        "resource_type" => resource_type,
        "resource_ids" => resource_ids
      })
      when is_list(resource_ids) do
    with {:ok, tag} <- organization_tag(organization_id, tag_id),
         {:ok, type, ids} <- organization_resources(organization_id, resource_type, resource_ids) do
      {:ok, count} = Tags.bulk_tag_resources(tag.id, type, ids)

      conn
      |> put_status(:ok)
      |> json(%{success: true, count: count})
    else
      error -> scope_error(conn, error)
    end
  end

  @doc """
  Removes a tag from multiple resources at once.

  DELETE /api/dashboard/organizations/:organization_id/tags/:tag_id/bulk

  Body: { "resource_type": "media", "resource_ids": [1, 2, 3] }

  Every resource must belong to the organization; otherwise nothing is changed.
  """
  def bulk_untag(conn, %{
        "organization_id" => organization_id,
        "tag_id" => tag_id,
        "resource_type" => resource_type,
        "resource_ids" => resource_ids
      })
      when is_list(resource_ids) do
    with {:ok, tag} <- organization_tag(organization_id, tag_id),
         {:ok, type, ids} <- organization_resources(organization_id, resource_type, resource_ids) do
      {:ok, count} = Tags.bulk_untag_resources(tag.id, type, ids)

      conn
      |> put_status(:ok)
      |> json(%{success: true, count: count})
    else
      error -> scope_error(conn, error)
    end
  end

  # ============================================================================
  # Statistics
  # ============================================================================

  @doc """
  Returns tag usage statistics for an organization.

  GET /api/dashboard/organizations/:organization_id/tags/stats
  """
  def stats(conn, %{"organization_id" => organization_id}) do
    stats = Tags.get_tag_usage_stats(organization_id)

    conn
    |> put_status(:ok)
    |> json(%{data: stats})
  end

  # ============================================================================
  # Helpers
  # ============================================================================

  # Normalizes plural route path segments to singular resource type atoms.
  # e.g. "medias" -> :media, "devices" -> :device, "media" -> :media
  # Returns nil for unsupported resource types.
  defp normalize_resource_type(resource_type) when is_binary(resource_type) do
    singular = String.trim_trailing(resource_type, "s")
    Enum.find(Castmill.Tags.ResourceTag.resource_types(), &(Atom.to_string(&1) == singular))
  end

  defp normalize_resource_type(_), do: nil

  # The resource (by route type and id) must belong to the organization.
  # Returns the resource id in the canonical form resource tags store.
  defp organization_resource(organization_id, resource_type, resource_id) do
    case organization_resources(organization_id, resource_type, [resource_id]) do
      {:ok, type, [id]} -> {:ok, type, id}
      _ -> {:error, :resource_not_found}
    end
  end

  # Every resource in the list must belong to the organization. Returns the
  # resource ids in the canonical form resource tags store.
  defp organization_resources(organization_id, resource_type, resource_ids) do
    type = normalize_resource_type(resource_type)

    cond do
      is_nil(type) ->
        {:error, :resource_not_found}

      resource_ids == [] ->
        {:ok, type, []}

      true ->
        case Tags.organization_resource_ids(organization_id, type, resource_ids) do
          {:ok, ids} -> {:ok, type, ids}
          :error -> {:error, :resources_not_found}
        end
    end
  end

  defp organization_tag(organization_id, tag_id) do
    case Tags.get_tag(organization_id, tag_id) do
      nil -> {:error, :tag_not_found}
      tag -> {:ok, tag}
    end
  end

  defp organization_tag_ids(organization_id, tag_ids) do
    case Tags.organization_tag_ids(organization_id, tag_ids) do
      {:ok, ids} -> {:ok, ids}
      :error -> {:error, :tags_not_found}
    end
  end

  # A tag group given when creating or updating a tag must belong to the
  # organization. Empty values (no group) and ids the changeset rejects as
  # invalid are left to the changeset.
  defp check_tag_group(organization_id, attrs) do
    case Map.get(attrs, "tag_group_id") do
      nil ->
        :ok

      "" ->
        :ok

      tag_group_id ->
        cond do
          not valid_integer_id?(tag_group_id) -> :ok
          Tags.get_tag_group(organization_id, tag_group_id) -> :ok
          true -> {:error, :tag_group_not_found}
        end
    end
  end

  defp valid_integer_id?(id) when is_integer(id), do: true

  defp valid_integer_id?(id) when is_binary(id) do
    match?({_, ""}, Integer.parse(id))
  end

  defp valid_integer_id?(_), do: false

  defp scope_error(conn, {:error, :resource_not_found}), do: not_found(conn, "Resource not found")
  defp scope_error(conn, {:error, :tag_not_found}), do: not_found(conn, "Tag not found")

  defp scope_error(conn, {:error, :resources_not_found}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{error: "Some resources were not found in this organization"})
  end

  defp scope_error(conn, {:error, :tags_not_found}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{error: "Some tags were not found in this organization"})
  end

  defp tag_group_not_found(conn) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{errors: %{tag_group_id: ["does not exist"]}})
  end

  defp not_found(conn, message) do
    conn
    |> put_status(:not_found)
    |> json(%{error: message})
  end

  defp quota_exceeded(conn, message) do
    conn
    |> put_status(:forbidden)
    |> json(%{error: "quota_exceeded", message: message})
  end

  defp format_errors(%Ecto.Changeset{} = changeset) do
    Ecto.Changeset.traverse_errors(changeset, fn {msg, opts} ->
      Enum.reduce(opts, msg, fn {key, value}, acc ->
        String.replace(acc, "%{#{key}}", to_string(value))
      end)
    end)
  end
end
