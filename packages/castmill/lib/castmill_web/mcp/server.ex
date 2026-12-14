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
    do: value |> url_value() |> elem(0) |> redact_urls(false)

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

  # Every URL-like token in a logged copy (arguments, path and error) is
  # replaced whole by `[URL]`, host included: its userinfo, query or fragment
  # may hold passwords, presigned signatures or OAuth tokens, and replacing
  # the whole token is a guarantee that is easy to check. Detection errs on
  # over-redacting, in one linear pass (no regex backtracking over unbounded
  # input):
  #
  #   * Tokens are found in a copy of the text without C0 control characters
  #     (browsers drop tabs and newlines anywhere in a URL, even inside the
  #     scheme) nor their JSON escapes (`\t`, `\u0000`, ...), as error texts
  #     may hold JSON, and mapped back to the original text.
  #   * A token starts at a special scheme (http, https, ws, wss, ftp, file)
  #     followed by any number of slashes or backslashes, even none, or at a
  #     run of two or more of them, with or without a scheme (`//host`).
  #   * It runs to the next space. A password may hold spaces, so if an `@`
  #     comes before the next `//` (backslashes, raw or JSON-escaped, do not
  #     count), the token runs through the LAST such `@` and then to the
  #     next space. A start with nothing after it (`a // b`) is no token.
  #   * In clipped error texts (`clipped?`) the end of a token before a clip
  #     mark (`…` or `[truncated`) may have been cut, so it runs to the end
  #     of the text.
  #   * A string argument that is a whole URL (ignoring control characters
  #     and surrounding whitespace) is replaced whole, spaces included.
  #
  # Each URL start gets its own token, and overlapping tokens are joined, so
  # a token that swallows the next start cannot cut that one's userinfo
  # apart. A token is also joined to a later URL start that comes before
  # the first `@` after the token's end, as that `@` may end a password
  # holding a space and then a `//`. Starts, `@`s, `//`s and spaces are each walked once in order, so
  # the scan is linear.
  @special_scheme "(?:https?|wss?|ftp|file):"
  @url_start ~r/^(?:#{@special_scheme}|(?:[a-z][a-z0-9+.-]{0,31}:)?[\/\\]{2})/i
  @url_prefix ~r/(?:#{@special_scheme}[\/\\]*+|(?:[a-z][a-z0-9+.-]{0,31}:)?[\/\\]{2,}+)/i
  @url_placeholder "[URL]"

  # C0 controls, and their JSON escapes. Escaped backslashes are matched too
  # (and kept) so an escape is only read at an escape boundary.
  @url_noise ~r/[\x00-\x1f]|\\(?:[\\bfnrt]|u00[01][0-9a-fA-F])/

  # The logged form of a string argument, and for a whole URL the parts that
  # error texts may echo on their own (userinfo, query and fragment).
  defp url_value(value) do
    url = ~r/[\x00-\x1f]/ |> Regex.replace(value, "") |> String.trim()

    if Regex.match?(@url_start, url),
      do: {@url_placeholder, url_parts(url)},
      else: {value, []}
  end

  defp url_parts(url) do
    [{_, prefix_len}] = Regex.run(@url_prefix, url, return: :index)
    rest = binary_part(url, prefix_len, byte_size(url) - prefix_len)

    {userinfo, location} =
      case rest |> :binary.matches("@") |> List.last() do
        nil -> {"", rest}
        {at, _} -> {binary_part(rest, 0, at), binary_part(rest, at + 1, byte_size(rest) - at - 1)}
      end

    tail =
      case :binary.match(location, ["?", "#"]) do
        :nomatch ->
          []

        {pos, _} ->
          location |> binary_part(pos + 1, byte_size(location) - pos - 1) |> String.split("#")
      end

    Enum.reject([userinfo | tail], &(&1 == ""))
  end

  @doc false
  def redact_urls(text, clipped? \\ true), do: text |> url_spans(clipped?) |> splice(text)

  # `{{from, len}, "[URL]"}` for each URL token in `text`, found in its
  # normalised copy and mapped back to `text`.
  defp url_spans(text, clipped?) do
    {kept, shifts, last, _removed} =
      for [{pos, len}] <- Regex.scan(@url_noise, text, return: :index),
          noise = binary_part(text, pos, len),
          noise != "\\\\",
          reduce: {[], [], 0, 0} do
        {kept, shifts, last, removed} ->
          kept = [kept, binary_part(text, last, pos - last)]
          {kept, [{pos - removed, removed + len} | shifts], pos + len, removed + len}
      end

    normalised = IO.iodata_to_binary([kept, binary_part(text, last, byte_size(text) - last)])
    size = byte_size(normalised)
    positions = &for({pos, _} <- :binary.matches(normalised, &1), do: pos)
    clip = if clipped?, do: positions.(["…", "[truncated"]) |> List.last(), else: nil

    starts =
      for [{pos, len}] <- Regex.scan(@url_prefix, normalised, return: :index),
          do: {pos, pos + len}

    ats = positions.("@")
    marks = {ats, positions.("//"), positions.(" "), nil, ats}

    {tokens, _marks} = Enum.flat_map_reduce(starts, marks, &url_token(&1, &2, size))

    {spans, _} =
      tokens
      |> merge_tokens(clip, size, [])
      |> Enum.map_reduce({Enum.reverse(shifts), 0}, fn {pos, stop}, {shifts, removed} ->
        {shifts, from} = removed_before(shifts, pos, removed)
        {shifts, to} = removed_before(shifts, stop - 1, from)
        {{{pos + from, stop - pos + to - from}, @url_placeholder}, {shifts, to}}
      end)

    spans
  end

  # `{start, stop, next_at}` of the token at a URL start, independent of the
  # others (`merge_tokens/4` joins them). `marks` holds the sorted positions
  # of `@`s, `//`s and spaces, which only move forward as starts do, the last
  # `@` before the current reach, and the `@`s from the furthest stop yet:
  # `next_at` is the first of them, the end of the token's userinfo if its
  # password holds a space and then a `//`.
  defp url_token({start, authority}, {ats, pairs, spaces, last_at, later_ats}, size) do
    pairs = Enum.drop_while(pairs, &(&1 < authority))
    reach = List.first(pairs, size)

    {ats, last_at} =
      case last_at do
        {^reach, _} ->
          {ats, last_at}

        _ ->
          {before, ats} =
            ats |> Enum.drop_while(&(&1 < authority)) |> Enum.split_while(&(&1 < reach))

          {ats, {reach, List.last(before)}}
      end

    from =
      case last_at do
        {_, at} when is_integer(at) and at >= authority -> at + 1
        _ -> authority
      end

    spaces = Enum.drop_while(spaces, &(&1 < from))
    stop = List.first(spaces, size)
    # Only the prefix, with no `@` after it: no token.
    later_ats = Enum.drop_while(later_ats, &(&1 < stop))
    tokens = if stop == authority, do: [], else: [{start, stop, List.first(later_ats)}]
    {tokens, {ats, pairs, spaces, last_at, later_ats}}
  end

  # Joins overlapping or adjacent tokens (sorted by start), and a token with
  # a later URL start before its `next_at`, as that start's `@` may end its
  # userinfo; a token before the clip mark runs to the end of the text.
  defp merge_tokens([], _clip, _size, merged),
    do: merged |> Enum.reverse() |> Enum.map(fn {from, to, _} -> {from, to} end)

  defp merge_tokens([{start, _, _} | _], clip, size, merged)
       when is_integer(clip) and start < clip,
       do: merge_tokens([], clip, size, [{start, size, nil} | merged])

  defp merge_tokens([{start, stop, next_at} | tokens], clip, size, [{from, to, at} | merged])
       when start <= to or (is_integer(at) and start < at),
       do: merge_tokens(tokens, clip, size, [{from, max(to, stop), next_at} | merged])

  defp merge_tokens([token | tokens], clip, size, merged),
    do: merge_tokens(tokens, clip, size, [token | merged])

  # Bytes removed from the text before normalised position `pos`; `shifts`
  # lists `{normalised position, bytes removed up to there}` in order.
  defp removed_before([{at, removed} | rest], pos, _) when at <= pos,
    do: removed_before(rest, pos, removed)

  defp removed_before(shifts, _pos, removed), do: {shifts, removed}

  # Replaces sorted, non-overlapping runs `{{from, len}, replacement}`.
  defp splice(runs, text) do
    {parts, last} =
      Enum.map_reduce(runs, 0, fn {{from, len}, replacement}, last ->
        {[binary_part(text, last, from - last), replacement], from + len}
      end)

    IO.iodata_to_binary([parts, binary_part(text, last, byte_size(text) - last)])
  end

  # Values and URLs are both found in the original text, in one scan each
  # (an Aho-Corasick automaton for all values, see `value_spans/2`), so many
  # values do not each rescan a large error. Overlapping matches (of two
  # values, a value with itself, or a value and a URL) drop the whole
  # overlapping run, so no replacement can cut another apart and leave part
  # of a secret behind.
  @doc false
  def redact_text(values, text) do
    urls = url_spans(text, true)
    found = for span <- value_spans(values, text), do: {span, "[REDACTED]"}

    (urls ++ found)
    |> Enum.sort()
    |> Enum.reduce([], fn
      {{pos, len}, _}, [{{from, run_len}, _} | rest] when pos < from + run_len ->
        [{{from, max(from + run_len, pos + len) - from}, "[REDACTED]"} | rest]

      run, runs ->
        [run | runs]
    end)
    |> Enum.reverse()
    |> splice(text)
  end

  # `:binary.matches/2` returns only non-overlapping matches, which would
  # leave the visible part of a value overlapping another. Instead an
  # Aho-Corasick automaton over the values' bytes finds, in one pass, the
  # longest value ending at each text position; their union is the union of
  # all matches. Error texts may echo a value escaped (JSON-encoded, or
  # inspected when not encodable), so its escaped forms are matched too, in
  # the same pass.
  #
  # Result fitting may clip a value, leaving only its start before a clip
  # mark (`…` or `[truncated`). The automaton's state before each mark is the
  # longest text ending there that starts some value, so that text is
  # dropped too. Only the first `byte_size(text)` bytes of a value (or of
  # an escaped form) can occur in the text, so only they are escaped and
  # added: a huge argument adds no work for a short text.
  defp value_spans(values, text) do
    size = byte_size(text)

    {goto, ends, depths, _next} =
      values
      |> Enum.flat_map(&[&1 | &1 |> utf8_head(size + 3) |> escaped_forms()])
      |> Enum.map(&binary_part(&1, 0, min(byte_size(&1), size)))
      |> Enum.uniq()
      |> Enum.reduce({%{}, %{}, %{0 => 0}, 1}, fn value, {goto, ends, depths, next} ->
        {state, goto, depths, next} =
          for <<byte <- value>>, reduce: {0, goto, depths, next} do
            {state, goto, depths, next} ->
              case goto do
                %{{^state, ^byte} => child} ->
                  {child, goto, depths, next}

                _ ->
                  depths = Map.put(depths, next, depths[state] + 1)
                  {next, Map.put(goto, {state, byte}, next), depths, next + 1}
              end
          end

        {goto, Map.put(ends, state, byte_size(value)), depths, next}
      end)

    children = Enum.group_by(goto, fn {{state, _}, _} -> state end, fn {{_, b}, c} -> {b, c} end)
    roots = for {_byte, child} <- Map.get(children, 0, []), do: {child, 0}
    automaton = links(roots, {goto, %{0 => 0}, %{0 => 0}}, children, ends)

    clips = for {pos, _} <- :binary.matches(text, ["…", "\n[truncated"]), do: pos

    {spans, _state, _pos, _clips} =
      for <<byte <- text>>, reduce: {[], 0, 0, clips} do
        {spans, state, pos, clips} ->
          {spans, clips} = clipped_prefix(spans, clips, pos, depths[state])
          state = step(automaton, state, byte)

          case automaton do
            {_, _, %{^state => 0}} -> {spans, state, pos + 1, clips}
            {_, _, %{^state => len}} -> {[{pos + 1 - len, len} | spans], state, pos + 1, clips}
          end
      end

    spans
  end

  # The start of a value just before a clip mark at `pos` (`depth` bytes).
  defp clipped_prefix(spans, [pos | clips], pos, depth) when depth > 0,
    do: {[{pos - depth, depth} | spans], clips}

  defp clipped_prefix(spans, [pos | clips], pos, _depth), do: {spans, clips}
  defp clipped_prefix(spans, clips, _pos, _depth), do: {spans, clips}

  # The first `bytes` bytes of a value, without a character they cut (an
  # escaped form of it is then the start of the escaped value's).
  defp utf8_head(value, bytes) when byte_size(value) <= bytes, do: value

  defp utf8_head(value, bytes) do
    head = binary_part(value, 0, bytes)

    Enum.find_value(0..3, head, fn cut ->
      prefix = binary_part(head, 0, bytes - cut)
      if String.valid?(prefix), do: prefix
    end)
  end

  # A value as it appears inside a JSON string or an inspected one (without
  # the surrounding quotes).
  defp escaped_forms(value) do
    json =
      case Jason.encode(value) do
        {:ok, json} -> [unquote_string(json)]
        {:error, _} -> []
      end

    [unquote_string(inspect(value, limit: :infinity, printable_limit: :infinity)) | json]
  end

  defp unquote_string(<<?", rest::binary>>) when byte_size(rest) > 0,
    do: binary_part(rest, 0, byte_size(rest) - 1)

  defp unquote_string(other), do: other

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
