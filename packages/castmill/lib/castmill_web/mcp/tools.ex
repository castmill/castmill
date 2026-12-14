defmodule CastmillWeb.MCP.Tools do
  @moduledoc """
  Tools exposed by the Castmill MCP server.

  Tools do not access the data layer directly. Each tool is translated into a
  request against the existing dashboard API (`/dashboard/...`), which is then
  executed as the agent user by `CastmillWeb.MCP.Dispatcher`. This way agents
  go through exactly the same routing, validation and authorization code as
  regular users of the dashboard.

  Requests are always scoped to the agent's organization. Agent management
  endpoints are never reachable from the MCP server.
  """

  import Ecto.Query, only: [from: 2]

  alias Castmill.Widgets.Authoring
  alias CastmillWeb.MCP.Dispatcher

  @list_types ["medias", "playlists", "channels", "devices", "teams", "layouts"]
  @show_types ["medias", "playlists", "channels", "layouts"]
  @create_types %{
    "playlists" => "playlist",
    "channels" => "channel",
    "teams" => "team",
    "layouts" => "layout"
  }
  @update_types ["medias", "playlists", "channels", "devices", "layouts"]
  @delete_types ["medias", "playlists", "channels", "devices", "teams", "layouts"]
  @device_commands [
    "restart_app",
    "restart_device",
    "refresh",
    "clear_cache",
    "update_app",
    "update_firmware"
  ]
  @http_methods ["GET", "POST", "PUT", "PATCH", "DELETE"]

  # Organization sub-paths that agents can never reach through `api_request`.
  @denied_org_segments ["agents", "agent-actions"]

  # Dashboard paths outside of the organization scope that agents may use.
  # Access to the actual device / widget config is still verified by the
  # corresponding controllers.
  @global_prefixes ["devices", "widget-configs"]

  @max_text_length 100_000

  @asset_categories ["images", "icons", "fonts", "styles"]
  @draft_sections ~w(outline template options_schema data_schema schemas translations fonts assets fixtures settings report)
  @create_widget_keys ~w(name description aspect_ratio starter template options_schema data_schema fonts translations fixtures active_fixture settings)

  # Widget authoring writes. Their results are {revision, report (a summary),
  # designer_url, ...}.
  @authoring_writes ~w(patch_widget_draft set_widget_fixture upload_widget_asset delete_widget_asset discard_widget_draft)
  # Findings listed in an authoring write's report summary.
  @summary_findings 20
  # get_widget_draft keeps the result below the cap by omitting the largest sections.
  @draft_budget 90_000

  @id_schema %{
    "oneOf" => [%{"type" => "integer"}, %{"type" => "string"}],
    "description" => "Resource identifier"
  }

  @doc """
  Returns the list of tools in the MCP `tools/list` format.

  When an agent is given, the `resource_type` of the generic resource tools only
  advertises the types that the agent's current role allows, and tools without
  any allowed type are omitted.
  """
  def list(agent \\ nil) do
    role = agent && agent_role(agent)

    definitions()
    |> Enum.flat_map(fn tool -> restrict_to_role(tool, role, agent) end)
    |> Enum.map(fn tool ->
      Map.take(tool, ["name", "title", "description", "inputSchema", "annotations"])
    end)
  end

  @doc """
  Returns the names of all the tools.
  """
  def names, do: Enum.map(definitions(), & &1["name"])

  @doc """
  Whether `tools/list` advertises the tool `name` to `agent` (its role allows it).
  """
  def available?(agent, name), do: Enum.any?(list(agent), &(&1["name"] == name))

  @doc """
  Calls a tool.

  `ctx` must contain the authenticated `:agent` (with its user preloaded) and
  may contain the originating `:conn`.

  Returns `{:ok, result, log}` where `result` is an MCP `CallToolResult` map
  and `log` describes the dispatched request, or `{:error, :unknown_tool}`.
  """
  def call(name, args, ctx) when is_binary(name) do
    if name in names() do
      args = if is_map(args), do: args, else: %{}

      with :ok <- check_role(name, args, ctx.agent),
           {:ok, method, path, opts} <- build_request(name, args, ctx.agent) do
        response =
          Dispatcher.request(ctx.agent, method, path, Keyword.put(opts, :conn, ctx[:conn]))

        body = transform(name, response.status, response.body, Map.put(ctx, :args, args))

        {:ok, to_result(response.status, body),
         %{method: method, path: path, http_status: response.status}}
      else
        {:error, message} ->
          {:ok, error_result(message), %{method: nil, path: nil, http_status: nil}}
      end
    else
      {:error, :unknown_tool}
    end
  end

  def call(_name, _args, _ctx), do: {:error, :unknown_tool}

  # ---------------------------------------------------------------------------
  # Role restrictions
  # ---------------------------------------------------------------------------

  # Generic resource tools and the permission matrix action they need.
  @resource_tool_actions %{
    "list_resources" => :list,
    "get_resource" => :show,
    "create_resource" => :create,
    "update_resource" => :update,
    "delete_resource" => :delete
  }

  # Tools gated by one permission matrix action. The widget authoring tools mirror
  # `CastmillWeb.WidgetAuthoringController`'s permissions.
  @tool_permissions %{
    "list_widget_starters" => {"widgets", :create},
    "create_widget" => {"widgets", :create},
    "clone_widget" => {"widgets", :create},
    "get_widget_draft" => {"widgets", :update},
    "patch_widget_draft" => {"widgets", :update},
    "set_widget_fixture" => {"widgets", :update},
    "upload_widget_asset" => {"widgets", :update},
    "delete_widget_asset" => {"widgets", :update},
    "publish_widget" => {"widgets", :update},
    "discard_widget_draft" => {"widgets", :update},
    "get_designer_state" => {"widgets", :update}
  }

  # The role is read on every request so that role changes apply immediately.
  defp agent_role(agent) do
    Castmill.Organizations.get_user_role(agent.organization_id, agent.user_id)
  end

  defp role_allows?(nil, _type, _action), do: false

  defp role_allows?(role, type, action) do
    Castmill.Authorization.Permissions.can?(role, String.to_existing_atom(type), action)
  end

  defp allowed_types(role, tool_name) do
    action = Map.fetch!(@resource_tool_actions, tool_name)
    Enum.filter(resource_types(tool_name), &role_allows?(role, &1, action))
  end

  defp resource_types("list_resources"), do: @list_types
  defp resource_types("get_resource"), do: @show_types
  defp resource_types("create_resource"), do: Map.keys(@create_types)
  defp resource_types("update_resource"), do: @update_types
  defp resource_types("delete_resource"), do: @delete_types

  defp restrict_to_role(tool, _role, nil), do: [tool]

  defp restrict_to_role(%{"name" => name} = tool, role, _agent)
       when is_map_key(@resource_tool_actions, name) do
    case allowed_types(role, name) do
      [] ->
        []

      types ->
        [put_in(tool, ["inputSchema", "properties", "resource_type", "enum"], types)]
    end
  end

  defp restrict_to_role(%{"name" => name} = tool, role, _agent)
       when is_map_key(@tool_permissions, name) do
    {type, action} = Map.fetch!(@tool_permissions, name)
    if role_allows?(role, type, action), do: [tool], else: []
  end

  defp restrict_to_role(tool, _role, _agent), do: [tool]

  defp check_role(name, args, agent) when is_map_key(@resource_tool_actions, name) do
    type = Map.get(args, "resource_type")

    if type in resource_types(name) do
      role = agent_role(agent)
      action = Map.fetch!(@resource_tool_actions, name)

      if role_allows?(role, type, action) do
        :ok
      else
        allowed = allowed_types(role, name)

        {:error,
         "The agent role '#{role}' does not allow the '#{action}' action on '#{type}'. " <>
           "Allowed resource types for this tool: " <>
           if(allowed == [], do: "none", else: Enum.join(allowed, ", ")) <>
           ". Call get_context to see all permissions."}
      end
    else
      # Invalid types are reported by the request builder.
      :ok
    end
  end

  defp check_role(name, _args, agent) when is_map_key(@tool_permissions, name) do
    {type, action} = Map.fetch!(@tool_permissions, name)
    role = agent_role(agent)

    if role_allows?(role, type, action) do
      :ok
    else
      {:error,
       "The agent role '#{role}' does not allow the '#{action}' action on '#{type}', " <>
         "which #{name} needs. Call get_context to see all permissions."}
    end
  end

  defp check_role(_name, _args, _agent), do: :ok
  # ---------------------------------------------------------------------------
  # Request builders
  # ---------------------------------------------------------------------------

  @doc false
  def build_request(name, args, agent)

  def build_request("get_context", _args, agent) do
    {:ok, "GET", org_path(agent, "/permissions"), []}
  end

  def build_request("list_resources", args, agent) do
    with {:ok, type} <- enum_arg(args, "resource_type", @list_types) do
      query =
        args
        |> Map.take(["page", "page_size", "search", "key", "direction", "filters", "team_id"])
        |> Map.put_new("page", 1)
        |> Map.put_new("page_size", 20)

      {:ok, "GET", org_path(agent, "/#{type}"), [query: query]}
    end
  end

  def build_request("get_resource", args, agent) do
    with {:ok, type} <- enum_arg(args, "resource_type", @show_types),
         {:ok, id} <- id_arg(args, "id") do
      {:ok, "GET", org_path(agent, "/#{type}/#{id}"), []}
    end
  end

  def build_request("create_resource", args, agent) do
    with {:ok, type} <- enum_arg(args, "resource_type", Map.keys(@create_types)),
         {:ok, attributes} <- map_arg(args, "attributes") do
      {:ok, "POST", org_path(agent, "/#{type}"),
       [body: %{Map.fetch!(@create_types, type) => attributes}]}
    end
  end

  def build_request("update_resource", args, agent) do
    with {:ok, type} <- enum_arg(args, "resource_type", @update_types),
         {:ok, id} <- id_arg(args, "id"),
         {:ok, attributes} <- map_arg(args, "attributes") do
      {:ok, "PUT", org_path(agent, "/#{type}/#{id}"), [body: %{"update" => attributes}]}
    end
  end

  def build_request("delete_resource", args, agent) do
    with {:ok, type} <- enum_arg(args, "resource_type", @delete_types),
         {:ok, id} <- id_arg(args, "id") do
      {:ok, "DELETE", org_path(agent, "/#{type}/#{id}"), []}
    end
  end

  def build_request("list_widgets", args, agent) do
    query =
      args
      |> Map.take(["page", "page_size", "search"])
      |> Map.put_new("page", 1)
      |> Map.put_new("page_size", 50)

    {:ok, "GET", org_path(agent, "/widgets"), [query: query]}
  end

  def build_request("get_widget", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id") do
      {:ok, "GET", org_path(agent, "/widgets/#{id}"), []}
    end
  end

  # `draft: true` reports on the widget's draft (with its active fixture's data),
  # the report every authoring write returns, in full.
  def build_request("validate_widget", %{"draft" => true} = args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id") do
      {:ok, "GET", widget_path(agent, id, "/draft"), [query: %{"sections" => "report"}]}
    end
  end

  def build_request("validate_widget", args, agent) do
    data = Map.get(args, "data")

    target =
      case args do
        %{"widget_id" => _} ->
          with {:ok, id} <- id_arg(args, "widget_id"), do: {:ok, %{"widget_id" => id}}

        %{"widget" => widget} when is_map(widget) ->
          {:ok, %{"widget" => widget}}

        _ ->
          {:error, "Pass either 'widget_id' or a 'widget' object."}
      end

    with {:ok, body} <- target do
      {:ok, "POST", org_path(agent, "/widgets/validate"), [body: maybe_put(body, "data", data)]}
    end
  end

  def build_request("list_widget_starters", _args, agent) do
    {:ok, "GET", org_path(agent, "/widgets/starters"), []}
  end

  def build_request("create_widget", args, agent) do
    {:ok, "POST", org_path(agent, "/widgets"), [body: Map.take(args, @create_widget_keys)]}
  end

  def build_request("get_widget_draft", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, query} <- draft_query(args) do
      {:ok, "GET", widget_path(agent, id, "/draft"), [query: query]}
    end
  end

  def build_request("patch_widget_draft", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, base_revision} <- integer_arg(args, "base_revision"),
         {:ok, ops} <- ops_arg(args) do
      {:ok, "PATCH", widget_path(agent, id, "/draft"),
       [body: %{"base_revision" => base_revision, "ops" => ops}]}
    end
  end

  def build_request("set_widget_fixture", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, name} <- segment_arg(args, "name") do
      {:ok, "PUT", widget_path(agent, id, "/fixtures/#{name}"),
       [body: Map.take(args, ["options", "data", "active"])]}
    end
  end

  def build_request("upload_widget_asset", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, _category} <- enum_arg(args, "category", @asset_categories) do
      {:ok, "POST", widget_path(agent, id, "/assets"),
       [body: Map.take(args, ["category", "name", "filename", "content_base64", "url"])]}
    end
  end

  def build_request("delete_widget_asset", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, category} <- enum_arg(args, "category", @asset_categories),
         {:ok, name} <- segment_arg(args, "name") do
      {:ok, "DELETE", widget_path(agent, id, "/assets/#{category}/#{name}"), []}
    end
  end

  def build_request("publish_widget", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id"),
         {:ok, base_revision} <- integer_arg(args, "base_revision") do
      {:ok, "POST", widget_path(agent, id, "/publish"),
       [body: %{"base_revision" => base_revision}]}
    end
  end

  def build_request("clone_widget", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id") do
      {:ok, "POST", widget_path(agent, id, "/clone"), [body: Map.take(args, ["name"])]}
    end
  end

  def build_request("discard_widget_draft", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id") do
      {:ok, "POST", widget_path(agent, id, "/discard"), []}
    end
  end

  def build_request("get_designer_state", args, agent) do
    with {:ok, id} <- id_arg(args, "widget_id") do
      {:ok, "GET", widget_path(agent, id, "/designer"), []}
    end
  end

  def build_request("add_playlist_item", args, agent) do
    with {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, widget_id} <- id_arg(args, "widget_id"),
         {:ok, duration} <- integer_arg(args, "duration"),
         {:ok, prev_item_id} <- optional_id_arg(args, "prev_item_id") do
      body =
        %{
          "widget_id" => widget_id,
          "duration" => duration,
          "offset" => Map.get(args, "offset", 0),
          "options" => Map.get(args, "options") || %{}
        }
        |> maybe_put("prev_item_id", prev_item_id)

      {:ok, "POST", org_path(agent, "/playlists/#{playlist_id}/items"), [body: body]}
    end
  end

  def build_request("update_playlist_item", args, agent) do
    with {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, item_id} <- id_arg(args, "item_id"),
         {:ok, attributes} <- map_arg(args, "attributes") do
      {:ok, "PATCH", org_path(agent, "/playlists/#{playlist_id}/items/#{item_id}"),
       [body: %{"options" => attributes}]}
    end
  end

  def build_request("update_playlist_item_config", args, agent) do
    with {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, item_id} <- id_arg(args, "item_id") do
      config =
        %{}
        |> maybe_put("options", Map.get(args, "options"))
        |> maybe_put("data", Map.get(args, "data"))

      {:ok, "PATCH", org_path(agent, "/playlists/#{playlist_id}/items/#{item_id}/config"),
       [body: %{"config" => config}]}
    end
  end

  def build_request("move_playlist_item", args, agent) do
    with {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, item_id} <- id_arg(args, "item_id"),
         {:ok, target_id} <- optional_id_arg(args, "target_id") do
      {:ok, "PUT", org_path(agent, "/playlists/#{playlist_id}/items/#{item_id}"),
       [body: %{"target_id" => target_id}]}
    end
  end

  def build_request("remove_playlist_item", args, agent) do
    with {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, item_id} <- id_arg(args, "item_id") do
      {:ok, "DELETE", org_path(agent, "/playlists/#{playlist_id}/items/#{item_id}"), []}
    end
  end

  def build_request("list_channel_entries", args, agent) do
    with {:ok, channel_id} <- id_arg(args, "channel_id") do
      query =
        args
        |> Map.take(["start_date", "end_date"])
        |> Map.put_new("start_date", 0)
        |> Map.put_new("end_date", 253_402_300_799_000)

      {:ok, "GET", org_path(agent, "/channels/#{channel_id}/entries"), [query: query]}
    end
  end

  def build_request("add_channel_entry", args, agent) do
    with {:ok, channel_id} <- id_arg(args, "channel_id"),
         {:ok, playlist_id} <- id_arg(args, "playlist_id"),
         {:ok, start_ms} <- integer_arg(args, "start"),
         {:ok, end_ms} <- integer_arg(args, "end") do
      body =
        %{"playlist_id" => playlist_id, "start" => start_ms, "end" => end_ms}
        |> maybe_put("repeat_weekly_until", Map.get(args, "repeat_weekly_until"))

      {:ok, "POST", org_path(agent, "/channels/#{channel_id}/entries"), [body: body]}
    end
  end

  def build_request("delete_channel_entry", args, agent) do
    with {:ok, channel_id} <- id_arg(args, "channel_id"),
         {:ok, entry_id} <- id_arg(args, "entry_id") do
      {:ok, "DELETE", org_path(agent, "/channels/#{channel_id}/entries/#{entry_id}"), []}
    end
  end

  def build_request("list_device_channels", args, _agent) do
    with {:ok, device_id} <- id_arg(args, "device_id") do
      {:ok, "GET", "/dashboard/devices/#{device_id}/channels", []}
    end
  end

  def build_request("add_device_channel", args, _agent) do
    with {:ok, device_id} <- id_arg(args, "device_id"),
         {:ok, channel_id} <- id_arg(args, "channel_id") do
      {:ok, "POST", "/dashboard/devices/#{device_id}/channels",
       [body: %{"channel_id" => channel_id}]}
    end
  end

  def build_request("remove_device_channel", args, _agent) do
    with {:ok, device_id} <- id_arg(args, "device_id"),
         {:ok, channel_id} <- id_arg(args, "channel_id") do
      {:ok, "DELETE", "/dashboard/devices/#{device_id}/channels/#{channel_id}", []}
    end
  end

  def build_request("send_device_command", args, _agent) do
    with {:ok, device_id} <- id_arg(args, "device_id"),
         {:ok, command} <- enum_arg(args, "command", @device_commands) do
      {:ok, "POST", "/dashboard/devices/#{device_id}/commands", [body: %{"command" => command}]}
    end
  end

  def build_request("list_automations", args, agent) do
    query = Map.take(args, ["page", "page_size", "search"])
    {:ok, "GET", org_path(agent, "/automations"), [query: query]}
  end

  def build_request("get_automation", args, agent) do
    with {:ok, id} <- id_arg(args, "automation_id") do
      {:ok, "GET", org_path(agent, "/automations/#{id}"), []}
    end
  end

  def build_request("create_automation", args, agent) do
    with {:ok, attributes} <- map_arg(args, "attributes") do
      {:ok, "POST", org_path(agent, "/automations"), [body: %{"automation" => attributes}]}
    end
  end

  def build_request("update_automation", args, agent) do
    with {:ok, id} <- id_arg(args, "automation_id"),
         {:ok, attributes} <- map_arg(args, "attributes") do
      {:ok, "PATCH", org_path(agent, "/automations/#{id}"), [body: %{"automation" => attributes}]}
    end
  end

  def build_request("assign_automation", args, agent) do
    with {:ok, id} <- id_arg(args, "automation_id"),
         {:ok, devices} <- list_arg(args, "devices"),
         {:ok, channels} <- list_arg(args, "channels") do
      {:ok, "PUT", org_path(agent, "/automations/#{id}/assignments"),
       [body: %{"devices" => devices, "channels" => channels}]}
    end
  end

  def build_request("delete_automation", args, agent) do
    with {:ok, id} <- id_arg(args, "automation_id") do
      {:ok, "DELETE", org_path(agent, "/automations/#{id}"), []}
    end
  end

  def build_request("api_request", args, agent) do
    with {:ok, method} <- method_arg(args),
         {:ok, path} <- resolve_api_path(Map.get(args, "path"), agent),
         {:ok, query} <- optional_map_arg(args, "query"),
         {:ok, body} <- optional_map_arg(args, "body") do
      opts = [query: query]
      opts = if method == "GET", do: opts, else: Keyword.put(opts, :body, body)
      {:ok, method, path, opts}
    end
  end

  def build_request(_name, _args, _agent), do: {:error, "Unknown tool"}

  @doc """
  Resolves and validates the `path` argument of the `api_request` tool.

  Paths are relative to the agent organization (`/playlists/1` is resolved to
  `/dashboard/organizations/<org>/playlists/1`), except for the device and
  widget config endpoints (`/devices/...`, `/widget-configs/...`).
  """
  def resolve_api_path(path, agent) when is_binary(path) do
    org_id = agent.organization_id

    with {:ok, segments} <- split_path(path) do
      segments =
        case segments do
          ["dashboard" | rest] -> rest
          other -> other
        end

      case segments do
        ["organizations", ^org_id | rest] ->
          org_scoped_path(agent, rest)

        ["organizations" | _] ->
          {:error, "Agents can only access their own organization (#{org_id})."}

        [prefix | _] = rest when prefix in @global_prefixes ->
          {:ok, "/dashboard/" <> Enum.join(rest, "/")}

        rest ->
          org_scoped_path(agent, rest)
      end
    end
  end

  def resolve_api_path(_path, _agent), do: {:error, "The 'path' argument is required."}

  defp org_scoped_path(_agent, [segment | _]) when segment in @denied_org_segments do
    {:error, "Agents are not allowed to manage agents."}
  end

  defp org_scoped_path(agent, segments) do
    suffix = if segments == [], do: "", else: "/" <> Enum.join(segments, "/")
    {:ok, org_path(agent, suffix)}
  end

  defp split_path(path) do
    trimmed = String.trim(path)

    if String.starts_with?(trimmed, "/") do
      segments = String.split(trimmed, "/", trim: true)

      if Enum.all?(segments, &valid_segment?/1) do
        {:ok, segments}
      else
        {:error,
         "Invalid path. Use only letters, digits, '-' and '_' in path segments " <>
           "and pass query parameters with the 'query' argument."}
      end
    else
      {:error, "The path must start with '/'."}
    end
  end

  defp valid_segment?(segment), do: Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, segment)

  # ---------------------------------------------------------------------------
  # Results
  # ---------------------------------------------------------------------------

  defp transform("get_context", status, body, ctx) when status in 200..299 and is_map(body) do
    agent = ctx.agent
    organization = Castmill.Organizations.get_organization(agent.organization_id)

    Map.merge(body, %{
      "agent" => %{
        "id" => agent.id,
        "name" => agent.name,
        "description" => agent.description
      },
      "organization" => %{
        "id" => agent.organization_id,
        "name" => organization && organization.name
      },
      "guide" => "castmill://docs/agent-guide"
    })
  end

  defp transform("list_resources", status, %{"data" => items} = body, ctx)
       when status in 200..299 and is_list(items) do
    # Lists do not load these associations, so they are always empty or null
    # here and would mislead the agent. Use get_resource / list_channel_entries.
    items = Enum.map(items, &drop_unloaded_fields/1)

    items =
      if get_in(ctx, [:args, "resource_type"]) == "playlists",
        do: put_item_counts(items),
        else: items

    %{body | "data" => items}
  end

  defp transform("list_widgets", status, %{"data" => widgets} = body, _ctx)
       when status in 200..299 and is_list(widgets) do
    %{body | "data" => Enum.map(widgets, &widget_summary/1)}
  end

  defp transform("get_resource", status, %{"data" => %{"items" => items} = playlist} = body, _ctx)
       when status in 200..299 and is_list(items) do
    %{body | "data" => %{playlist | "items" => Enum.map(items, &compact_item_widget/1)}}
  end

  defp transform("validate_widget", status, %{"data" => %{"report" => report}}, _ctx)
       when status in 200..299,
       do: fit_report(report, @draft_budget)

  defp transform("list_widget_starters", status, %{"data" => starters}, _ctx)
       when status in 200..299 and is_list(starters),
       do: Enum.map(starters, &Map.drop(&1, ["translations"]))

  defp transform(name, status, %{"data" => data}, ctx)
       when name in ["create_widget", "clone_widget"] and status in 200..299 do
    %{"widget" => widget, "draft" => draft} = data

    authoring_result(data, ctx, widget["id"])
    |> Map.merge(%{"revision" => draft["revision"], "outline" => draft["outline"]})
    |> fit_draft()
  end

  # Publishing does not change the draft, so its revision is still base_revision.
  defp transform("publish_widget", status, %{"data" => data}, ctx) when status in 200..299 do
    {:ok, revision} = integer_arg(ctx.args, "base_revision")

    data
    |> authoring_result(ctx, ctx.args["widget_id"])
    |> Map.put("revision", revision)
  end

  defp transform(name, status, %{"data" => data}, ctx)
       when name in @authoring_writes and status in 200..299,
       do: authoring_result(data, ctx, ctx.args["widget_id"])

  defp transform("get_widget_draft", status, %{"data" => data}, ctx) when status in 200..299 do
    case ctx.args["pointer"] do
      nil -> fit_draft(data, child_offset(ctx.args))
      pointer -> pointer_result(data, pointer, child_offset(ctx.args))
    end
  end

  defp transform("get_designer_state", status, %{"data" => data}, ctx) when status in 200..299,
    do: Map.put(data, "designer_url", designer_url(ctx.agent, ctx.args["widget_id"]))

  defp transform(_name, _status, body, _ctx), do: body

  defp authoring_result(data, ctx, widget_id) do
    data
    |> Map.drop(["draft"])
    |> Map.update("report", nil, &report_summary/1)
    |> Map.put("designer_url", designer_url(ctx.agent, widget_id))
  end

  # The counts and the first findings (errors first), without the i18n fields the
  # dashboard uses. validate_widget with draft: true returns the full report.
  defp report_summary(%{"findings" => findings} = report) when is_list(findings) do
    shown = Enum.take(findings, @summary_findings)

    report
    |> Map.take(["valid", "errors", "warnings"])
    |> Map.put(
      "findings",
      Enum.map(
        shown,
        &(&1 |> Map.take(["severity", "rule", "node_id", "path", "message"]) |> clip_strings())
      )
    )
    |> Map.put("more_findings", report["errors"] + report["warnings"] - length(shown))
  end

  defp report_summary(report), do: report

  # The designer route of the dashboard, on the domain the network's emails link to.
  defp designer_url(agent, widget_id) do
    path = "/org/#{agent.organization_id}/content/widgets/#{widget_id}/design"

    with %{network_id: network_id} when not is_nil(network_id) <-
           Castmill.Organizations.get_organization(agent.organization_id),
         %Castmill.Networks.Network{} = network <- Castmill.Networks.get_network(network_id),
         domain when is_binary(domain) <- Castmill.Networks.public_domain(network) do
      Castmill.Networks.dashboard_url(%{network | domain: domain}) <> path
    else
      _ -> path
    end
  end

  # Shrinks the requested sections (and node) that are over their share of the
  # result cap, smallest first so unused room goes to the larger ones, instead
  # of truncating the JSON: the outline (and an oversized node) become a
  # depth-limited outline whose ids can be fetched with node_id, the report
  # keeps its counts and the findings that fit, and other sections a note.
  defp fit_draft(data, offset \\ 0, pointer \\ nil) do
    # A continuation (a positive child_offset into a node or the value at a
    # pointer) is always paged, even when it fits, so it never repeats entries.
    paged = paged_key(data, offset, pointer)

    if json_size(data) <= @draft_budget and is_nil(paged) do
      data
    else
      data = clip_node_path(data)

      sections =
        data
        |> Enum.filter(fn {key, _} -> key in @draft_sections or key in ["node", "value"] end)
        |> Enum.map(fn {key, value} -> {key, json_size(value)} end)
        |> Enum.sort_by(&elem(&1, 1))

      rest = json_size(Map.drop(data, Enum.map(sections, &elem(&1, 0))))

      sections
      |> Enum.with_index()
      |> Enum.reduce({data, @draft_budget - rest}, fn {{key, size}, index}, {data, room} ->
        # Each key costs its quoted name, a colon and a comma.
        share = div(room, length(sections) - index) - byte_size(key) - 4

        value =
          if size <= share and key != paged,
            do: data[key],
            else: fit_section(key, data[key], size, share, offset, pointer)

        {Map.put(data, key, value), room - json_size(value) - byte_size(key) - 4}
      end)
      |> elem(0)
    end
  end

  # The section a positive child_offset pages: the value at a pointer (only
  # objects, arrays and strings; a scalar is always whole) or the node read.
  defp paged_key(_data, offset, _pointer) when offset <= 0, do: nil

  defp paged_key(%{"value" => value}, _offset, pointer)
       when is_binary(pointer) and (is_map(value) or is_list(value) or is_binary(value)),
       do: "value"

  defp paged_key(%{"node" => node}, _offset, nil) when is_map(node), do: "node"
  defp paged_key(_data, _offset, _pointer), do: nil

  @max_path_bytes 1_000

  # A node_path over @max_path_bytes (a deeply nested node) keeps its last
  # whole segments, so it cannot crowd the node out of the result: the node is
  # still addressed by its node:<$id>.
  defp clip_node_path(%{"node_path" => path} = data) when is_binary(path) do
    case clip_path(path) do
      ^path ->
        data

      clipped ->
        address =
          case data do
            %{"node" => %{"$id" => id}} when is_binary(id) -> "node:#{id}"
            _ -> "node:<$id>"
          end

        Map.merge(data, %{
          "node_path" => clipped,
          "node_path_note" =>
            "node_path is clipped to its last segments (result size cap): address " <>
              "this node as #{address}."
        })
    end
  end

  defp clip_node_path(data), do: data

  # A path or JSON pointer echoed back over @max_path_bytes keeps its last
  # whole segments after "…", so it cannot use up the room of the value it
  # addresses. Lookups and continuations use the full one.
  defp clip_path(path) when byte_size(path) > @max_path_bytes do
    tail = binary_part(path, byte_size(path) - @max_path_bytes, @max_path_bytes)

    case :binary.split(tail, "/") do
      [_, rest] -> "…/" <> rest
      _ -> "…"
    end
  end

  defp clip_path(path), do: path

  defp fit_section("outline", outline, size, room, _offset, _pointer) when is_map(outline),
    do: bounded_outline(outline, room) || omitted_section(size)

  # A continuation of a node that fits is still a child page, but its note
  # does not claim the node is over the cap.
  defp fit_section("node", node, size, room, offset, _pointer) when is_map(node) do
    note =
      if size <= room,
        do: %{
          "paged" =>
            "Children from child_offset on; read without child_offset for the whole node."
        },
        else: omitted_section(size)

    case bounded_outline(Authoring.outline(node), room - json_size(note) - 16, offset) do
      nil -> note
      outline -> Map.put(note, "outline", outline)
    end
  end

  defp fit_section("report", report, _size, room, _offset, _pointer) when is_map(report),
    do: fit_report(report, room)

  # The value at a pointer is paged from child_offset; other sections show
  # their first page, read further with pointer "/<section>".
  defp fit_section("value", value, size, room, offset, pointer),
    do: page_value(value, room, offset, pointer) || omitted_section(size)

  defp fit_section(key, value, size, room, _offset, _pointer),
    do: page_value(value, room, 0, "/" <> key) || omitted_section(size)

  defp omitted_section(size) do
    %{
      "omitted" =>
        "#{div(size, 1024)} KB, over the result size cap. Read the outline " <>
          "and fetch subtrees with node_id, or other sections one at a time."
    }
  end

  # get_widget_draft with `pointer`: the value at a JSON pointer into the
  # draft document ("/options_schema/properties"), paged when oversized.
  defp draft_query(%{"pointer" => pointer}) do
    with {:ok, [section | _]} <- pointer_segments(pointer),
         true <- section in @draft_sections and section not in ~w(outline schemas report) do
      {:ok, %{"sections" => section}}
    else
      _ ->
        {:error,
         "Invalid 'pointer': a JSON pointer into a draft section, e.g. '/options_schema'."}
    end
  end

  defp draft_query(args), do: {:ok, Map.take(args, ["sections", "node_id"])}

  defp pointer_segments("/" <> rest) do
    {:ok,
     rest
     |> String.split("/")
     |> Enum.map(&(&1 |> String.replace("~1", "/") |> String.replace("~0", "~")))}
  end

  defp pointer_segments(_pointer), do: :error

  defp pointer_result(data, pointer, offset) do
    {:ok, segments} = pointer_segments(pointer)
    [section | _] = segments

    case resolve_pointer(data, segments) do
      {:ok, value} ->
        data
        |> Map.drop([section])
        |> Map.merge(%{"pointer" => clip_path(pointer), "value" => value})
        |> put_pointer_note(pointer)
        |> fit_draft(offset, pointer)

      :error ->
        {:error, "Nothing at pointer '#{clip_path(pointer)}'."}
    end
  end

  defp put_pointer_note(data, pointer) do
    if clip_path(pointer) == pointer,
      do: data,
      else:
        Map.put(
          data,
          "pointer_note",
          "pointer (and the pointers in large_entries) is clipped to its last " <>
            "segments (result size cap): \"…\" stands for the start of the pointer you sent."
        )
  end

  defp resolve_pointer(value, []), do: {:ok, value}

  defp resolve_pointer(map, [segment | rest]) when is_map(map) do
    case Map.fetch(map, segment) do
      {:ok, value} -> resolve_pointer(value, rest)
      :error -> :error
    end
  end

  defp resolve_pointer(list, [segment | rest]) when is_list(list) do
    case Integer.parse(segment) do
      {index, ""} when index >= 0 and index < length(list) ->
        resolve_pointer(Enum.at(list, index), rest)

      _ ->
        :error
    end
  end

  defp resolve_pointer(_value, _segments), do: :error

  @page_overhead 400
  @page_note "Paged (result size cap): read the entries in large_entries with " <>
               "get_widget_draft pointer, and the rest with the same pointer and " <>
               "child_offset: next_child_offset."

  # One page of an oversized object (its keys in order), array (its indexes)
  # or string (its UTF-8 bytes) from `offset`, instead of omitting it: entries
  # that fit are returned whole, entries too large for any page are listed by
  # pointer so they can be read (and paged) on their own. nil when nothing fits.
  defp page_value(value, room, offset, pointer) when is_map(value) or is_list(value) do
    entries =
      if is_map(value),
        do: value |> Enum.sort_by(&elem(&1, 0)) |> Enum.map(fn {k, v} -> {to_string(k), v} end),
        else: value |> Enum.with_index() |> Enum.map(fn {v, i} -> {Integer.to_string(i), v} end)

    pointer = clip_path(pointer)
    room = room - @page_overhead - byte_size(pointer)

    {shown, large, _used} =
      entries
      |> Enum.drop(offset)
      |> Enum.reduce_while({[], [], 0}, fn {key, entry}, {shown, large, used} ->
        size = json_size(entry) + json_size(key) + 2
        ref = %{"pointer" => pointer <> "/" <> escape_segment(key), "kb" => div(size, 1024)}

        cond do
          used + size <= room ->
            {:cont, {[{key, entry} | shown], large, used + size}}

          size <= room ->
            {:halt, {shown, large, used}}

          used + json_size(ref) + 1 <= room ->
            {:cont, {shown, [ref | large], used + json_size(ref) + 1}}

          true ->
            {:halt, {shown, large, used}}
        end
      end)

    next = offset + length(shown) + length(large)

    if next == offset and offset < length(entries),
      do: nil,
      else:
        page(pointer, length(entries), next)
        |> Map.put("entries", Map.new(shown))
        |> put_unless_empty("large_entries", Enum.reverse(large))
  end

  # Strings are paged by bytes, cut only at codepoint boundaries: a single
  # grapheme (a base letter with many combining marks) can exceed the cap.
  defp page_value(value, room, offset, pointer) when is_binary(value) do
    pointer = clip_path(pointer)
    size = byte_size(value)
    start = utf8_boundary(value, offset)
    rest = binary_part(value, start, size - start)
    chunk = fit_chunk(rest, room - @page_overhead - byte_size(pointer))
    next = start + byte_size(chunk)

    if chunk == "" and start < size,
      do: nil,
      else: pointer |> page(size, next) |> Map.put("text", chunk)
  end

  defp page_value(_value, _room, _offset, _pointer), do: nil

  defp page(pointer, total, next) do
    page = %{"pointer" => pointer, "total" => total, "note" => @page_note}
    if next < total, do: Map.put(page, "next_child_offset", next), else: page
  end

  defp put_unless_empty(map, _key, []), do: map
  defp put_unless_empty(map, key, value), do: Map.put(map, key, value)

  # A prefix whose JSON fits in `room` bytes: at most `room` bytes ending at
  # a codepoint boundary, halved until it fits (escaping can make a byte
  # longer in JSON).
  defp fit_chunk(text, room, count \\ nil)
  defp fit_chunk(_text, room, _count) when room <= 2, do: ""

  defp fit_chunk(text, room, count) do
    chunk = binary_part(text, 0, utf8_boundary(text, count || room))

    if chunk == "" or json_size(chunk) <= room,
      do: chunk,
      else: fit_chunk(chunk, room, div(byte_size(chunk), 2))
  end

  # The largest codepoint boundary of a UTF-8 binary at or before `pos`
  # (clamped to its size): steps back over continuation bytes.
  defp utf8_boundary(binary, pos) do
    cond do
      pos >= byte_size(binary) -> byte_size(binary)
      pos > 0 and :binary.at(binary, pos) in 0x80..0xBF -> utf8_boundary(binary, pos - 1)
      true -> pos
    end
  end

  defp escape_segment(key), do: key |> String.replace("~", "~0") |> String.replace("/", "~1")

  @outline_cut_note "Deeper nodes are not shown (result size cap): fetch the nodes " <>
                      "with child_count using get_widget_draft node_id."

  # The deepest outline that fits in `room` bytes. Nodes at the cut keep their
  # id, type and name, and `child_count` instead of their children, so agents
  # can fetch those subtrees with node_id. When not even the root's direct
  # children fit, the root lists the ones that do from `offset` on, and
  # `omitted_children` counts the rest (fetched with child_offset). nil when
  # not even the root fits.
  defp bounded_outline(outline, room, offset \\ 0)

  # A continuation lists the root's children from `offset` on, even when the
  # whole outline (or a deeper cut) fits, so it never repeats children.
  defp bounded_outline(outline, room, offset) when offset > 0,
    do: widest_outline(outline, room, offset)

  defp bounded_outline(outline, room, _offset) do
    if json_size(outline) <= room do
      outline
    else
      cut = &(outline |> prune_outline(&1) |> Map.put("note", @outline_cut_note))

      deepest_fit(1, outline_depth(outline) - 1, cut, &(json_size(&1) <= room)) ||
        widest_outline(outline, room, 0)
    end
  end

  # Binary search for the largest depth in lo..hi whose cut fits, as a cut
  # only grows with its depth: O(log depth) cuts are built and encoded instead
  # of one per depth. nil when not even `lo` fits.
  defp deepest_fit(lo, hi, _cut, _fits?) when lo > hi, do: nil

  defp deepest_fit(lo, hi, cut, fits?) do
    depth = div(lo + hi + 1, 2)
    candidate = cut.(depth)

    if fits?.(candidate),
      do: deepest_fit(depth + 1, hi, cut, fits?) || candidate,
      else: deepest_fit(lo, depth - 1, cut, fits?)
  end

  # A childless root too, so its id survives oversized labels.
  defp widest_outline(outline, room, offset) do
    children = Map.get(outline, "children", [])

    root =
      outline
      |> Map.put("children", children)
      |> prune_outline(0)
      |> Map.merge(%{
        "children" => [],
        "note" => @outline_cut_note,
        "omitted_children" => 0,
        "next_child_offset" => 0
      })

    {shown, _} =
      children
      |> Enum.drop(offset)
      |> Enum.map(&(&1 |> prune_outline(0) |> outline_label()))
      |> Enum.reduce_while({[], json_size(root) + 32}, fn child, {shown, used} ->
        used = used + json_size(child) + 1
        if used <= room, do: {:cont, {[child | shown], used}}, else: {:halt, {shown, used}}
      end)

    next = offset + length(shown)
    root = %{root | "children" => Enum.reverse(shown)}

    cond do
      # A page that shows no child would be returned again for its next offset.
      json_size(root) + 32 > room or (shown == [] and offset < length(children)) ->
        nil

      next >= length(children) ->
        Map.drop(root, ["omitted_children", "next_child_offset"])

      true ->
        Map.merge(root, %{
          "omitted_children" => length(children) - next,
          "next_child_offset" => next
        })
    end
  end

  defp child_offset(args) do
    case integer_arg(args, "child_offset") do
      {:ok, offset} when offset > 0 -> offset
      _ -> 0
    end
  end

  defp outline_depth(%{"children" => [_ | _] = children}),
    do: 1 + Enum.max(Enum.map(children, &outline_depth/1))

  defp outline_depth(_node), do: 0

  defp prune_outline(%{"children" => children} = node, 0),
    do: node |> Map.put("child_count", length(children)) |> outline_label()

  defp prune_outline(%{"children" => children} = node, depth),
    do: %{node | "children" => Enum.map(children, &prune_outline(&1, depth - 1))}

  defp prune_outline(node, _depth), do: node

  # A node at the outline cut: its id, kept whole so it can be fetched, and its
  # type, name and child count. Labels are kept only as clipped strings or
  # integers, so no oversized or non-scalar value can crowd the id out.
  defp outline_label(node) do
    node
    |> Map.take(["type", "name", "child_count"])
    |> Map.filter(fn {_key, value} -> is_binary(value) or is_integer(value) end)
    |> clip_strings()
    |> Map.merge(Map.take(node, ["id"]))
  end

  # A report with its counts and the findings (long strings clipped) that fit
  # in `room` bytes; `omitted_findings` counts the rest.
  defp fit_report(%{"findings" => findings} = report, room) when is_list(findings) do
    findings = Enum.map(findings, &clip_strings/1)
    base = json_size(%{report | "findings" => []}) + 32

    {shown, _} =
      Enum.reduce_while(findings, {[], base}, fn finding, {shown, used} ->
        used = used + json_size(finding) + 1
        if used <= room, do: {:cont, {[finding | shown], used}}, else: {:halt, {shown, used}}
      end)

    report = %{report | "findings" => Enum.reverse(shown)}

    # The report itself may list fewer findings than its counts.
    total =
      case report do
        %{"errors" => errors, "warnings" => warnings}
        when is_integer(errors) and is_integer(warnings) ->
          errors + warnings

        _ ->
          length(findings)
      end

    case total - length(shown) do
      0 -> report
      omitted -> Map.put(report, "omitted_findings", omitted)
    end
  end

  defp fit_report(report, _room), do: report

  @max_string_bytes 1_000

  defp clip_strings(value) when is_binary(value) and byte_size(value) > @max_string_bytes,
    do: utf8_prefix(value, @max_string_bytes) <> "…"

  defp clip_strings(%{} = map), do: Map.new(map, fn {k, v} -> {k, clip_strings(v)} end)
  defp clip_strings(list) when is_list(list), do: Enum.map(list, &clip_strings/1)
  defp clip_strings(value), do: value

  defp json_size(value), do: value |> Jason.encode!() |> byte_size()

  defp drop_unloaded_fields(item) when is_map(item) do
    Map.drop(item, ["items", "entries", "organization_name", "network_name"])
  end

  defp drop_unloaded_fields(item), do: item

  # The playlists in `items` were already authorized by the dashboard API.
  defp put_item_counts(items) do
    ids = for %{"id" => id} <- items, is_integer(id), do: id

    counts =
      if ids == [] do
        %{}
      else
        from(item in Castmill.Resources.PlaylistItem,
          where: item.playlist_id in ^ids,
          group_by: item.playlist_id,
          select: {item.playlist_id, count(item.id)}
        )
        |> Castmill.Repo.all()
        |> Map.new()
      end

    Enum.map(items, fn
      %{"id" => id} = item -> Map.put(item, "item_count", Map.get(counts, id, 0))
      item -> item
    end)
  end

  # Templates and translations are large and only needed by the players.
  # get_widget returns the full widget, including its schemas.
  defp widget_summary(widget) when is_map(widget) do
    Map.take(widget, ["id", "slug", "name", "description", "aspect_ratio"])
  end

  defp widget_summary(widget), do: widget

  defp compact_item_widget(%{"widget" => widget} = item) when is_map(widget) do
    %{item | "widget" => Map.take(widget, ["id", "slug", "name"])}
  end

  defp compact_item_widget(item), do: item

  # Results only carry text content: no tool declares an output schema, and
  # duplicating the body as structuredContent doubles the context agents use.
  defp to_result(_status, {:error, message}), do: error_result(message)

  defp to_result(status, body) when status in 200..299 do
    text =
      case body do
        nil -> Jason.encode!(%{"status" => status, "ok" => true})
        body -> encode_text(body)
      end

    %{"content" => [%{"type" => "text", "text" => text}], "isError" => false}
  end

  defp to_result(status, body) do
    detail =
      case body do
        nil -> ""
        body -> " " <> encode_text(body)
      end

    error_result("Request failed with HTTP status #{status} (#{status_hint(status)}).#{detail}")
  end

  defp error_result(message) do
    %{"content" => [%{"type" => "text", "text" => message}], "isError" => true}
  end

  defp status_hint(400), do: "bad request, check the arguments"
  defp status_hint(401), do: "not authenticated"
  # Resources of other organizations and missing ids are also reported as 403
  # so that their existence is not disclosed.
  defp status_hint(403),
    do:
      "forbidden: the resource does not exist in this organization or the agent role " <>
        "does not allow this action"

  defp status_hint(404), do: "not found"
  defp status_hint(409), do: "conflict"
  defp status_hint(413), do: "payload too large"
  defp status_hint(422), do: "validation failed"
  defp status_hint(status) when status >= 500, do: "server error"
  defp status_hint(_status), do: "error"

  @doc false
  def encode_text(body) when is_binary(body), do: truncate(body)

  @omitted "Over the result size cap: use pagination (page/page_size) or narrower queries."
  @omitted_size byte_size(Jason.encode!(@omitted))

  # Structured results are fitted under the cap before they are encoded, so
  # they are always valid JSON.
  def encode_text(body) do
    case Jason.encode(body) do
      {:ok, json} when byte_size(json) <= @max_text_length ->
        json

      {:ok, _json} ->
        {fitted, _size} = fit_json(body, json_sizes(body), @max_text_length)

        case Jason.encode!(fitted) do
          text when byte_size(text) <= @max_text_length -> text
          _ -> Jason.encode!(%{"omitted" => @omitted})
        end

      {:error, _} ->
        truncate(inspect(body))
    end
  end

  # The encoded size of `value` with the sizes of its nested values, as
  # `{size, children}`, computed bottom-up in one pass (only leaves and keys
  # are encoded) so fitting never re-encodes a subtree.
  defp json_sizes(map) when is_map(map) and not is_struct(map) do
    children = Map.new(map, fn {key, value} -> {key, json_sizes(value)} end)

    entries =
      Enum.reduce(children, 0, fn {key, {size, _}}, acc ->
        acc + json_size(to_string(key)) + 1 + size
      end)

    {entries + separators(map_size(map)), children}
  end

  defp json_sizes(list) when is_list(list) do
    children = Enum.map(list, &json_sizes/1)
    {Enum.reduce(children, 0, &(elem(&1, 0) + &2)) + separators(length(list)), children}
  end

  defp json_sizes(value), do: {json_size(value), nil}

  # Brackets and the commas between `count` entries.
  defp separators(count), do: 2 + max(count - 1, 0)

  # Shrinks the largest values first (recursively) until `value` encodes in
  # `budget` bytes: lists keep the items that fit and a note, strings a prefix,
  # and values that cannot be shrunk enough become a note. Takes the sizes
  # from json_sizes/1 and returns `{fitted, size}`, so each subtree is sized
  # once and the work stays linear in the result size.
  defp fit_json(value, {size, _}, budget) when size <= budget, do: {value, size}

  defp fit_json(map, {size, children}, budget) when is_map(children) do
    children
    |> Enum.sort_by(fn {_key, {value_size, _}} -> value_size end, :desc)
    |> Enum.reduce_while({map, size}, fn {key, {value_size, _} = sizes}, {map, total} ->
      if total <= budget do
        {:halt, {map, total}}
      else
        room = budget - (total - value_size)

        {value, fitted_size} =
          cond do
            room > @omitted_size -> fit_json(map[key], sizes, room)
            value_size > @omitted_size -> {@omitted, @omitted_size}
            true -> {map[key], value_size}
          end

        {:cont, {Map.put(map, key, value), total - value_size + fitted_size}}
      end
    end)
  end

  defp fit_json(list, {_size, children}, budget) when is_list(children) do
    room = budget - @omitted_size - 32

    {kept, used} =
      list
      |> Enum.zip(children)
      |> Enum.reduce_while({[], 2}, fn {item, {item_size, _}}, {kept, used} ->
        next = used + item_size + 1
        if next <= room, do: {:cont, {[item | kept], next}}, else: {:halt, {kept, used}}
      end)

    note = "#{length(list) - length(kept)} more items omitted. " <> @omitted
    {Enum.reverse(kept, [note]), used + json_size(note)}
  end

  # Escaping makes some strings encode longer than their bytes, so the longest
  # prefix that fits is bisected (a prefix encodes in at least its bytes).
  defp fit_json(text, _sizes, budget) when is_binary(text) do
    clip = &(utf8_prefix(text, &1) <> "…")

    fitted =
      clip.(longest_prefix(&(json_size(clip.(&1)) <= budget), 0, min(byte_size(text), budget)))

    {fitted, json_size(fitted)}
  end

  defp fit_json(_value, _sizes, _budget), do: {@omitted, @omitted_size}

  # The largest length in low..high that fits? accepts, or low.
  defp longest_prefix(_fits?, low, high) when low >= high, do: low

  defp longest_prefix(fits?, low, high) do
    mid = div(low + high + 1, 2)

    if fits?.(mid),
      do: longest_prefix(fits?, mid, high),
      else: longest_prefix(fits?, low, mid - 1)
  end

  defp truncate(text) when byte_size(text) > @max_text_length do
    utf8_prefix(text, @max_text_length) <>
      "\n[truncated, use pagination (page/page_size) or narrower queries]"
  end

  defp truncate(text), do: text

  defp utf8_prefix(text, bytes) when byte_size(text) <= bytes, do: text

  defp utf8_prefix(text, bytes) do
    case :unicode.characters_to_binary(binary_part(text, 0, bytes)) do
      {:incomplete, valid, _rest} -> valid
      {:error, valid, _rest} -> valid
      valid -> valid
    end
  end

  # ---------------------------------------------------------------------------
  # Argument helpers
  # ---------------------------------------------------------------------------

  defp org_path(agent, suffix), do: "/dashboard/organizations/#{agent.organization_id}#{suffix}"

  defp widget_path(agent, widget_id, suffix),
    do: org_path(agent, "/widgets/#{widget_id}#{suffix}")

  # A name used as a path segment (fixture or asset names), percent-encoded.
  defp segment_arg(args, key) do
    case Map.get(args, key) do
      value when is_binary(value) and value != "" ->
        {:ok, URI.encode(value, &URI.char_unreserved?/1)}

      nil ->
        {:error, "The '#{key}' argument is required."}

      _ ->
        {:error, "Invalid '#{key}'."}
    end
  end

  defp enum_arg(args, key, allowed) do
    value = Map.get(args, key)

    if value in allowed do
      {:ok, value}
    else
      {:error, "Invalid '#{key}'. Allowed values: #{Enum.join(allowed, ", ")}."}
    end
  end

  defp id_arg(args, key) do
    case Map.get(args, key) do
      id when is_integer(id) and id >= 0 ->
        {:ok, Integer.to_string(id)}

      id when is_binary(id) and id != "" ->
        if valid_segment?(id), do: {:ok, id}, else: {:error, "Invalid '#{key}'."}

      nil ->
        {:error, "The '#{key}' argument is required."}

      _ ->
        {:error, "Invalid '#{key}'."}
    end
  end

  defp optional_id_arg(args, key) do
    case Map.get(args, key) do
      nil -> {:ok, nil}
      _ -> id_arg(args, key)
    end
  end

  defp integer_arg(args, key) do
    case Map.get(args, key) do
      value when is_integer(value) ->
        {:ok, value}

      value when is_binary(value) ->
        case Integer.parse(value) do
          {int, ""} -> {:ok, int}
          _ -> {:error, "The '#{key}' argument must be an integer."}
        end

      nil ->
        {:error, "The '#{key}' argument is required."}

      _ ->
        {:error, "The '#{key}' argument must be an integer."}
    end
  end

  defp map_arg(args, key) do
    case Map.get(args, key) do
      value when is_map(value) -> {:ok, value}
      nil -> {:error, "The '#{key}' argument is required."}
      _ -> {:error, "The '#{key}' argument must be an object."}
    end
  end

  defp list_arg(args, key) do
    case Map.get(args, key) do
      nil -> {:ok, []}
      value when is_list(value) -> {:ok, value}
      _ -> {:error, "The '#{key}' argument must be an array."}
    end
  end

  # A patch must change something: a missing, null or empty list of ops would
  # only advance the draft revision.
  defp ops_arg(args) do
    case Map.get(args, "ops") do
      [_ | _] = ops -> {:ok, ops}
      _ -> {:error, "The 'ops' argument must be a non-empty array of ops."}
    end
  end

  defp optional_map_arg(args, key) do
    case Map.get(args, key) do
      nil -> {:ok, %{}}
      value when is_map(value) -> {:ok, value}
      _ -> {:error, "The '#{key}' argument must be an object."}
    end
  end

  defp method_arg(args) do
    case Map.get(args, "method", "GET") do
      method when is_binary(method) ->
        method = String.upcase(method)

        if method in @http_methods do
          {:ok, method}
        else
          invalid_method_error()
        end

      _ ->
        invalid_method_error()
    end
  end

  defp invalid_method_error do
    {:error, "Invalid 'method'. Allowed values: #{Enum.join(@http_methods, ", ")}."}
  end

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

  # ---------------------------------------------------------------------------
  # Definitions
  # ---------------------------------------------------------------------------

  defp read_only, do: %{"readOnlyHint" => true, "openWorldHint" => false}

  defp write(destructive) do
    %{"readOnlyHint" => false, "destructiveHint" => destructive, "openWorldHint" => false}
  end

  defp object(properties, required \\ []) do
    %{"type" => "object", "properties" => properties, "required" => required}
  end

  defp enum(values, description) do
    %{"type" => "string", "enum" => values, "description" => description}
  end

  defp pagination do
    %{
      "page" => %{"type" => "integer", "minimum" => 1, "description" => "Page number (1-based)"},
      "page_size" => %{
        "type" => "integer",
        "minimum" => 1,
        "maximum" => 100,
        "description" => "Items per page (max 100)"
      },
      "search" => %{"type" => "string", "description" => "Case-insensitive search by name"}
    }
  end

  @doc false
  def definitions do
    [
      %{
        "name" => "get_context",
        "title" => "Get agent context",
        "description" =>
          "Returns the agent identity, its organization, its role and the permission matrix " <>
            "(allowed actions per resource type). Call this first to know what you can do.",
        "inputSchema" => object(%{}),
        "annotations" => read_only()
      },
      %{
        "name" => "list_resources",
        "title" => "List resources",
        "description" =>
          "Lists resources of the organization (paginated). Returns {data: [...], count}. " <>
            "Devices include their online status. Playlists include 'item_count' but not their " <>
            "items, and channels do not include their entries; use get_resource and " <>
            "list_channel_entries for them.",
        "inputSchema" =>
          object(
            Map.merge(pagination(), %{
              "resource_type" => enum(@list_types, "Type of resource to list"),
              "key" => %{"type" => "string", "description" => "Field to sort by, e.g. name"},
              "direction" => enum(["ascending", "descending"], "Sort direction"),
              "filters" => %{
                "type" => "string",
                "description" => "Comma separated filters, e.g. 'online:true'"
              },
              "team_id" => %{"type" => "integer", "description" => "Only resources of a team"}
            }),
            ["resource_type"]
          ),
        "annotations" => read_only()
      },
      %{
        "name" => "get_resource",
        "title" => "Get resource",
        "description" =>
          "Gets a single media, playlist, channel or layout by id. Playlists include their " <>
            "items (each with a compact {id, slug, name} widget). Use list_resources with " <>
            "'search' to find devices and teams.",
        "inputSchema" =>
          object(
            %{"resource_type" => enum(@show_types, "Type of resource"), "id" => @id_schema},
            ["resource_type", "id"]
          ),
        "annotations" => read_only()
      },
      %{
        "name" => "create_resource",
        "title" => "Create resource",
        "description" =>
          "Creates a playlist, channel, team or layout from 'attributes', e.g. " <>
            "{\"name\": \"Lobby\"} for a playlist or {\"name\": \"Lobby\", \"timezone\": " <>
            "\"Europe/Stockholm\"} for a channel. Medias must be uploaded from the dashboard.",
        "inputSchema" =>
          object(
            %{
              "resource_type" => enum(Map.keys(@create_types), "Type of resource to create"),
              "attributes" => %{"type" => "object", "description" => "Resource attributes"}
            },
            ["resource_type", "attributes"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "update_resource",
        "title" => "Update resource",
        "description" =>
          "Updates fields of a resource, e.g. {name} of a playlist or media, " <>
            "{name, description} of a device or {name, timezone, default_playlist_id} of a channel.",
        "inputSchema" =>
          object(
            %{
              "resource_type" => enum(@update_types, "Type of resource to update"),
              "id" => @id_schema,
              "attributes" => %{"type" => "object", "description" => "Fields to update"}
            },
            ["resource_type", "id", "attributes"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "delete_resource",
        "title" => "Delete resource",
        "description" =>
          "Permanently deletes a resource. Deleting a device unregisters it. This cannot be undone.",
        "inputSchema" =>
          object(
            %{"resource_type" => enum(@delete_types, "Type of resource"), "id" => @id_schema},
            ["resource_type", "id"]
          ),
        "annotations" => write(true)
      },
      %{
        "name" => "list_widgets",
        "title" => "List widgets",
        "description" =>
          "Lists the widgets (image, video, text, web page, layouts, integrations, ...) that " <>
            "can be added to playlists. Returns a summary {id, slug, name, description, " <>
            "aspect_ratio}; use get_widget for the options and data schemas.",
        "inputSchema" => object(pagination()),
        "annotations" => read_only()
      },
      %{
        "name" => "get_widget",
        "title" => "Get widget",
        "description" => "Gets a widget, including its options and data schemas.",
        "inputSchema" => object(%{"widget_id" => @id_schema}, ["widget_id"]),
        "annotations" => read_only()
      },
      %{
        "name" => "validate_widget",
        "title" => "Validate widget",
        "description" =>
          "Checks a widget definition without saving it: template bindings, the options " <>
            "and data schemas, optional sample data and the template lint (component " <>
            "types and opts, what the engine applies, Chrome 38 CSS, switch defaults, " <>
            "animations, video decoder budget, fonts, size). Pass widget_id for an " <>
            "existing widget or an inline widget, or widget_id with draft: true for the " <>
            "draft you are authoring (validated with its active fixture's data; do this " <>
            "before publish_widget). Returns {valid, errors, warnings, findings: [{severity, " <>
            "rule, path, node_name, message_key, params, message}]} (draft findings add " <>
            "node_id); errors block saving and publishing. Rules: resource " <>
            "castmill://docs/widget-authoring.",
        "inputSchema" =>
          object(%{
            "widget_id" => @id_schema,
            "draft" => %{
              "type" => "boolean",
              "description" => "Validate the draft of widget_id instead of its published version"
            },
            "widget" => %{
              "type" => "object",
              "description" =>
                "Inline widget: {template, options_schema?, data_schema?, meta?, fonts?}",
              "properties" => %{
                "template" => %{"type" => "object"},
                "options_schema" => %{"type" => "object"},
                "data_schema" => %{"type" => "object"},
                "meta" => %{"type" => "object"},
                "fonts" => %{"type" => "array", "items" => %{"type" => "object"}}
              },
              "required" => ["template"]
            },
            "data" => %{
              "type" => "object",
              "description" => "Sample data, checked against the data schema"
            }
          }),
        "annotations" => read_only()
      },
      %{
        "name" => "list_widget_starters",
        "title" => "List widget starters",
        "description" =>
          "Lists the starting points for create_widget: {id, name, description, " <>
            "aspect_ratio}. Starters are fontScale/em templates with options, fixtures and " <>
            "translations that pass validation; prefer one over writing a template from scratch.",
        "inputSchema" => object(%{}),
        "annotations" => read_only()
      },
      %{
        "name" => "create_widget",
        "title" => "Create widget",
        "description" =>
          "Creates an unpublished organization widget with a draft, from a 'starter' (see " <>
            "list_widget_starters) or from inline draft sections (template, " <>
            "options_schema, data_schema, fonts, translations, fixtures, settings). Read " <>
            "castmill://docs/widget-authoring first: the root needs fontScale: true and " <>
            "sizes in em, and templates must play on Chrome 38 players. Returns {widget, " <>
            "revision, outline, report, designer_url}: the outline lists every node's $id " <>
            "for patch_widget_draft; a draft with report errors is saved but cannot be " <>
            "published. designer_url opens the widget in the dashboard; it does not show " <>
            "the draft as it changes yet.",
        "inputSchema" =>
          object(
            %{
              "name" => %{"type" => "string", "description" => "Widget name (made unique)"},
              "description" => %{"type" => "string"},
              "aspect_ratio" => %{"type" => "string", "description" => "e.g. 16:9"},
              "starter" => %{"type" => "string", "description" => "Starter id"},
              "template" => %{"type" => "object", "description" => "Root template node"},
              "options_schema" => %{"type" => "object"},
              "data_schema" => %{"type" => "object"},
              "fonts" => %{"type" => "array", "items" => %{"type" => "object"}},
              "translations" => %{"type" => "object"},
              "fixtures" => %{
                "type" => "array",
                "items" => %{"type" => "object"},
                "description" => "Sample data [{name, options, data}]"
              },
              "settings" => %{
                "type" => "object",
                "description" => "{description, aspect_ratio, update_interval_seconds}"
              }
            },
            ["name"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "get_widget_draft",
        "title" => "Get widget draft",
        "description" =>
          "Reads the draft of a widget you author. By default returns the compact " <>
            "outline: a tree of {id, type, name, style (summary), bindings, children} where " <>
            "id is the node's $id. Ask for 'sections' (template, schemas, options_schema, " <>
            "data_schema, translations, fonts, assets, fixtures, settings, report) or one " <>
            "node subtree with node_id (also returns node_path) instead of the whole " <>
            "template: oversized sections return their first page of entries. Read any " <>
            "value with 'pointer' (a JSON pointer into a section, e.g. " <>
            "'/options_schema/properties'), paged with child_offset. Always " <>
            "returns the current revision, the base_revision for the next write.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "sections" => %{
                "type" => "array",
                "items" => %{"type" => "string", "enum" => @draft_sections},
                "description" => "Sections to return (default [\"outline\"])"
              },
              "node_id" => %{"type" => "string", "description" => "A node $id"},
              "pointer" => %{
                "type" => "string",
                "description" =>
                  "A JSON pointer into a draft section (e.g. '/options_schema/properties/" <>
                    "title'): returns only that value, paged when over the result cap"
              },
              "child_offset" => %{
                "type" => "integer",
                "description" =>
                  "With node_id or pointer: skip this many children (entries, or bytes of " <>
                    "a string) of a " <>
                    "value too large for the result cap (the next_child_offset of the " <>
                    "previous result)"
              }
            },
            ["widget_id"]
          ),
        "annotations" => read_only()
      },
      %{
        "name" => "patch_widget_draft",
        "title" => "Patch widget draft",
        "description" =>
          "Edits a draft with JSON Patch ops (add, remove, replace, move, copy, test), " <>
            "applied atomically. Address template nodes as 'node:<$id>' or " <>
            "'node:<$id>/<pointer>' (e.g. {op: 'replace', path: 'node:k3f9a2ab/style/color', " <>
            "value: '#fff'}, {op: 'add', path: 'node:k3f9a2ab/components/-', value: {type: " <>
            "'text', name: 'title', opts: {text: {key: 'options.title'}}}}); other sections " <>
            "by pointer (/options_schema/title, /translations/en/options/title, " <>
            "/settings/aspect_ratio). Added nodes get $ids, returned as assigned_ids; never " <>
            "write $id or /assets. Size with em (the root's fontScale base) and bind values " <>
            "to options.* or data.*; add the option to options_schema (and its label to " <>
            "translations) in the same call. Pass the revision you last read as " <>
            "base_revision: concurrent edits of other nodes are rebased, but a 409 conflict " <>
            "means re-read with get_widget_draft and re-apply your ops on its revision. " <>
            "Returns {revision, assigned_ids, report, designer_url}.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "base_revision" => %{"type" => "integer", "description" => "Revision you read"},
              "ops" => %{
                "type" => "array",
                "description" => "JSON Patch ops: {op, path, value?, from?}",
                "items" => %{
                  "type" => "object",
                  "properties" => %{
                    "op" => enum(~w(add remove replace move copy test), "Operation"),
                    "path" => %{"type" => "string"},
                    "from" => %{"type" => "string"},
                    "value" => %{}
                  },
                  "required" => ["op", "path"]
                }
              }
            },
            ["widget_id", "base_revision", "ops"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "set_widget_fixture",
        "title" => "Set widget fixture",
        "description" =>
          "Creates or updates a named fixture: sample options and data the preview and " <>
            "validation use, checked against the draft's schemas. Omitted options/data are " <>
            "kept; active: true makes it the fixture previews show. Returns {revision, " <>
            "report, designer_url}.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "name" => %{"type" => "string", "description" => "Fixture name"},
              "options" => %{"type" => "object"},
              "data" => %{"type" => "object"},
              "active" => %{"type" => "boolean"}
            },
            ["widget_id", "name"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "upload_widget_asset",
        "title" => "Upload widget asset",
        "description" =>
          "Uploads an image, icon, font or stylesheet to a draft from content_base64 (with " <>
            "filename) or a public url. Caps: images 1 MB (png, jpg, webp, gif, svg), icons " <>
            "100 KB, fonts 512 KB (woff, woff2, ttf, otf), styles 50 KB; SVGs must have no " <>
            "scripts or external references. Counts toward the storage quota. Returns " <>
            "{reference, revision, report, designer_url}: use reference (e.g. " <>
            "'{{asset:images.logo}}') as an image url or font url in the template.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "category" => enum(@asset_categories, "Asset category"),
              "name" => %{
                "type" => "string",
                "description" => "Asset name (default: the file name without extension)"
              },
              "filename" => %{"type" => "string", "description" => "File name with extension"},
              "content_base64" => %{"type" => "string", "description" => "Base64 file content"},
              "url" => %{"type" => "string", "description" => "Public http(s) URL to download"}
            },
            ["widget_id", "category"]
          ),
        "annotations" => %{
          "readOnlyHint" => false,
          "destructiveHint" => false,
          "openWorldHint" => true
        }
      },
      %{
        "name" => "delete_widget_asset",
        "title" => "Delete widget asset",
        "description" =>
          "Removes an asset from a draft. Refused (409 asset_in_use) while the draft still " <>
            "references it: remove those references with patch_widget_draft first.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "category" => enum(@asset_categories, "Asset category"),
              "name" => %{"type" => "string"}
            },
            ["widget_id", "category", "name"]
          ),
        "annotations" => write(true)
      },
      %{
        "name" => "publish_widget",
        "title" => "Publish widget",
        "description" =>
          "Publishes the draft as the widget's new version, which players and playlists " <>
            "use. Call validate_widget with draft: true first and fix every error. " <>
            "base_revision must be the draft's current revision (409 conflict otherwise). " <>
            "Refused with 409 incompatible (listing the playlist items) when the version " <>
            "would break saved playlist items, e.g. a removed or newly required option. " <>
            "Returns {widget, version, revision, report, designer_url}. Publishing changes " <>
            "what screens show: confirm with the human first unless told otherwise.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "base_revision" => %{"type" => "integer", "description" => "Current revision"}
            },
            ["widget_id", "base_revision"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "clone_widget",
        "title" => "Clone widget",
        "description" =>
          "Copies any widget available to the organization (also system and network " <>
            "widgets, which cannot be edited) into a new unpublished organization widget " <>
            "you can author. Returns the same as create_widget.",
        "inputSchema" =>
          object(
            %{
              "widget_id" => @id_schema,
              "name" => %{"type" => "string", "description" => "Name of the copy"}
            },
            ["widget_id"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "discard_widget_draft",
        "title" => "Discard widget draft",
        "description" =>
          "Resets the draft to the published version, dropping unpublished changes. Fails " <>
            "for widgets that were never published. Returns {revision, report, designer_url}.",
        "inputSchema" => object(%{"widget_id" => @id_schema}, ["widget_id"]),
        "annotations" => write(true)
      },
      %{
        "name" => "get_designer_state",
        "title" => "Get designer state",
        "description" =>
          "Returns who has the widget open in the dashboard designer and what they see: " <>
            "{revision, sessions: [{user_id, name, view: {selected (node $id), fixture, " <>
            "shape, size, time}}], designer_url}. Use it to resolve 'this' or 'the selected " <>
            "element' in a human's request.",
        "inputSchema" => object(%{"widget_id" => @id_schema}, ["widget_id"]),
        "annotations" => read_only()
      },
      %{
        "name" => "add_playlist_item",
        "title" => "Add playlist item",
        "description" =>
          "Adds a widget instance to a playlist. 'options' must follow the widget options " <>
            "schema (see get_widget). The item is inserted after 'prev_item_id', or at the " <>
            "beginning of the playlist when omitted.",
        "inputSchema" =>
          object(
            %{
              "playlist_id" => @id_schema,
              "widget_id" => @id_schema,
              "duration" => %{
                "type" => "integer",
                "minimum" => 0,
                "description" => "Duration in milliseconds"
              },
              "offset" => %{
                "type" => "integer",
                "description" => "Start offset in milliseconds (default 0)"
              },
              "options" => %{"type" => "object", "description" => "Widget options"},
              "prev_item_id" => @id_schema
            },
            ["playlist_id", "widget_id", "duration"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "update_playlist_item",
        "title" => "Update playlist item",
        "description" =>
          "Updates playlist item attributes: duration, offset or transition. 'transition' " <>
            "({type, duration}) overrides the playlist transition into this item from the " <>
            "previous one; null uses the playlist's settings.transition again.",
        "inputSchema" =>
          object(
            %{
              "playlist_id" => @id_schema,
              "item_id" => @id_schema,
              "attributes" => %{"type" => "object", "description" => "Item attributes"}
            },
            ["playlist_id", "item_id", "attributes"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "update_playlist_item_config",
        "title" => "Update playlist item widget config",
        "description" =>
          "Updates the widget options and/or data of a playlist item. Each of 'options' and " <>
            "'data' replaces the stored value as a whole (send the complete object); an " <>
            "omitted field keeps its current value.",
        "inputSchema" =>
          object(
            %{
              "playlist_id" => @id_schema,
              "item_id" => @id_schema,
              "options" => %{"type" => "object", "description" => "Widget options"},
              "data" => %{"type" => "object", "description" => "Widget data"}
            },
            ["playlist_id", "item_id"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "move_playlist_item",
        "title" => "Move playlist item",
        "description" =>
          "Moves an item right after the item 'target_id'. Omit 'target_id' (or use null) to " <>
            "move it to the beginning of the playlist. To move it to the end, use the id of " <>
            "the last item as 'target_id'.",
        "inputSchema" =>
          object(
            %{
              "playlist_id" => @id_schema,
              "item_id" => @id_schema,
              "target_id" => %{
                "oneOf" => [%{"type" => "integer"}, %{"type" => "string"}, %{"type" => "null"}]
              }
            },
            ["playlist_id", "item_id"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "remove_playlist_item",
        "title" => "Remove playlist item",
        "description" => "Removes an item from a playlist.",
        "inputSchema" =>
          object(%{"playlist_id" => @id_schema, "item_id" => @id_schema}, [
            "playlist_id",
            "item_id"
          ]),
        "annotations" => write(true)
      },
      %{
        "name" => "list_channel_entries",
        "title" => "List channel schedule entries",
        "description" =>
          "Lists the scheduled playlist entries of a channel. Dates are Unix timestamps in " <>
            "milliseconds.",
        "inputSchema" =>
          object(
            %{
              "channel_id" => @id_schema,
              "start_date" => %{"type" => "integer", "description" => "From (ms)"},
              "end_date" => %{"type" => "integer", "description" => "To (ms)"}
            },
            ["channel_id"]
          ),
        "annotations" => read_only()
      },
      %{
        "name" => "add_channel_entry",
        "title" => "Schedule playlist in channel",
        "description" =>
          "Schedules a playlist in a channel between 'start' and 'end' (Unix timestamps in " <>
            "milliseconds, within the same week in the channel timezone). Use " <>
            "'repeat_weekly_until' (YYYY-MM-DD) to repeat it every week.",
        "inputSchema" =>
          object(
            %{
              "channel_id" => @id_schema,
              "playlist_id" => @id_schema,
              "start" => %{"type" => "integer"},
              "end" => %{"type" => "integer"},
              "repeat_weekly_until" => %{"type" => "string", "format" => "date"}
            },
            ["channel_id", "playlist_id", "start", "end"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "delete_channel_entry",
        "title" => "Delete channel schedule entry",
        "description" => "Deletes a scheduled entry from a channel.",
        "inputSchema" =>
          object(%{"channel_id" => @id_schema, "entry_id" => @id_schema}, [
            "channel_id",
            "entry_id"
          ]),
        "annotations" => write(true)
      },
      %{
        "name" => "list_device_channels",
        "title" => "List device channels",
        "description" => "Lists the channels assigned to a device.",
        "inputSchema" => object(%{"device_id" => @id_schema}, ["device_id"]),
        "annotations" => read_only()
      },
      %{
        "name" => "add_device_channel",
        "title" => "Assign channel to device",
        "description" => "Assigns a channel to a device so that the device plays it.",
        "inputSchema" =>
          object(%{"device_id" => @id_schema, "channel_id" => @id_schema}, [
            "device_id",
            "channel_id"
          ]),
        "annotations" => write(false)
      },
      %{
        "name" => "remove_device_channel",
        "title" => "Remove channel from device",
        "description" => "Removes a channel from a device.",
        "inputSchema" =>
          object(%{"device_id" => @id_schema, "channel_id" => @id_schema}, [
            "device_id",
            "channel_id"
          ]),
        "annotations" => write(true)
      },
      %{
        "name" => "send_device_command",
        "title" => "Send device command",
        "description" =>
          "Sends a maintenance command to a device (e.g. refresh, restart_app). Commands " <>
            "affect what is shown on screen; use them only when needed.",
        "inputSchema" =>
          object(
            %{"device_id" => @id_schema, "command" => enum(@device_commands, "Command")},
            ["device_id", "command"]
          ),
        "annotations" => write(true)
      },
      %{
        "name" => "list_automations",
        "title" => "List automations",
        "description" =>
          "Lists the automations of the organization: rules of the form 'when <event> then " <>
            "<action>' (phase 1: clock source, interrupt action), with assignments, " <>
            "next_firing and capability warnings. Returns {data: [...], count}.",
        "inputSchema" => object(pagination()),
        "annotations" => read_only()
      },
      %{
        "name" => "get_automation",
        "title" => "Get automation",
        "description" => "Fetches one automation with its rules and assignments.",
        "inputSchema" => object(%{"automation_id" => @id_schema}, ["automation_id"]),
        "annotations" => read_only()
      },
      %{
        "name" => "create_automation",
        "title" => "Create automation",
        "description" =>
          "Creates an automation. attributes: {name, enabled, rules}. A rule is " <>
            "{when: {source: 'clock', condition: 'at', config: {schedule: {type: 'hourly', " <>
            "minute: 8} | {type: 'interval', every_minutes: 15} | {type: 'times', times: " <>
            "['08:00']} | {type: 'once', date: 'YYYY-MM-DD', time: 'HH:MM'}, weekdays?: [1..7], " <>
            "window?: {start, end}, dates?: {start, end}, timezone?}}, then: {action: " <>
            "'interrupt', config: {playlist_id, start: 'immediately' | 'after_current_item', " <>
            "max_wait_seconds, plays, priority: 'normal' | 'high'}}, cooldown_seconds}.",
        "inputSchema" =>
          object(
            %{
              "attributes" => %{
                "type" => "object",
                "description" => "Automation attributes: name, enabled, rules"
              }
            },
            ["attributes"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "update_automation",
        "title" => "Update automation",
        "description" =>
          "Updates an automation (name, enabled and/or the full ordered rules list). " <>
            "Assigned devices are notified.",
        "inputSchema" =>
          object(
            %{
              "automation_id" => @id_schema,
              "attributes" => %{
                "type" => "object",
                "description" => "Attributes to change: name, enabled, rules"
              }
            },
            ["automation_id", "attributes"]
          ),
        "annotations" => write(false)
      },
      %{
        "name" => "assign_automation",
        "title" => "Assign automation",
        "description" =>
          "Replaces the devices and channels an automation is assigned to (order matters). " <>
            "Devices also run the automations of the channels they play.",
        "inputSchema" =>
          object(
            %{
              "automation_id" => @id_schema,
              "devices" => %{
                "type" => "array",
                "items" => %{"type" => "string"},
                "description" => "Device ids"
              },
              "channels" => %{
                "type" => "array",
                "items" => %{"type" => "integer"},
                "description" => "Channel ids"
              }
            },
            ["automation_id"]
          ),
        "annotations" => write(true)
      },
      %{
        "name" => "delete_automation",
        "title" => "Delete automation",
        "description" => "Deletes an automation. Assigned devices stop running it.",
        "inputSchema" => object(%{"automation_id" => @id_schema}, ["automation_id"]),
        "annotations" => write(true)
      },
      %{
        "name" => "api_request",
        "title" => "Castmill API request",
        "description" =>
          "Calls any Castmill dashboard API endpoint with the agent permissions, for " <>
            "operations not covered by the other tools (tags, teams, usage, device events, " <>
            "telemetry, schedules, ...). 'path' is relative to the agent organization, e.g. " <>
            "'/tags', '/usage', '/teams/1/members'; device and widget config endpoints start " <>
            "with '/devices/' or '/widget-configs/'. See the castmill://docs/agent-guide " <>
            "resource for the endpoint catalog.",
        "inputSchema" =>
          object(
            %{
              "method" => enum(@http_methods, "HTTP method (default GET)"),
              "path" => %{"type" => "string", "description" => "API path, e.g. /tags"},
              "query" => %{"type" => "object", "description" => "Query string parameters"},
              "body" => %{"type" => "object", "description" => "JSON body"}
            },
            ["path"]
          ),
        "annotations" => %{"readOnlyHint" => false, "openWorldHint" => false}
      }
    ]
  end
end
