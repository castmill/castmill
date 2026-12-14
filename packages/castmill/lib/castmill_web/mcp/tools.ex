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

  defp transform(_name, _status, body, _ctx), do: body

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

  defp encode_text(body) when is_binary(body), do: truncate(body)

  defp encode_text(body) do
    case Jason.encode(body) do
      {:ok, json} -> truncate(json)
      {:error, _} -> truncate(inspect(body))
    end
  end

  defp truncate(text) when byte_size(text) > @max_text_length do
    prefix =
      case :unicode.characters_to_binary(binary_part(text, 0, @max_text_length)) do
        {:incomplete, valid, _rest} -> valid
        {:error, valid, _rest} -> valid
        valid -> valid
      end

    prefix <> "\n[truncated, use pagination (page/page_size) or narrower queries]"
  end

  defp truncate(text), do: text

  # ---------------------------------------------------------------------------
  # Argument helpers
  # ---------------------------------------------------------------------------

  defp org_path(agent, suffix), do: "/dashboard/organizations/#{agent.organization_id}#{suffix}"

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
            "existing widget or an inline widget. Returns {valid, errors, warnings, " <>
            "findings: [{severity, rule, path, node_name, message_key, params, message}]}; " <>
            "errors block saving. Rules: resource castmill://docs/widget-authoring.",
        "inputSchema" =>
          object(%{
            "widget_id" => @id_schema,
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
