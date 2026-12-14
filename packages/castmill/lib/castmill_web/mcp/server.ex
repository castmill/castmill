defmodule CastmillWeb.MCP.Server do
  @moduledoc """
  Model Context Protocol (MCP) server for Castmill.

  Implements the JSON-RPC 2.0 message handling of the MCP specification
  (https://modelcontextprotocol.io) for the Streamable HTTP transport in
  stateless JSON-response mode. The transport is handled by
  `CastmillWeb.MCPController`.

  Supported methods: `initialize`, `ping`, `tools/list`, `tools/call`,
  `resources/list`, `resources/read`, `resources/templates/list`,
  `prompts/list`, `prompts/get` and the `notifications/*` notifications.
  """

  require Logger

  alias Castmill.Agents
  alias Castmill.Widgets.TemplateLint
  alias CastmillWeb.MCP.{Prompts, Tools}

  @supported_versions ["2025-06-18", "2025-03-26", "2024-11-05"]
  @latest_version "2025-06-18"

  @guide_path Path.expand("../../../priv/mcp/agent-guide.md", __DIR__)
  @external_resource @guide_path
  @guide File.read!(@guide_path)
  @guide_uri "castmill://docs/agent-guide"

  @authoring_path Path.expand("../../../priv/mcp/widget-authoring.md", __DIR__)
  @external_resource @authoring_path
  @authoring_intro File.read!(@authoring_path)
  @authoring_uri "castmill://docs/widget-authoring"

  # A widget draft's outline, read with the get_widget_draft tool.
  @draft_uri_template "castmill://widgets/{id}/draft"
  @draft_uri ~r"\Acastmill://widgets/([A-Za-z0-9_-]+)/draft\z"

  @max_logged_arguments_bytes 8_000

  # JSON-RPC error codes
  @parse_error -32700
  @invalid_request -32600
  @method_not_found -32601
  @invalid_params -32602

  @doc "Protocol versions supported by the server."
  def supported_versions, do: @supported_versions

  @doc "The agent guide served as an MCP resource."
  def guide, do: @guide

  @doc """
  The widget authoring guide served as an MCP resource: the engine summary plus the
  lint rule table, generated from the rules shared with the player.
  """
  def widget_authoring, do: @authoring_intro <> "\n" <> TemplateLint.rules_markdown()

  @doc """
  Handles a decoded JSON-RPC message (or batch).

  `ctx` must contain the authenticated `:agent` and may contain the
  originating `:conn`.

  Returns the response to send (a map, a list for batches) or `nil` when the
  message(s) did not require a response (notifications and responses).
  """
  def handle(messages, ctx) when is_list(messages) do
    if messages == [] do
      error_response(nil, @invalid_request, "Invalid Request: empty batch")
    else
      messages
      |> Enum.map(&handle(&1, ctx))
      |> Enum.reject(&is_nil/1)
      |> case do
        [] -> nil
        responses -> responses
      end
    end
  end

  def handle(%{"jsonrpc" => "2.0", "method" => method} = message, ctx) when is_binary(method) do
    params = Map.get(message, "params") || %{}

    case Map.fetch(message, "id") do
      # Notifications do not get a response
      :error ->
        handle_notification(method, params, ctx)
        nil

      {:ok, id} when is_binary(id) or is_integer(id) ->
        if is_map(params) do
          id |> dispatch(method, params, ctx) |> to_response(id)
        else
          error_response(id, @invalid_params, "Invalid params")
        end

      {:ok, _id} ->
        error_response(nil, @invalid_request, "Invalid Request: invalid id")
    end
  end

  # Responses sent by the client (we never send requests) are ignored.
  def handle(%{"jsonrpc" => "2.0", "id" => _} = message, _ctx)
      when is_map_key(message, "result") or is_map_key(message, "error") do
    nil
  end

  def handle(message, _ctx) when is_map(message) do
    id = Map.get(message, "id")
    id = if is_binary(id) or is_integer(id), do: id, else: nil
    error_response(id, @invalid_request, "Invalid Request")
  end

  def handle(_message, _ctx), do: error_response(nil, @parse_error, "Parse error")

  defp handle_notification(_method, _params, _ctx), do: :ok

  defp dispatch(_id, "initialize", params, _ctx) do
    requested = Map.get(params, "protocolVersion")
    version = if requested in @supported_versions, do: requested, else: @latest_version

    {:ok,
     %{
       "protocolVersion" => version,
       "capabilities" => %{
         "tools" => %{"listChanged" => false},
         "resources" => %{"listChanged" => false, "subscribe" => false},
         "prompts" => %{"listChanged" => false}
       },
       "serverInfo" => %{
         "name" => "castmill",
         "title" => "Castmill Digital Signage",
         "version" => server_version()
       },
       "instructions" => instructions()
     }}
  end

  defp dispatch(_id, "ping", _params, _ctx), do: {:ok, %{}}

  defp dispatch(_id, "tools/list", _params, ctx),
    do: {:ok, %{"tools" => Tools.list(ctx[:agent])}}

  defp dispatch(_id, "tools/call", %{"name" => name} = params, ctx) when is_binary(name) do
    args = Map.get(params, "arguments") || %{}

    if is_map(args) do
      call_tool(name, args, ctx)
    else
      {:error, @invalid_params, "Tool arguments must be an object"}
    end
  end

  defp dispatch(_id, "tools/call", _params, _ctx) do
    {:error, @invalid_params, "Missing tool name"}
  end

  defp dispatch(_id, "resources/list", _params, _ctx) do
    {:ok,
     %{
       "resources" => [
         %{
           "uri" => @guide_uri,
           "name" => "agent-guide",
           "title" => "Castmill agent guide",
           "description" =>
             "How Castmill works, recommended workflows and the API endpoint catalog.",
           "mimeType" => "text/markdown"
         },
         %{
           "uri" => @authoring_uri,
           "name" => "widget-authoring",
           "title" => "Castmill widget authoring",
           "description" =>
             "Template components, bindings, units, old-player constraints and the " <>
               "rules validate_widget checks.",
           "mimeType" => "text/markdown"
         }
       ]
     }}
  end

  defp dispatch(_id, "resources/read", %{"uri" => @guide_uri}, _ctx) do
    {:ok,
     %{
       "contents" => [
         %{"uri" => @guide_uri, "mimeType" => "text/markdown", "text" => @guide}
       ]
     }}
  end

  defp dispatch(_id, "resources/read", %{"uri" => @authoring_uri}, _ctx) do
    {:ok,
     %{
       "contents" => [
         %{"uri" => @authoring_uri, "mimeType" => "text/markdown", "text" => widget_authoring()}
       ]
     }}
  end

  defp dispatch(_id, "resources/read", %{"uri" => uri}, ctx) when is_binary(uri) do
    case Regex.run(@draft_uri, uri) do
      [_, widget_id] -> read_draft(uri, widget_id, ctx)
      nil -> {:error, -32002, "Resource not found"}
    end
  end

  defp dispatch(_id, "resources/read", _params, _ctx) do
    {:error, -32002, "Resource not found"}
  end

  defp dispatch(_id, "resources/templates/list", _params, ctx) do
    templates =
      if Tools.available?(ctx[:agent], "get_widget_draft") do
        [
          %{
            "uriTemplate" => @draft_uri_template,
            "name" => "widget-draft",
            "title" => "Widget draft",
            "description" =>
              "The outline and revision of a widget draft you author (get_widget_draft).",
            "mimeType" => "application/json"
          }
        ]
      else
        []
      end

    {:ok, %{"resourceTemplates" => templates}}
  end

  defp dispatch(_id, "prompts/list", _params, ctx),
    do: {:ok, %{"prompts" => Prompts.list(ctx[:agent])}}

  defp dispatch(_id, "prompts/get", %{"name" => name} = params, ctx) when is_binary(name) do
    args = Map.get(params, "arguments") || %{}

    case is_map(args) && Prompts.get(ctx[:agent], name, args) do
      {:ok, result} -> {:ok, result}
      {:error, message} -> {:error, @invalid_params, message}
      false -> {:error, @invalid_params, "Prompt arguments must be an object"}
    end
  end

  defp dispatch(_id, "prompts/get", _params, _ctx),
    do: {:error, @invalid_params, "Missing prompt name"}

  defp dispatch(_id, method, _params, _ctx) do
    {:error, @method_not_found, "Method not found: #{method}"}
  end

  # Reads go through the tool, so they are authorized, shaped and logged like it.
  defp read_draft(uri, widget_id, ctx) do
    case call_tool("get_widget_draft", %{"widget_id" => widget_id}, ctx) do
      {:ok, %{"isError" => false, "content" => [%{"text" => text}]}} ->
        {:ok,
         %{"contents" => [%{"uri" => uri, "mimeType" => "application/json", "text" => text}]}}

      {:ok, %{"content" => [%{"text" => text}]}} ->
        {:error, -32002, text}
    end
  end

  defp call_tool(name, args, ctx) do
    started_at = System.monotonic_time(:millisecond)

    case Tools.call(name, args, ctx) do
      {:ok, result, log} ->
        log_action(ctx, name, args, result, log, System.monotonic_time(:millisecond) - started_at)
        {:ok, result}

      {:error, :unknown_tool} ->
        {:error, @invalid_params, "Unknown tool: #{name}"}
    end
  end

  defp log_action(ctx, name, args, result, log, duration_ms) do
    is_error = Map.get(result, "isError", false)

    attrs = %{
      tool: name,
      arguments: loggable_arguments(args),
      method: log.method,
      path: loggable_path(log.path),
      http_status: log.http_status,
      status: if(is_error, do: "error", else: "success"),
      error: if(is_error, do: error_text(result, args)),
      duration_ms: duration_ms,
      ip: client_ip(ctx[:conn])
    }

    case Agents.log_action(ctx.agent, attrs) do
      {:ok, _} ->
        :ok

      {:error, reason} ->
        Logger.error("Could not log agent action #{name}: #{inspect(reason)}")
    end
  end

  @doc false
  def loggable_arguments(args) do
    case args |> redact() |> Jason.encode() do
      {:ok, json} when byte_size(json) <= @max_logged_arguments_bytes ->
        redact(args)

      {:ok, json} ->
        %{
          "_truncated" => true,
          "preview" => String.slice(json, 0, 1_000)
        }

      {:error, _} ->
        %{"_unserializable" => true}
    end
  end

  # Argument values whose keys may hold secrets (e.g. widget integration
  # credentials sent through `api_request`) are never stored in the log. URLs
  # in string keys are redacted like values; keys that collapse to the same
  # text get a numeric suffix so no entry is lost. The next free suffix is
  # tracked per key, so many colliding keys take linear work.
  defp redact(map) when is_map(map) do
    {redacted, _next_suffix} =
      map
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.reduce({%{}, %{}}, fn {key, value}, {acc, next_suffix} ->
        value = if sensitive_key?(key), do: "[REDACTED]", else: redact(value)
        key = redact(key)
        {unique, n} = unique_key(acc, key, Map.get(next_suffix, key, 1))
        {Map.put(acc, unique, value), Map.put(next_suffix, key, n + 1)}
      end)

    redacted
  end

  defp redact(list) when is_list(list), do: Enum.map(list, &redact/1)

  defp redact(value) when is_binary(value),
    do: value |> url_value() |> elem(0) |> redact_url_parts(false)

  defp redact(value), do: value

  defp unique_key(map, key, n) do
    candidate = if n == 1, do: key, else: "#{key} (#{n})"
    if Map.has_key?(map, candidate), do: unique_key(map, key, n + 1), else: {candidate, n}
  end

  defp sensitive_key?(key) do
    Regex.match?(
      ~r/credential|password|secret|token|api_?key|authorization|private_?key/i,
      to_string(key)
    )
  end

  # Path segments are built from arguments (percent-encoded), so they are
  # decoded and go through the same `redact/1` as the logged arguments.
  defp loggable_path(path) when is_binary(path) do
    path
    |> String.split("/")
    |> Enum.map_join("/", fn segment ->
      decoded = URI.decode(segment)
      redacted = redact(decoded)
      if redacted == decoded, do: segment, else: URI.encode(redacted, &URI.char_unreserved?/1)
    end)
  rescue
    ArgumentError -> redact(path)
  end

  defp loggable_path(path), do: path

  defp error_text(%{"content" => [%{"text" => text} | _]}, args),
    do: args |> sensitive_values() |> redact_text(text) |> String.slice(0, 2_000)

  defp error_text(_, _args), do: nil

  defp sensitive_values(map) when is_map(map) do
    Enum.flat_map(map, fn {key, value} ->
      sensitive_values(key) ++
        if sensitive_key?(key), do: value_strings(value), else: sensitive_values(value)
    end)
  end

  defp sensitive_values(list) when is_list(list), do: Enum.flat_map(list, &sensitive_values/1)

  defp sensitive_values(value) when is_binary(value) do
    {_redacted, parts} = url_value(value)
    if redact(value) == value, do: parts, else: [value | parts]
  end

  defp sensitive_values(_), do: []

  defp value_strings(value) when is_binary(value) and value != "", do: [value]
  defp value_strings(value) when is_number(value), do: [to_string(value)]

  defp value_strings(value) when is_map(value),
    do: Enum.flat_map(value, fn {_key, v} -> value_strings(v) end)

  defp value_strings(value) when is_list(value), do: Enum.flat_map(value, &value_strings/1)
  defp value_strings(_), do: []

  # URLs anywhere in a string (an asset to download, a URL embedded in text)
  # can carry secrets in their userinfo, query string or fragment, such as
  # passwords, presigned signatures or OAuth implicit-flow tokens: all three
  # are dropped from every URL found. Error texts may hold URLs clipped by
  # result fitting (`clipped?`), whose authority without a terminator may
  # have been cut inside its userinfo, so it is dropped whole.
  #
  # Detection follows how browsers parse URLs, and errs on over-redacting:
  #
  #   * URLs are found in a copy of the text without ASCII tabs and newlines,
  #     which browsers drop anywhere in a URL (even inside the scheme), nor
  #     their JSON escapes (`\t`, `\n`, `\r`), as error texts may hold JSON.
  #     Matches are mapped back to the original text, and a URL with
  #     something to redact is replaced by its redacted, normalised form.
  #   * After a special scheme (http, https, ws, wss, ftp, file) browsers read
  #     an authority after any number of slashes, even none, so such a scheme
  #     always starts a URL; so does any run of two or more slashes, with or
  #     without a scheme (`//host/x`). Browsers read a backslash as a slash.
  #   * The authority runs to the next slash, backslash, `?`, `#` or
  #     whitespace, and everything in it up to its last `@` is userinfo.
  #     Where whitespace ends it but an `@` follows before the next URL
  #     start (a password with spaces in prose), everything up to the last
  #     such `@` is taken as userinfo instead, even if that over-redacts.
  #     A special scheme with an `@` within 32 characters after it, and no
  #     slash between (`ws:x@`, `profile: x@`), does not end that reach, as
  #     a userinfo never holds a slash; the bound keeps the scan linear.
  #     Tabs and newlines are dropped before the scan, so this can reach
  #     past a line end.
  #     Browsers accept quotes in userinfo, so a quote (raw or JSON-escaped
  #     as `\"`) does not end it. No URL starts inside an authority, so a
  #     scheme in a password cannot cut it apart.
  #   * A `//` or another scheme in a URL's path (comma-separated URLs,
  #     adjacent Markdown links) starts a new URL, so each is redacted on its
  #     own; one in the query or fragment is dropped with it.
  #   * The query and fragment run to whitespace: a quote does not end them,
  #     so a quoted secret in them is dropped too.
  #
  # Matches never overlap; the possessive quantifiers and the bounded
  # lookahead keep each scan a single linear pass.
  @special_scheme "(?:https?|wss?|ftp|file):"
  @url_start ~r/^(?:#{@special_scheme}|(?:[a-z][a-z0-9+.-]{0,31}:)?[\/\\]{2})/i
  @next_url "[\\/\\\\]{2}|[a-z][a-z0-9+.-]{0,31}:[\\/\\\\]{2}|#{@special_scheme}"
  @url_in_text ~r/
    (?:#{@special_scheme}[\/\\]*+|(?:[a-z][a-z0-9+.-]{0,31}:)?[\/\\]{2,}+)
    ((?:\\"|[^\/\\?\#\s])*+\s
      (?:(?:(?!#{@next_url})[^@])*+(?:#{@special_scheme}[^\/\\?\#@]{0,32}+)?@)++)?
    (?:\\"|[^\/\\?\#\s])*+
    (?:(?!#{@next_url})(?:\\.|[^\s"\\?\#]))*+
    (?:\?(?:\\.|[^\s\\\#])*+)?
    (?:\#(?:\\.|[^\s\\])*+)?
  /ix

  # Tabs and newlines, and their JSON escapes. Escaped backslashes are
  # matched too (and kept) so an escape is only read at an escape boundary.
  @url_noise ~r/[\t\n\r]|\\[\\tnr]/

  # An argument that is a whole URL (after the whitespace browsers strip
  # around and drop inside one) is split as a single URL, with the same rules
  # as the text scan, so its userinfo, query and fragment are dropped
  # whole even where that scan would stop early (e.g. at a space in a
  # password). Returns the redacted value and the dropped parts, which error
  # texts may echo.
  defp url_value(value) do
    url = ~r/[\t\n\r]/ |> Regex.replace(value, "") |> String.trim()

    with true <- Regex.match?(@url_start, url),
         {_prefix, authority, _path, query, fragment} = split_url(url),
         [_host | userinfo] <- authority |> String.split("@") |> Enum.reverse(),
         userinfo = userinfo |> Enum.reverse() |> Enum.join("@"),
         parts when parts != [] <-
           Enum.reject([userinfo, trim_lead(query), trim_lead(fragment)], &(&1 == "")) do
      {redact_url(url, false), parts}
    else
      _ -> {value, []}
    end
  end

  defp trim_lead(""), do: ""
  defp trim_lead(<<_separator, rest::binary>>), do: rest

  @doc false
  def redact_url_parts(text, clipped? \\ true) do
    for({span, url} <- url_spans(text), do: {span, {:url, url}}) |> splice(text, clipped?)
  end

  # `{{from, len}, url}` for each URL in `text`, found in its normalised copy:
  # `from` and `len` locate it in `text` and `url` is its normalised form.
  defp url_spans(text) do
    {kept, shifts, last, _removed} =
      for [{pos, len}] <- Regex.scan(@url_noise, text, return: :index),
          len == 1 or binary_part(text, pos + 1, 1) != "\\",
          reduce: {[], [], 0, 0} do
        {kept, shifts, last, removed} ->
          kept = [kept, binary_part(text, last, pos - last)]
          {kept, [{pos - removed, removed + len} | shifts], pos + len, removed + len}
      end

    normalised = IO.iodata_to_binary([kept, binary_part(text, last, byte_size(text) - last)])

    {spans, _} =
      for [{pos, len} | userinfo] <- Regex.scan(@url_in_text, normalised, return: :index),
          reduce: {[], {Enum.reverse(shifts), 0}} do
        {spans, {shifts, removed}} ->
          {shifts, from} = removed_before(shifts, pos, removed)
          {shifts, to} = removed_before(shifts, pos + len - 1, from)
          url = binary_part(normalised, pos, len)

          # Userinfo with whitespace is cut down to its final `@`, which
          # `redact_url/2` then drops with the rest of the userinfo.
          url =
            case userinfo do
              [{at, size}] when size > 0 ->
                binary_part(url, 0, at - pos) <>
                  binary_part(url, at - pos + size - 1, len - (at - pos) - size + 1)

              _ ->
                url
            end

          {[{{pos + from, len + to - from}, url} | spans], {shifts, to}}
      end

    Enum.reverse(spans)
  end

  # Bytes removed from the text before normalised position `pos`; `shifts`
  # lists `{normalised position, bytes removed up to there}` in order.
  defp removed_before([{at, removed} | rest], pos, _) when at <= pos,
    do: removed_before(rest, pos, removed)

  defp removed_before(shifts, _pos, removed), do: {shifts, removed}

  # Replaces sorted, non-overlapping runs in `text`: a URL by its redacted
  # form (the original text if there is nothing to redact), anything else by
  # `[REDACTED]`.
  defp splice(runs, text, clipped?) do
    {parts, last} =
      Enum.map_reduce(runs, 0, fn {{from, len}, kind}, last ->
        original = binary_part(text, from, len)

        run =
          case kind do
            {:url, url} -> if (r = redact_url(url, clipped?)) == url, do: original, else: r
            :value -> "[REDACTED]"
          end

        {[binary_part(text, last, from - last), run], from + len}
      end)

    IO.iodata_to_binary([parts, binary_part(text, last, byte_size(text) - last)])
  end

  defp redact_url(url, clipped?) do
    {prefix, authority, path, query, fragment} = split_url(url)

    authority =
      if clipped? and path <> query <> fragment == "" and authority != "",
        do: "[REDACTED]",
        else: authority |> String.split("@") |> List.last()

    query = if query != "", do: "?[REDACTED]", else: ""
    fragment = if byte_size(fragment) > 1, do: "#[REDACTED]", else: fragment
    prefix <> authority <> path <> query <> fragment
  end

  # `{scheme and slashes, authority, path, query, fragment}`; the query and
  # fragment keep their leading `?` and `#`.
  defp split_url(url) do
    [_, prefix, rest] = Regex.run(~r/^((?:[a-z][a-z0-9+.-]*:)?[\/\\]*)(.*)$/is, url)
    [_, authority, tail] = Regex.run(~r/^((?:\\"|[^\/\\?#])*+)(.*)$/s, rest)
    {path, tail} = split_at_any(tail, ["?", "#"])
    {query, fragment} = split_at_any(tail, ["#"])
    {prefix, authority, path, query, fragment}
  end

  defp split_at_any(string, separators) do
    case :binary.match(string, separators) do
      {pos, _} -> {binary_part(string, 0, pos), binary_part(string, pos, byte_size(string) - pos)}
      :nomatch -> {string, ""}
    end
  end

  # Values and URLs are both found in the original text, in one scan each
  # (an Aho-Corasick automaton for all values, see `value_spans/2`), so many
  # values do not each rescan a large error. Overlapping matches (of two
  # values, a value with itself, or a value and a URL) drop the whole
  # overlapping run, so no replacement can cut another apart and leave part
  # of a secret behind.
  @doc false
  def redact_text(values, text) do
    urls = for {span, url} <- url_spans(text), do: {span, {:url, url}}
    found = for span <- value_spans(values, text), do: {span, :value}

    (urls ++ found)
    |> Enum.sort()
    |> Enum.reduce([], fn
      {{pos, len}, _kind}, [{{from, run_len}, _} | rest] when pos < from + run_len ->
        [{{from, max(from + run_len, pos + len) - from}, :value} | rest]

      run, runs ->
        [run | runs]
    end)
    |> Enum.reverse()
    |> splice(text, true)
  end

  # `:binary.matches/2` returns only non-overlapping matches, which would
  # leave the visible part of a value overlapping another. Instead an
  # Aho-Corasick automaton over the values' bytes finds, in one pass, the
  # longest value ending at each text position; their union is the union of
  # all matches. Values longer than the text cannot occur in it and are left
  # out, so a huge argument does not build a huge automaton for a short text.
  defp value_spans(values, text) do
    {goto, ends, _next} =
      values
      |> Enum.filter(&(byte_size(&1) <= byte_size(text)))
      |> Enum.uniq()
      |> Enum.reduce({%{}, %{}, 1}, fn value, {goto, ends, next} ->
        {state, goto, next} =
          for <<byte <- value>>, reduce: {0, goto, next} do
            {state, goto, next} ->
              case goto do
                %{{^state, ^byte} => child} -> {child, goto, next}
                _ -> {next, Map.put(goto, {state, byte}, next), next + 1}
              end
          end

        {goto, Map.put(ends, state, byte_size(value)), next}
      end)

    children = Enum.group_by(goto, fn {{state, _}, _} -> state end, fn {{_, b}, c} -> {b, c} end)
    roots = for {_byte, child} <- Map.get(children, 0, []), do: {child, 0}
    automaton = links(roots, {goto, %{0 => 0}, %{0 => 0}}, children, ends)

    {spans, _state, _pos} =
      for <<byte <- text>>, reduce: {[], 0, 0} do
        {spans, state, pos} ->
          state = step(automaton, state, byte)

          case automaton do
            {_, _, %{^state => 0}} -> {spans, state, pos + 1}
            {_, _, %{^state => len}} -> {[{pos + 1 - len, len} | spans], state, pos + 1}
          end
      end

    spans
  end

  # Breadth-first, so each state's failure link (its longest proper suffix
  # that is a trie state) is set before its children's.
  defp links([], automaton, _children, _ends), do: automaton

  defp links(level, {goto, fail, longest}, children, ends) do
    {fail, longest} =
      Enum.reduce(level, {fail, longest}, fn {state, to}, {fail, longest} ->
        {Map.put(fail, state, to), Map.put(longest, state, ends[state] || longest[to])}
      end)

    automaton = {goto, fail, longest}

    next =
      for {state, _} <- level,
          {byte, child} <- Map.get(children, state, []),
          do: {child, step(automaton, fail[state], byte)}

    links(next, automaton, children, ends)
  end

  defp step({goto, fail, _} = automaton, state, byte) do
    case goto do
      %{{^state, ^byte} => next} -> next
      _ when state == 0 -> 0
      _ -> step(automaton, fail[state], byte)
    end
  end

  defp client_ip(%Plug.Conn{} = conn), do: Utils.RemoteIp.get(conn)
  defp client_ip(_), do: nil

  defp to_response({:ok, result}, id), do: %{"jsonrpc" => "2.0", "id" => id, "result" => result}

  defp to_response({:error, code, message}, id), do: error_response(id, code, message)

  defp error_response(id, code, message) do
    %{"jsonrpc" => "2.0", "id" => id, "error" => %{"code" => code, "message" => message}}
  end

  defp server_version do
    case Application.spec(:castmill, :vsn) do
      nil -> "0.0.0"
      vsn -> to_string(vsn)
    end
  end

  defp instructions do
    """
    You are connected to Castmill, a digital signage platform, as an AI agent that is a \
    member of one organization. You can do what a user with your role can do in the \
    Castmill dashboard, and every action you perform is logged and visible to the \
    organization administrators.

    Start by calling `get_context` to learn your organization, role and permissions. Read \
    the `#{@guide_uri}` resource for the domain model, recommended workflows and the API \
    endpoint catalog. Typical flow: medias -> playlists (widget items) -> channels \
    (schedule playlists) -> devices (assign channels). To design widgets, use the \
    `design_widget` prompt or read `#{@authoring_uri}`. Ask for confirmation before \
    destructive actions (deleting resources, device commands) unless explicitly told \
    otherwise.
    """
  end
end
