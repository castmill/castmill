defmodule CastmillWeb.NetworkDashboardController do
  @moduledoc """
  Controller for network admin operations in the dashboard.

  Provides endpoints for:
  - Checking if the current user is a network admin
  - Viewing and updating network settings
  - Getting network statistics
  - Listing network organizations and users

  All endpoints require the user to be authenticated and be a network admin,
  except those network managers may use too (see `get_staff_network_id/1`):
  listing the organization roles, listing, creating and joining
  organizations (always with time-limited
  support access, `Castmill.SupportAccess`) and, for organizations where
  they hold an active support grant or that they created, inviting users
  and managing those invitations.
  """
  use CastmillWeb, :controller

  alias Castmill.Networks
  alias Castmill.SupportAccess
  alias Castmill.Organizations.Organization
  alias Castmill.Accounts.User
  alias Castmill.Repo
  alias Castmill.Widgets.{NetworkAccess, Packages}
  alias Castmill.Widgets.Integrations.OrganizationSettings

  action_fallback(CastmillWeb.FallbackController)

  @doc """
  Check if the current user is a network admin.
  Returns admin status and network_id if they are an admin.
  """
  def check_admin_status(conn, _params) do
    user = conn.assigns[:current_user]
    network_id = conn.assigns[:network_id]

    {:ok, status} = get_user_network_admin_status(user, network_id)

    conn
    |> put_status(:ok)
    |> json(status)
  end

  @doc """
  Get the current network's settings.
  Only accessible to network admins.
  """
  def show_settings(conn, _params) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         network when not is_nil(network) <- Networks.get_network(network_id) do
      conn
      |> put_status(:ok)
      |> json(network_to_json(network))
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Network not found"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to access this resource"})
    end
  end

  @doc """
  Update the current network's settings.
  Only accessible to network admins.
  """
  def update_settings(conn, %{"network" => network_params}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         network when not is_nil(network) <- Networks.get_network(network_id),
         {:ok, updated_network} <-
           Networks.update_network(network, sanitize_params(network_params)) do
      conn
      |> put_status(:ok)
      |> json(network_to_json(updated_network))
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Network not found"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to update network settings"})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  @doc """
  Get network statistics (counts of organizations, users, devices, teams).
  Only accessible to network admins.
  """
  def show_stats(conn, _params) do
    with {:ok, network_id} <- get_admin_network_id(conn) do
      stats = get_network_stats(network_id)

      conn
      |> put_status(:ok)
      |> json(stats)
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to access this resource"})
    end
  end

  @doc """
  List the widgets the network admin curates (system and network widgets) with their
  access summary. Supports `page`, `page_size`, `search`, `kind` and `access`.
  """
  def list_widgets(conn, params) do
    with {:ok, network_id} <- get_admin_network_id(conn) do
      result = NetworkAccess.list_widgets(network_id, widget_list_params(params))
      packages = Packages.latest_versions(Enum.map(result.entries, & &1.widget.id))

      conn
      |> put_status(:ok)
      |> json(%{
        data: Enum.map(result.entries, &widget_access_to_json(&1, packages)),
        summary: result.summary,
        organizations_count: result.organizations_count,
        pagination: pagination_json(result)
      })
    else
      {:error, :not_admin} -> not_admin(conn)
    end
  end

  @doc """
  List the organizations eligible to use a curated widget and whether each can use it.
  Supports `page`, `page_size`, `search` and `status` (`enabled` or `disabled`).
  """
  def list_widget_organizations(conn, %{"widget_id" => widget_id} = params) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, result} <-
           NetworkAccess.list_organizations(network_id, widget_id, widget_list_params(params)) do
      conn
      |> put_status(:ok)
      |> json(%{
        data: result.entries,
        counts: result.counts,
        pagination: pagination_json(result)
      })
    else
      error -> widget_access_error(conn, error)
    end
  end

  @doc """
  Set a curated widget's access mode: `all`, `except`, `selected` or `hidden`.
  """
  def update_widget_access(conn, %{"widget_id" => widget_id} = params) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, widget} <- NetworkAccess.set_access(network_id, widget_id, params["access"]) do
      conn |> put_status(:ok) |> json(widget_access_to_json(widget))
    else
      error -> widget_access_error(conn, error)
    end
  end

  @doc """
  Enable or disable organizations for a curated widget, either by id
  (`enable`/`disable` lists) or every organization matching `search` (`all_matching`
  with `enabled`).
  """
  def update_widget_organizations(conn, %{"widget_id" => widget_id} = params) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, changes} <- organization_changes(params),
         {:ok, widget} <- NetworkAccess.update_organizations(network_id, widget_id, changes) do
      conn |> put_status(:ok) |> json(widget_access_to_json(widget))
    else
      error -> widget_access_error(conn, error)
    end
  end

  @doc """
  Uploads a widget package (`widget`: a `widget.json` or ZIP file) as a widget of
  the network, hidden until the admin chooses who can use it, or as a new version
  of the network's widget with the same slug. See `Castmill.Widgets.Packages`.
  """
  def upload_widget(conn, %{"widget" => %Plug.Upload{} = upload}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, result} <-
           Packages.install(network_id, upload, uploaded_by: conn.assigns[:current_user].id) do
      # Players and automation payloads using the widget refetch the new version.
      unless result.created do
        result.widget.id
        |> Packages.using_playlists()
        |> Enum.each(&CastmillWeb.PlaylistController.notify_devices_of_playlist_update/1)
      end

      conn
      |> put_status(if(result.created, do: :created, else: :ok))
      |> json(%{
        data: widget_access_to_json(NetworkAccess.get_widget(network_id, result.widget.id)),
        created: result.created,
        version: result.version,
        template_warnings: result.warnings
      })
    else
      error -> package_error(conn, error)
    end
  end

  def upload_widget(conn, _params) do
    case get_admin_network_id(conn) do
      {:ok, _network_id} ->
        package_error(conn, {:error, "Upload a .json or .zip widget package"})

      error ->
        package_error(conn, error)
    end
  end

  @doc "Deletes an uploaded widget of the network that no playlist uses."
  def delete_widget(conn, %{"widget_id" => widget_id}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, _widget} <- Packages.delete_network_widget(network_id, widget_id) do
      send_resp(conn, :no_content, "")
    else
      {:error, :managed_widget} = error -> package_error(conn, error)
      error -> widget_access_error(conn, error)
    end
  end

  @doc "Lists the kept package versions of one of the network's widgets."
  def list_widget_packages(conn, %{"widget_id" => widget_id}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         %{widget: widget} <-
           NetworkAccess.get_widget(network_id, widget_id) || {:error, :not_found} do
      json(conn, %{data: Packages.list_versions(widget.id)})
    else
      error -> widget_access_error(conn, error)
    end
  end

  @doc "Downloads a kept package version of one of the network's widgets."
  def download_widget_package(conn, %{"widget_id" => widget_id, "version" => version}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         %{widget: widget} <-
           NetworkAccess.get_widget(network_id, widget_id) || {:error, :not_found},
         {version, ""} <- Integer.parse(version),
         %{} = package <- Packages.get_version(widget.id, version) || {:error, :not_found} do
      conn
      |> put_resp_content_type(package.content_type, nil)
      |> put_resp_header(
        "content-disposition",
        ~s(attachment; filename="#{download_name(widget.slug, package)}")
      )
      # The dashboard may be on another origin; let it read the file name.
      |> put_resp_header("access-control-expose-headers", "content-disposition")
      |> send_resp(:ok, package.content)
    else
      :error -> widget_access_error(conn, {:error, :not_found})
      {version, _rest} when is_integer(version) -> widget_access_error(conn, {:error, :not_found})
      error -> widget_access_error(conn, error)
    end
  end

  defp download_name(slug, package) do
    extension = package.filename |> Path.extname() |> String.downcase()
    extension = if extension in [".zip", ".json"], do: extension, else: ""
    "#{slug}-v#{package.version}#{extension}"
  end

  defp package_error(conn, {:error, :not_admin}), do: not_admin(conn)

  defp package_error(conn, {:error, %Ecto.Changeset{} = changeset}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "invalid_widget", errors: format_changeset_errors(changeset)})
  end

  defp package_error(conn, {:error, {:incompatible, items}}) do
    names =
      items
      |> Enum.map(& &1.organization_id)
      |> Enum.uniq()
      |> NetworkAccess.organization_names()
      |> Map.new(&{&1.id, &1.name})

    conn
    |> put_status(:conflict)
    |> json(%{
      code: "incompatible",
      error: "This version would make saved playlist items invalid",
      total: length(items),
      items:
        items
        |> Enum.take(20)
        |> Enum.map(&Map.put(&1, :organization_name, Map.get(names, &1.organization_id)))
    })
  end

  defp package_error(conn, {:error, {:unknown_fetcher, fetcher}}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{
      code: "unknown_fetcher",
      fetcher: fetcher,
      error: "The integration's fetcher #{inspect(fetcher)} is not installed"
    })
  end

  defp package_error(conn, {:error, reason}) when is_atom(reason) do
    message =
      case reason do
        :slug_taken -> "Another widget already uses this slug"
        :invalid_slug -> "The widget slug has an invalid format"
        :managed_widget -> "This widget is installed by the platform and cannot be replaced here"
        :invalid_integration -> "The widget's integration must be an object"
        _ -> "The widget package is invalid"
      end

    conn |> put_status(:unprocessable_entity) |> json(%{code: to_string(reason), error: message})
  end

  defp package_error(conn, {:error, message}) when is_binary(message) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "invalid_package", error: message})
  end

  defp package_error(conn, _error) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "invalid_package", error: "The widget package is invalid"})
  end

  defp organization_changes(%{"all_matching" => true, "enabled" => enabled} = params)
       when is_boolean(enabled) do
    {:ok, %{search: params["search"], enabled: enabled}}
  end

  defp organization_changes(params) do
    enable = Map.get(params, "enable", [])
    disable = Map.get(params, "disable", [])

    if is_list(enable) and is_list(disable) do
      {:ok, %{enable: enable, disable: disable}}
    else
      {:error, :invalid_organization_id}
    end
  end

  defp widget_list_params(params) do
    %{
      page: params["page"],
      page_size: params["page_size"],
      search: params["search"],
      kind: params["kind"],
      access: params["access"],
      status: params["status"]
    }
  end

  defp pagination_json(result) do
    %{
      page: result.page,
      page_size: result.page_size,
      total_count: result.total,
      total_pages: ceil(result.total / result.page_size)
    }
  end

  defp widget_access_to_json(summary) do
    widget_access_to_json(summary, Packages.latest_versions([summary.widget.id]))
  end

  # `owned`: an uploaded or installed widget of the network (not a system widget);
  # `managed`: installed by the platform, so it cannot be replaced or deleted here;
  # `package`: the latest uploaded version.
  defp widget_access_to_json(summary, packages) do
    widget = summary.widget

    %{
      owned: summary.kind == "network",
      managed: Packages.managed?(widget),
      package: Map.get(packages, widget.id),
      id: widget.id,
      name: widget.name,
      description: widget.description,
      slug: widget.slug,
      icon: widget.icon,
      small_icon: widget.small_icon,
      translations: widget.translations,
      kind: summary.kind,
      access: summary.access,
      listed_count: summary.listed_count,
      enabled_count: summary.enabled_count,
      eligible_count: summary.eligible_count,
      organizations_count: summary.organizations_count,
      in_use_count: summary.in_use_count,
      core: summary.core,
      platform_restricted: summary.platform_restricted
    }
  end

  defp widget_access_error(conn, {:error, :not_admin}), do: not_admin(conn)

  defp widget_access_error(conn, {:error, :not_found}) do
    conn |> put_status(:not_found) |> json(%{error: "Widget not found"})
  end

  defp widget_access_error(conn, {:error, {:in_use, organization_ids}}) do
    conn
    |> put_status(:conflict)
    |> json(%{
      error: "Organizations still use this widget in their playlists",
      code: "in_use",
      organizations: NetworkAccess.organization_names(organization_ids)
    })
  end

  defp widget_access_error(conn, {:error, :core_widget}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{error: "Core widgets are always available", code: "core_widget"})
  end

  defp widget_access_error(conn, {:error, {:invalid_widget, changeset}}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{errors: format_changeset_errors(changeset)})
  end

  defp widget_access_error(conn, {:error, reason}) do
    message =
      case reason do
        :invalid_access -> "access must be one of: all, except, selected, hidden"
        :organization_not_in_network -> "All organizations must belong to your network"
        :conflicting_changes -> "An organization cannot be enabled and disabled at once"
        _ -> "One or more organization IDs are invalid"
      end

    conn |> put_status(:unprocessable_entity) |> json(%{error: message})
  end

  defp not_admin(conn) do
    conn
    |> put_status(:forbidden)
    |> json(%{error: "You must be a network admin to access this resource"})
  end

  @doc """
  Create a new organization in the network.
  Only accessible to network admins.
  """
  def create_organization(conn, %{"organization" => org_params} = params) do
    user = conn.assigns.current_user

    with {:ok, network_id, role} <- get_staff_network_id(conn),
         join = creation_join(role, params),
         {:ok, attrs} <- organization_attrs(role, network_id, org_params),
         {:ok, organization, grant} <-
           create_organization_for_network(attrs, user, join) do
      conn
      |> put_status(:created)
      |> json(Map.put(organization_to_json(organization), :support_access, grant_json(grant)))
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be network staff to create organizations"})

      {:error, :not_staff} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be network staff to create organizations"})

      {:error, :parent_not_found} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: %{organization_id: ["is not an organization of your network"]}})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  @doc """
  List all organizations in the network.
  Supports pagination and search.
  Only accessible to network admins.

  Query parameters:
  - page: Page number (default: 1)
  - page_size: Items per page (default: 10, max: 100)
  - search: Search term for organization name
  """
  def list_organizations(conn, params) do
    with {:ok, network_id, _role} <- get_staff_network_id(conn) do
      user_id = conn.assigns.current_user.id
      grants = SupportAccess.active_grants_by_organization(user_id, network_id)
      onboardable = SupportAccess.onboardable_organization_ids(user_id, network_id)

      page = parse_int(params["page"], 1)
      page_size = min(parse_int(params["page_size"], 10), 100)
      search = params["search"]

      {organizations, total_count} =
        Networks.list_organizations_paginated(
          network_id,
          page: page,
          page_size: page_size,
          search: search
        )

      conn
      |> put_status(:ok)
      |> json(%{
        data:
          Enum.map(organizations, fn organization ->
            grant = grants[organization.id]

            organization
            |> organization_to_json()
            |> Map.merge(%{
              support_access: grant_json(grant),
              can_onboard: SupportAccess.onboardable?(onboardable, organization.id)
            })
          end),
        pagination: %{
          page: page,
          page_size: page_size,
          total_count: total_count,
          total_pages: ceil(total_count / page_size)
        }
      })
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to access this resource"})
    end
  end

  @doc """
  Delete an organization from the network.
  Only accessible to network admins.
  """
  def delete_organization(conn, %{"id" => org_id}) do
    alias Castmill.Organizations

    with {:ok, network_id} <- get_admin_network_id(conn),
         organization when not is_nil(organization) <- Organizations.get_organization(org_id),
         true <- organization.network_id == network_id,
         {:ok, _} <- Organizations.delete_organization(organization) do
      conn
      |> put_status(:ok)
      |> json(%{success: true, message: "Organization deleted successfully"})
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Organization not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Organization does not belong to your network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to delete organizations"})

      {:error, reason} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "Failed to delete organization", reason: inspect(reason)})
    end
  end

  @doc """
  List users in the network with pagination and optional search.

  Only accessible to network admins.

  ## Query parameters

    * `page` - Optional page number (defaults to 1).
    * `page_size` - Optional page size (defaults to 50, maximum 100).
    * `search` - Optional search term to filter users.

  ## Response

  Returns a JSON object with:

    * `data` - List of users serialized via `user_to_json/1`.
    * `pagination` - Pagination metadata with `page`, `page_size`,
      `total_count`, and `total_pages`.
  """
  def list_users(conn, params) do
    with {:ok, network_id} <- get_admin_network_id(conn) do
      page = parse_int(params["page"], 1)
      page_size = min(parse_int(params["page_size"], 50), 100)
      search = params["search"]

      {users, total_count} =
        Networks.list_users(network_id,
          page: page,
          page_size: page_size,
          search: search
        )

      staff_roles =
        network_id |> Networks.list_network_staff() |> Map.new(fn {u, role} -> {u.id, role} end)

      conn
      |> put_status(:ok)
      |> json(%{
        data: Enum.map(users, &user_to_json(&1, Map.get(staff_roles, &1.id, :member))),
        pagination: %{
          page: page,
          page_size: page_size,
          total_count: total_count,
          total_pages: ceil(total_count / page_size)
        }
      })
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to access this resource"})
    end
  end

  @doc """
  List all pending organization invitations across the network.
  Only accessible to network admins.
  """
  def list_invitations(conn, _params) do
    alias Castmill.Organizations

    with {:ok, network_id, _role} <- get_staff_network_id(conn) do
      onboardable =
        SupportAccess.onboardable_organization_ids(conn.assigns.current_user.id, network_id)

      invitations =
        network_id
        |> Organizations.list_invitations_for_network()
        |> Enum.filter(&SupportAccess.onboardable?(onboardable, &1.organization_id))

      conn
      |> put_status(:ok)
      |> json(Enum.map(invitations, &invitation_to_json/1))
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to access this resource"})
    end
  end

  @doc """
  Delete an organization invitation (from the network admin view).
  Only accessible to network admins.
  """
  def delete_invitation(conn, %{"id" => id}) do
    alias Castmill.Organizations

    user_id = conn.assigns[:current_user] && conn.assigns.current_user.id

    with {:ok, network_id, _role} <- get_staff_network_id(conn),
         {:ok, _invitation} <-
           Organizations.delete_invitation_for_network(id, network_id, fn organization_id ->
             SupportAccess.onboardable?(
               SupportAccess.onboardable_organization_ids(user_id, network_id),
               organization_id
             )
           end) do
      conn
      |> put_status(:ok)
      |> json(%{success: true, message: "Invitation deleted successfully"})
    else
      {:error, :not_found} ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Invitation not found"})

      {:error, reason} when reason in [:not_admin, :forbidden] ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to delete invitations"})
    end
  end

  @doc """
  GET /dashboard/network/roles

  The organization roles network staff can invite with, Castmill's and the
  addons', without needing a membership in any organization:
  `{"core_roles": ["admin", ...], "addon_roles": [{"id", "name", "name_key"}]}`.
  """
  def list_roles(conn, _params) do
    with {:ok, _network_id, _role} <- get_staff_network_id(conn) do
      %{core: core, addon_roles: addon_roles} = Castmill.Organizations.Role.catalog()

      conn
      |> put_status(:ok)
      |> json(%{core_roles: core, addon_roles: addon_roles})
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be network staff to access this resource"})
    end
  end

  @doc """
  Invite a user to an organization in the network.
  Only accessible to network admins.
  """
  def invite_user_to_organization(conn, %{
        "organization_id" => org_id,
        "email" => email,
        "role" => role
      }) do
    alias Castmill.Organizations

    with {:ok, network_id, staff_role} <- get_staff_network_id(conn),
         organization when not is_nil(organization) <- Organizations.get_organization(org_id),
         true <- organization.network_id == network_id,
         true <-
           SupportAccess.can_onboard?(conn.assigns.current_user.id, organization) ||
             {:error, :not_admin},
         :ok <- check_manager_invitee(staff_role, email, network_id),
         {:ok, token} <-
           Organizations.invite_user(
             org_id,
             email,
             role,
             nil,
             SupportAccess.onboard_invite_opts(
               conn.assigns.current_user.id,
               organization,
               staff_role
             )
           ) do
      # Only the invitee gets a manager's invitation link (by email): a
      # manager holding it could accept it with their own account.
      body = %{success: true, message: "Invitation sent successfully"}
      body = if staff_role == :admin, do: Map.put(body, :token, token), else: body

      conn
      |> put_status(:created)
      |> json(body)
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Organization not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Organization does not belong to your network"})

      {:error, reason} when reason in [:not_admin, :unauthorized] ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to invite users"})

      {:error, :staff_invitee} ->
        conn
        |> put_status(:forbidden)
        |> json(%{
          error: "Network managers cannot invite network staff; staff join with support access",
          code: "staff_invitee"
        })

      {:error, :already_member} ->
        conn
        |> put_status(:conflict)
        |> json(%{error: "User is already a member of this organization"})

      {:error, :already_invited} ->
        conn
        |> put_status(:conflict)
        |> json(%{error: "User has already been invited to this organization"})

      {:error, :quota_exceeded} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "The organization has no room for more members"})

      {:error, :busy} ->
        conn
        |> put_status(:conflict)
        |> json(%{error: "An invitation to this email is being sent. Try again in a moment."})

      {:error, reason} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "Failed to send invitation", reason: inspect(reason)})
    end
  end

  # Network managers get time-limited access only, so they may not invite
  # network staff (themselves included): an accepted invitation would make
  # the invitee a permanent member, maybe an admin. Their invitation links
  # go only to the invitee (see invite_user_to_organization/2).
  defp check_manager_invitee(:manager, email, network_id) do
    if Networks.staff_email?(email, network_id), do: {:error, :staff_invitee}, else: :ok
  end

  defp check_manager_invitee(_role, _email, _network_id), do: :ok

  @doc """
  Makes a user of the network a network admin.
  Only accessible to network admins. Blocked users must be unblocked first.
  """
  def promote_user(conn, %{"user_id" => user_id}) do
    current_user = conn.assigns[:current_user]

    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, target} <- fetch_network_user(network_id, user_id),
         :ok <- if(target.blocked_at, do: {:error, :blocked}, else: :ok),
         {:ok, _} <- Networks.promote_to_network_admin(target.id, network_id, current_user.id) do
      json(conn, %{success: true, user: user_to_json(target, :admin)})
    else
      error -> network_role_error(conn, error)
    end
  end

  @doc """
  Makes a network admin a regular member of the network again.
  Only accessible to network admins, who cannot remove their own admin role,
  so a network always keeps at least one admin.
  """
  def demote_user(conn, %{"user_id" => user_id}) do
    current_user = conn.assigns[:current_user]

    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, target} <- fetch_network_user(network_id, user_id),
         :ok <- if(target.id == current_user.id, do: {:error, :self}, else: :ok),
         {:ok, _} <- demote_network_admin(target, network_id, current_user.id) do
      json(conn, %{success: true, user: user_to_json(target, :member)})
    else
      error -> network_role_error(conn, error)
    end
  end

  @doc """
  Sets a network member's role: `admin`, `manager` or `member`.
  Only accessible to network admins. Admins cannot change their own role,
  a network keeps at least one admin, and blocked users cannot become
  staff. Users who stop being staff lose their support access.
  """
  def set_user_role(conn, %{"user_id" => user_id, "role" => role}) do
    current_user = conn.assigns[:current_user]

    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, role} <- parse_network_role(role),
         {:ok, target} <- fetch_network_user(network_id, user_id),
         :ok <- if(target.id == current_user.id, do: {:error, :self}, else: :ok),
         :ok <- if(target.blocked_at && role != :member, do: {:error, :blocked}, else: :ok),
         {:ok, _} <- Networks.set_network_role(target.id, network_id, role, current_user.id) do
      json(conn, %{success: true, user: user_to_json(target, role)})
    else
      error -> network_role_error(conn, error)
    end
  end

  def set_user_role(conn, _params), do: network_role_error(conn, {:error, :invalid_role})

  defp parse_network_role(role) when role in ["admin", "manager", "member"],
    do: {:ok, String.to_existing_atom(role)}

  defp parse_network_role(_role), do: {:error, :invalid_role}

  defp demote_network_admin(user, network_id, actor_id) do
    case Networks.demote_from_network_admin(user.id, network_id, actor_id) do
      {:error, :not_admin} -> {:error, :not_network_admin}
      result -> result
    end
  end

  # Blocking and deleting act on the whole account, shared by all of the
  # user's networks, so they are refused for users in other networks too.
  defp other_network_user(user_id, network_id) do
    if Networks.belongs_to_other_network?(user_id, network_id),
      do: {:error, :other_network},
      else: false
  end

  defp fetch_network_user(network_id, user_id) do
    with {:ok, user_id} <- Ecto.UUID.cast(user_id),
         %Castmill.Accounts.User{} = user <- Castmill.Accounts.get_user(user_id),
         true <- Networks.is_network_member?(user.id, network_id) do
      {:ok, user}
    else
      _ -> {:error, :not_found}
    end
  end

  defp network_role_error(conn, {:error, reason}) do
    {status, message} =
      case reason do
        :not_admin -> {:forbidden, "You must be a network admin to manage network admins"}
        :actor_not_admin -> {:forbidden, "You must be a network admin to manage network admins"}
        :not_found -> {:not_found, "User not found"}
        :self -> {:forbidden, "You cannot remove your own network admin role"}
        :invalid_role -> {:unprocessable_entity, "Role must be admin, manager or member"}
        :blocked -> {:conflict, "Unblock this user before making them a network admin"}
        :not_network_admin -> {:conflict, "This user is not a network admin"}
        :last_admin -> {:conflict, "A network must keep at least one network admin"}
        _ -> {:unprocessable_entity, "Could not change the network admin role"}
      end

    conn
    |> put_status(status)
    |> json(%{error: message})
  end

  @doc """
  Block a user in the network.
  Only accessible to network admins.
  Network admins cannot be blocked.
  """
  def block_user(conn, %{"user_id" => user_id} = params) do
    user = conn.assigns[:current_user]
    alias Castmill.Accounts

    reason = params["reason"]

    with {:ok, network_id} <- get_admin_network_id(conn),
         target_user when not is_nil(target_user) <- Accounts.get_user(user_id),
         true <- Networks.is_network_member?(target_user.id, network_id),
         false <- other_network_user(target_user.id, network_id),
         false <- target_user.id == user.id,
         false <- Networks.is_network_admin?(target_user.id, network_id),
         {:ok, updated_user} <- block_user_in_db(target_user, reason) do
      conn
      |> put_status(:ok)
      |> json(%{
        success: true,
        message: "User blocked successfully",
        user: user_to_json_with_blocked(updated_user)
      })
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "User not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot block yourself or user from another network"})

      true ->
        # This catches both "target_user.id == user.id" and "is_network_admin?" returning true
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot block network administrators"})

      {:error, :other_network} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot block a user who also belongs to another network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to block users"})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  @doc """
  Unblock a user in the network.
  Only accessible to network admins.
  """
  def unblock_user(conn, %{"user_id" => user_id}) do
    alias Castmill.Accounts

    with {:ok, network_id} <- get_admin_network_id(conn),
         target_user when not is_nil(target_user) <- Accounts.get_user(user_id),
         true <- Networks.is_network_member?(target_user.id, network_id),
         false <- other_network_user(target_user.id, network_id),
         {:ok, updated_user} <- unblock_user_in_db(target_user) do
      conn
      |> put_status(:ok)
      |> json(%{
        success: true,
        message: "User unblocked successfully",
        user: user_to_json_with_blocked(updated_user)
      })
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "User not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "User does not belong to your network"})

      {:error, :other_network} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot unblock a user who also belongs to another network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to unblock users"})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  @doc """
  Delete a user from the network.
  Only accessible to network admins.
  Network admins cannot be deleted.
  """
  def delete_user(conn, %{"user_id" => user_id}) do
    user = conn.assigns[:current_user]
    alias Castmill.Accounts

    with {:ok, network_id} <- get_admin_network_id(conn),
         target_user when not is_nil(target_user) <- Accounts.get_user(user_id),
         true <- Networks.is_network_member?(target_user.id, network_id),
         false <- other_network_user(target_user.id, network_id),
         false <- target_user.id == user.id,
         false <- Networks.is_network_admin?(target_user.id, network_id),
         {:ok, _} <- Accounts.delete_user(target_user.id) do
      conn
      |> put_status(:ok)
      |> json(%{success: true, message: "User deleted successfully"})
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "User not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot delete yourself or user from another network"})

      true ->
        # This catches both self-deletion attempts and network admin deletion attempts
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot delete network administrators"})

      {:error, :other_network} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Cannot delete a user who also belongs to another network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to delete users"})

      {:error, reason} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "Failed to delete user", reason: inspect(reason)})
    end
  end

  @doc """
  Block an organization in the network.
  Only accessible to network admins.
  """
  def block_organization(conn, %{"organization_id" => org_id} = params) do
    alias Castmill.Organizations

    reason = params["reason"]

    with {:ok, network_id} <- get_admin_network_id(conn),
         organization when not is_nil(organization) <- Organizations.get_organization(org_id),
         true <- organization.network_id == network_id,
         {:ok, updated_org} <- block_organization_in_db(organization, reason) do
      conn
      |> put_status(:ok)
      |> json(%{
        success: true,
        message: "Organization blocked successfully",
        organization: organization_to_json_with_blocked(updated_org)
      })
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Organization not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Organization does not belong to your network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to block organizations"})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  @doc """
  Unblock an organization in the network.
  Only accessible to network admins.
  """
  def unblock_organization(conn, %{"organization_id" => org_id}) do
    alias Castmill.Organizations

    with {:ok, network_id} <- get_admin_network_id(conn),
         organization when not is_nil(organization) <- Organizations.get_organization(org_id),
         true <- organization.network_id == network_id,
         {:ok, updated_org} <- unblock_organization_in_db(organization) do
      conn
      |> put_status(:ok)
      |> json(%{
        success: true,
        message: "Organization unblocked successfully",
        organization: organization_to_json_with_blocked(updated_org)
      })
    else
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Organization not found"})

      false ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "Organization does not belong to your network"})

      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be a network admin to unblock organizations"})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: format_changeset_errors(changeset)})
    end
  end

  # ============================================================================
  # Private Functions
  # ============================================================================

  defp get_user_network_admin_status(_user, nil) do
    {:ok, %{is_admin: false, network_id: nil}}
  end

  defp get_user_network_admin_status(user, _network_id) when is_nil(user) do
    {:ok, %{is_admin: false, network_id: nil}}
  end

  # The user's role in the current network (resolved from Origin). Managers
  # get `network_id` and `role` so the dashboard shows them the network
  # pages they may use.
  defp get_user_network_admin_status(user, network_id) do
    case Networks.network_role(user.id, network_id) do
      :admin ->
        {:ok, %{is_admin: true, network_id: network_id, access: "admin", role: "admin"}}

      :manager ->
        {:ok, %{is_admin: false, network_id: network_id, access: "manager", role: "manager"}}

      _ ->
        {:ok, %{is_admin: false, network_id: nil}}
    end
  end

  @doc """
  Lists the integration settings that apply to an organization of the network
  (declared by widgets available to it) with their current values.
  """
  def list_organization_integration_settings(conn, %{"organization_id" => org_id}) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, organization} <- network_organization(network_id, org_id) do
      json(conn, %{
        data: OrganizationSettings.list_for_organization(network_id, organization.id)
      })
    end
    |> integration_settings_error(conn)
  end

  @doc "Sets an organization's integration settings for one settings key."
  def update_organization_integration_settings(
        conn,
        %{"organization_id" => org_id, "key" => key} = params
      ) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, organization} <- network_organization(network_id, org_id),
         {:ok, settings} <-
           OrganizationSettings.put(
             network_id,
             organization.id,
             key,
             params["settings"],
             conn.assigns[:current_user].id
           ) do
      json(conn, %{data: %{key: key, settings: settings}})
    end
    |> integration_settings_error(conn)
  end

  @doc "Removes an organization's integration settings for one settings key."
  def delete_organization_integration_settings(
        conn,
        %{"organization_id" => org_id, "key" => key}
      ) do
    with {:ok, network_id} <- get_admin_network_id(conn),
         {:ok, organization} <- network_organization(network_id, org_id) do
      :ok = OrganizationSettings.delete(organization.id, key)
      send_resp(conn, :no_content, "")
    end
    |> integration_settings_error(conn)
  end

  defp network_organization(network_id, org_id) do
    with {:ok, uuid} <- Ecto.UUID.cast(org_id),
         %Organization{network_id: ^network_id} = organization <-
           Castmill.Organizations.get_organization(uuid) do
      {:ok, organization}
    else
      _ -> {:error, :organization_not_found}
    end
  end

  defp integration_settings_error(%Plug.Conn{} = conn, _conn), do: conn

  defp integration_settings_error({:error, :not_admin}, conn),
    do: conn |> put_status(:forbidden) |> json(%{error: "You must be a network admin"})

  defp integration_settings_error({:error, :organization_not_found}, conn),
    do: conn |> put_status(:not_found) |> json(%{error: "Organization not found"})

  defp integration_settings_error({:error, :unknown_key}, conn),
    do: conn |> put_status(:not_found) |> json(%{error: "Unknown integration settings"})

  defp integration_settings_error({:error, {:invalid, errors}}, conn),
    do: conn |> put_status(:unprocessable_entity) |> json(%{errors: errors})

  defp get_admin_network_id(conn) do
    user = conn.assigns[:current_user]
    network_id = conn.assigns[:network_id]

    cond do
      is_nil(user) -> {:error, :not_admin}
      is_nil(network_id) -> {:error, :not_admin}
      Networks.is_network_admin?(user.id, network_id) -> {:ok, network_id}
      true -> {:error, :not_admin}
    end
  end

  # Network admins and managers, with their role. Managers may use only the
  # endpoints that call this instead of get_admin_network_id/1.
  defp get_staff_network_id(conn) do
    user = conn.assigns[:current_user]
    network_id = conn.assigns[:network_id]

    case user && network_id && Networks.network_role(user.id, network_id) do
      role when role in [:admin, :manager] -> {:ok, network_id, role}
      _ -> {:error, :not_admin}
    end
  end

  # How the creator joins a new organization: `support_days` gives them
  # time-limited support access (always, for managers, with the network's
  # default duration when missing); admins may instead join permanently
  # (`join: true`) or not at all.
  defp creation_join(:manager, params), do: {:support, params["support_days"]}

  defp creation_join(:admin, params) do
    cond do
      present?(params["support_days"]) -> {:support, params["support_days"]}
      params["join"] in [true, "true"] -> :permanent
      true -> :none
    end
  end

  defp present?(value), do: value not in [nil, ""]

  # The organization fields the network dashboard may set. Only network
  # admins may create a child organization (`organization_id`), and only of
  # an organization of their network: members of a child reach what its
  # parent shares with children.
  @creatable_fields ~w(name default_role visibility_mode organization_id)

  defp organization_attrs(:admin, network_id, params) do
    attrs = params |> Map.take(@creatable_fields) |> Map.put("network_id", network_id)

    case attrs["organization_id"] do
      parent_id when parent_id in [nil, ""] ->
        {:ok, Map.delete(attrs, "organization_id")}

      parent_id ->
        case fetch_network_organization(network_id, parent_id) do
          {:ok, _parent} -> {:ok, attrs}
          {:error, :not_found} -> {:error, :parent_not_found}
        end
    end
  end

  defp organization_attrs(_role, network_id, params),
    do: {:ok, %{"name" => params["name"], "network_id" => network_id}}

  defp create_organization_for_network(attrs, user, join) do
    alias Castmill.Organizations

    # Staff only become organization members when asked to join; otherwise
    # they invite the organization's users.
    Repo.transaction(fn ->
      with {:ok, organization} <- Organizations.create_organization(attrs) do
        case join do
          :none ->
            {organization, nil}

          :permanent ->
            case Organizations.add_user(organization.id, user.id, :admin) do
              {:ok, _} -> {organization, nil}
              {:error, reason} -> Repo.rollback(reason)
            end

          {:support, days} ->
            granted =
              SupportAccess.grant_in_transaction(organization, user,
                origin: :onboarding,
                days: days,
                actor_id: user.id
              )

            {organization, granted}
        end
      else
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {organization, nil}} ->
        {:ok, organization, nil}

      {:ok, {organization, {grant, _ended} = granted}} ->
        SupportAccess.after_granted(granted)
        {:ok, organization, grant}

      error ->
        error
    end
  end

  defp grant_json(nil), do: nil

  defp grant_json(grant) do
    %{
      grant_id: grant.id,
      role: grant.role,
      origin: grant.origin,
      expires_at: grant.expires_at
    }
  end

  @doc """
  Lets network staff work in an organization of their network from the
  dashboard. With `days`, they get time-limited support access
  (`Castmill.SupportAccess`, role manager, clamped to the network's limits);
  network managers always do, with the network's default duration when
  `days` is missing. A network admin who leaves out `days` becomes a
  permanent administrator.
  """
  def join_organization(conn, %{"organization_id" => org_id} = params) do
    user = conn.assigns[:current_user]

    with {:ok, network_id, role} <- get_staff_network_id(conn),
         {:ok, organization} <- fetch_network_organization(network_id, org_id),
         {:ok, grant} <- join_as(role, organization, user, params["days"]) do
      json(conn, Map.put(organization_to_json(organization), :support_access, grant_json(grant)))
    else
      {:error, :not_admin} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be network staff to join organizations"})

      {:error, :not_staff} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "You must be network staff to join organizations"})

      {:error, :not_found} ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Organization not found"})

      {:error, :already_member} ->
        conn
        |> put_status(:conflict)
        |> json(%{error: "You are already a member of this organization"})
    end
  end

  defp join_as(:admin, organization, user, days) when days in [nil, ""] do
    with {:ok, _} <- Castmill.Organizations.join(organization.id, user.id, :admin),
         do: {:ok, nil}
  end

  defp join_as(_role, organization, user, days) do
    SupportAccess.grant(organization, user, origin: :network_join, days: days, actor_id: user.id)
  end

  defp fetch_network_organization(network_id, org_id) do
    with {:ok, org_id} <- Ecto.UUID.cast(org_id),
         %{network_id: ^network_id} = organization <-
           Castmill.Organizations.get_organization(org_id) do
      {:ok, organization}
    else
      _ -> {:error, :not_found}
    end
  end

  defp get_network_stats(network_id) do
    organizations = Networks.list_organizations(network_id)
    {_users, users_count} = Networks.list_users(network_id, [])
    devices = Networks.list_devices(network_id)
    teams = Networks.list_teams(network_id)
    total_storage = Networks.get_total_storage(network_id)

    %{
      organizations_count: length(organizations),
      users_count: users_count,
      devices_count: length(devices),
      teams_count: length(teams),
      total_storage_bytes: total_storage
    }
  end

  defp network_to_json(network) do
    %{
      id: network.id,
      name: network.name,
      domain: network.domain,
      email: network.email,
      logo: network.logo,
      logo_light: network.logo_light,
      copyright: network.copyright,
      default_locale: network.default_locale,
      privacy_policy_url: network.privacy_policy_url,
      terms_url: network.terms_url,
      invitation_only: network.invitation_only,
      invitation_only_org_admins: network.invitation_only_org_admins,
      meta: network.meta,
      default_plan_id: network.default_plan_id,
      inserted_at: network.inserted_at,
      updated_at: network.updated_at
    }
  end

  defp organization_to_json(org) do
    %{
      id: org.id,
      name: org.name,
      inserted_at: org.inserted_at,
      updated_at: org.updated_at
    }
  end

  defp organization_to_json_with_blocked(org) do
    %{
      id: org.id,
      name: org.name,
      blocked_at: org.blocked_at,
      blocked_reason: org.blocked_reason,
      inserted_at: org.inserted_at,
      updated_at: org.updated_at
    }
  end

  defp user_to_json(user, role) do
    %{
      id: user.id,
      name: user.name,
      email: user.email,
      role: role,
      blocked_at: user.blocked_at,
      blocked_reason: user.blocked_reason,
      inserted_at: user.inserted_at
    }
  end

  defp user_to_json_with_blocked(user) do
    %{
      id: user.id,
      name: user.name,
      email: user.email,
      blocked_at: user.blocked_at,
      blocked_reason: user.blocked_reason,
      inserted_at: user.inserted_at
    }
  end

  defp invitation_to_json(invitation) do
    organization_name =
      if Ecto.assoc_loaded?(invitation.organization) && invitation.organization do
        invitation.organization.name
      else
        nil
      end

    %{
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      organization_id: invitation.organization_id,
      organization_name: organization_name,
      status: invitation.status,
      inserted_at: invitation.inserted_at,
      expires_at: invitation.expires_at
    }
  end

  # Block/unblock helpers
  defp block_user_in_db(user, reason) do
    user
    |> User.block_changeset(%{blocked_at: DateTime.utc_now(), blocked_reason: reason})
    |> Repo.update()
  end

  defp unblock_user_in_db(user) do
    user
    |> User.block_changeset(%{blocked_at: nil, blocked_reason: nil})
    |> Repo.update()
  end

  defp block_organization_in_db(org, reason) do
    org
    |> Organization.block_changeset(%{blocked_at: DateTime.utc_now(), blocked_reason: reason})
    |> Repo.update()
  end

  defp unblock_organization_in_db(org) do
    org
    |> Organization.block_changeset(%{blocked_at: nil, blocked_reason: nil})
    |> Repo.update()
  end

  defp sanitize_params(params) do
    # Only allow specific fields to be updated
    allowed_keys = [
      "name",
      "email",
      "logo",
      "logo_light",
      "copyright",
      "invitation_only",
      "invitation_only_org_admins",
      "meta",
      "default_locale",
      "privacy_policy_url",
      "terms_url"
    ]

    params
    |> Map.take(allowed_keys)
    |> Enum.into(%{}, fn {k, v} -> {String.to_existing_atom(k), v} end)
  end

  defp format_changeset_errors(changeset) do
    Ecto.Changeset.traverse_errors(changeset, fn {msg, opts} ->
      Enum.reduce(opts, msg, fn {key, value}, acc ->
        String.replace(acc, "%{#{key}}", to_string(value))
      end)
    end)
  end

  defp parse_int(nil, default), do: default

  defp parse_int(value, default) when is_binary(value) do
    case Integer.parse(value) do
      {int, _} -> max(int, 1)
      :error -> default
    end
  end

  defp parse_int(value, _default) when is_integer(value), do: max(value, 1)
  defp parse_int(_, default), do: default
end
