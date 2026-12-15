defmodule Castmill.Widgets.TemplateLint do
  @moduledoc """
  Lints a widget definition (`template`, `fonts`, `data_schema`) against what the
  template engine actually renders and what Chrome 38 / old WebOS players support.
  See `agents/systems/WIDGET-TEMPLATE-LINT.md`.

  The rules are data: `packages/player/src/widgets/template/lint/rules.json`, shared
  with the TypeScript mirror (`@castmill/player/lint`). Both implementations must give
  the same report for `packages/player/tests/fixtures/template-lint-cases.json`, so
  keep the traversal order (sorted map keys, children by index) and the per-node rule
  order identical.

  A finding is `%{severity: :error | :warning, rule, path, node_name, message_key,
  params}`, where `path` is a JSON pointer into the widget (e.g.
  `/template/components/0/style/gap`). Errors are what breaks rendering; warnings are
  what degrades it or is ignored.
  """

  alias Castmill.Widgets.TemplateBindings

  @rules_path Path.expand(
                "../../../../player/src/widgets/template/lint/rules.json",
                __DIR__
              )
  @external_resource @rules_path
  @table @rules_path |> File.read!() |> Jason.decode!()

  @components @table["components"]
  @node_keys @table["nodeKeys"]
  @root_keys @table["rootKeys"]
  @rules @table["rules"]
  @css_rules @table["css"]
             |> Enum.sort_by(&elem(&1, 0))
             |> Enum.map(fn {id, rule} ->
               values =
                 for %{"name" => name, "pattern" => pattern} = value <- rule["values"] || [],
                     do: {name, pattern, value["properties"]}

               {id, rule["properties"] || [], values, rule["fontScaleOnly"] == true}
             end)
  @generic_fonts @table["genericFontFamilies"]
  @animation_properties @table["animationProperties"]
  # The keys every plain object has (`Object.prototype`): `Model.get` reads them.
  @inherited_keys @table["inheritedKeys"]
  @max_template_bytes @table["limits"]["templateBytes"]
  @max_template_depth @table["limits"]["templateDepth"]
  @css_candidates @table["limits"]["cssCandidates"]
  @rendered_bytes @table["limits"]["renderedBytes"]
  @rendering_cost @table["limits"]["renderingCost"]
  @css_window @table["limits"]["cssWindow"]
  @css_break @table["cssBreak"]
  @render_budget {__MODULE__, :render_budget}
  @outcome_budget {__MODULE__, :outcome_budget}
  @listed {__MODULE__, :listed}
  # The outcomes only known on the player (`outcomes`).
  @unknowns [:unknown, :inherited]
  @too_complex {__MODULE__, :too_complex}
  # The css findings rendered from bindings or found in style maps read from list elements,
  # which give way past the render budget.
  @bound_css {__MODULE__, :bound_css}
  @video_decoders @table["limits"]["videoDecoders"]
  # Whole numbers below this print alike in both implementations.
  @exact_numbers @table["limits"]["exactNumbers"]
  # Video counts stop here: more than the decoders.
  @many_videos @video_decoders + 1
  @active_page_size @table["activePageSize"]
  # A value only known on the player: css patterns never read it as a token.
  @unknown @table["opaque"]
  # The date formatter's field tokens, longest first (`formatDate`).
  @date_tokens @table["dateTokens"]
  # A map that is not a binding prints as this (`String({})`).
  @object "[object Object]"
  # What a non-empty list that prints "" renders (`[""]`, `[nil]`, `[[]]`):
  # `resolveListBinding` keeps it as a result, so its separator shows.
  @kept "\u{FDD1}"
  # JavaScript's `trim` and `\s`.
  @space "[\\x{9}-\\x{d} \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}]"
  @key_states ~w(missing empty value)
  # The formatters that rewrite a known text (`formatted`).
  @rewrites ~w(upper lower capitalize trim truncate)

  @doc "The shared rule table (the decoded rules.json)."
  def table, do: @table

  @doc """
  Whether a template is nested deeper than players check (`template-depth`). Checks that
  walk a template run after this one, so a deeper template costs work linear in its size.
  """
  def too_deep?(template), do: json_depth(template) > @max_template_depth

  @doc """
  Lints a widget: a map (string or atom keys) or a `Castmill.Widgets.Widget`.

  Options:
    * `:data` - sample data; its keys count as bound data keys (see `unbound-data-key`).
  """
  def check(widget, opts \\ []) do
    widget = normalize(widget)
    template = widget["template"]
    font_scale = is_map(template) and template["fontScale"] == true
    depth = json_depth(template)

    {findings, data_keys} =
      cond do
        # The player's checks recurse once per level: a deeper template is not checked.
        depth > @max_template_depth ->
          limit = %{"depth" => depth, "limit" => @max_template_depth}
          {[finding("template-depth", "/template", nil, limit)], []}

        is_map(template) ->
          check_template(template, font_scale)

        true ->
          {[finding("unknown-type", "/template", nil, %{"type" => nil})], []}
      end

    Enum.reverse(findings) ++
      unbound_data_keys(Enum.reverse(data_keys), widget["data_schema"], opts[:data]) ++
      template_size(template) ++ fonts(widget["fonts"])
  end

  defp check_template(template, font_scale) do
    ctx = %{
      conditioned: false,
      video_rule: nil,
      videos: video_counts(template),
      font_scale: font_scale,
      root: true,
      css: css_rules(),
      css_tokens: css_tokens()
    }

    Process.put(@render_budget, @rendered_bytes)
    Process.put(@outcome_budget, @rendered_bytes)
    Process.put(@bound_css, MapSet.new())

    try do
      {findings, data_keys} = walk(template, "/template", ctx, {[], []})

      # An overflowing list is the cause to fix first: report it alone.
      findings =
        if Enum.any?(findings, &(&1.rule == "video-in-list")),
          do: Enum.reject(findings, &(&1.rule == "too-many-videos")),
          else: findings

      # Past the render budget the css checks of bindings and of style maps read from list
      # elements are incomplete: only their findings give way. Property names and
      # binding-free values elsewhere are checked in full.
      if Process.get(@too_complex) do
        limit =
          finding("bindings-too-complex", "/template", nil, %{"limit" => @rendered_bytes})

        bound = Process.get(@bound_css)
        {Enum.reject(findings, &MapSet.member?(bound, &1)) ++ [limit], data_keys}
      else
        {findings, data_keys}
      end
    after
      Process.delete(@render_budget)
      Process.delete(@outcome_budget)
      Process.delete(@listed)
      Process.delete(@too_complex)
      Process.delete(@bound_css)
    end
  end

  @doc """
  Markdown for the rule table: components, rules and CSS bans. Generated from
  rules.json, so the agent docs (`castmill://docs/widget-authoring`) cannot drift.
  """
  def rules_markdown do
    components =
      for {type, spec} <- Enum.sort(@components) do
        if replacement = spec["deprecated"] do
          "| `#{type}` | deprecated alias of `#{replacement}` | | | |"
        else
          "| `#{type}` | #{code_list(spec["opts"])} | #{spec["children"] && "`#{spec["children"]}`"} " <>
            "| #{yes_no(spec["styles"])} | #{yes_no(spec["animations"])} |"
        end
      end

    rules =
      for {id, rule} <- Enum.sort_by(@rules, fn {id, r} -> {r["severity"], r["category"], id} end) do
        "| `#{id}` | #{rule["severity"]} | #{rule["category"]} | #{rule["message"]} |"
      end

    css =
      for {id, properties, values, font_scale_only} <- @css_rules do
        scope = if font_scale_only, do: " (with `fontScale` only)", else: ""
        features = code_list(properties ++ Enum.map(values, &value_feature/1))
        "- `#{id}`#{scope}: #{features}"
      end

    Enum.join(
      [
        "## Components",
        "",
        "| type | opts | children | `$styles` | animations |",
        "| --- | --- | --- | --- | --- |"
        | components
      ] ++
        [
          "",
          "## Lint rules",
          "",
          "`{param}` placeholders are filled in each finding's `params`.",
          "",
          "| rule | severity | category | message |",
          "| --- | --- | --- | --- |"
          | rules
        ] ++
        [
          "",
          "## CSS that old players reject or ignore",
          "",
          "A property ending in `*` stands for every property with that prefix. Values are " <>
            "checked as the text they render, including concatenated binding parts; " <>
            "`url(...)` and quoted strings are not read as CSS.",
          ""
          | css
        ] ++
        [
          "",
          "Animated properties: #{code_list(@animation_properties)}.",
          "",
          "Template size limit: #{@max_template_bytes} bytes of JSON.",
          ""
        ],
      "\n"
    )
  end

  defp value_feature({name, _pattern, nil}), do: name

  defp value_feature({name, _pattern, properties}),
    do: "#{name} (in #{Enum.join(properties, ", ")})"

  defp code_list(items), do: Enum.map_join(items || [], ", ", &"`#{&1}`")
  defp yes_no(true), do: "yes"
  defp yes_no(_), do: "no"

  @doc "The error findings of `check/2`."
  def errors(widget, opts \\ []),
    do: widget |> check(opts) |> Enum.filter(&(&1.severity == :error))

  @doc "The warning findings of `check/2`."
  def warnings(widget, opts \\ []),
    do: widget |> check(opts) |> Enum.filter(&(&1.severity == :warning))

  @doc "An English description of a finding: `path: message`."
  def describe(%{path: path} = finding), do: "#{path}: #{message(finding)}"

  @doc "The English message of a finding, with its params filled in."
  def message(%{rule: rule, params: params}) do
    Regex.replace(~r/\{(\w+)\}/, @rules[rule]["message"], fn whole, name ->
      case Map.fetch(params, name) do
        {:ok, value} -> param_text(value)
        :error -> whole
      end
    end)
  end

  defp param_text(nil), do: "null"
  defp param_text(value) when is_binary(value), do: value
  # Params echo template values, which can be any JSON (e.g. an object as `type`).
  defp param_text(value) when is_map(value) or is_list(value), do: Jason.encode!(value)
  defp param_text(value), do: to_string(value)

  defp normalize(%{__struct__: _} = widget), do: widget |> Map.from_struct() |> normalize()

  defp normalize(widget) when is_map(widget),
    do: Map.new(widget, fn {key, value} -> {to_string(key), value} end)

  # --- nodes --------------------------------------------------------------------

  defp walk(node, path, ctx, acc) do
    type = node["type"]

    case @components[type] do
      nil ->
        add(acc, finding("unknown-type", path, node, %{"type" => type}))

      %{"deprecated" => replacement} ->
        acc
        |> add(
          finding("deprecated-type", path, node, %{"type" => type, "replacement" => replacement})
        )
        |> lint_node(node, type, @components[replacement], path, ctx)

      spec ->
        lint_node(acc, node, type, spec, path, ctx)
    end
  end

  defp lint_node(acc, node, type, spec, path, ctx) do
    acc
    |> unknown_keys(node, type, spec, path, ctx)
    |> opts(node, type, spec, path)
    |> styles(node, type, spec, path)
    |> filters(node, spec, path)
    |> css(node, spec, path, ctx)
    |> bindings(node, spec, path)
    |> animations(node, type, spec, path, ctx)
    |> video(node, spec, path, ctx)
    |> children(node, type, spec, path, ctx)
  end

  defp unknown_keys(acc, node, type, spec, path, ctx) do
    allowed = @node_keys ++ (spec["keys"] || []) ++ if(ctx.root, do: @root_keys, else: [])

    for key <- sorted_keys(node), key not in allowed, reduce: acc do
      acc ->
        add(acc, finding("unknown-key", join(path, key), node, %{"key" => key, "type" => type}))
    end
  end

  defp opts(acc, node, type, spec, path) do
    case node["opts"] do
      opts when is_map(opts) ->
        acc =
          for key <- sorted_keys(opts), key not in spec["opts"], reduce: acc do
            acc ->
              add(
                acc,
                finding("unknown-opt", join(path, ["opts", key]), node, %{
                  "opt" => key,
                  "type" => type
                })
              )
          end

        types = spec["optTypes"] || %{}

        acc =
          for opt <- sorted_keys(types),
              Map.has_key?(opts, opt),
              not shadowed_opt?(spec, opts, opt),
              at <- opt_type_errors(opts[opt], types[opt]),
              reduce: acc do
            acc ->
              add(
                acc,
                finding("opt-type", join(path, ["opts", opt | at]), node, %{
                  "opt" => opt,
                  "type" => type,
                  "expected" => types[opt]
                })
              )
          end

        case opts["autofit"] do
          %{"minSize" => _} when type == "text" ->
            add(
              acc,
              finding("autofit-min-size", join(path, ["opts", "autofit", "minSize"]), node)
            )

          _ ->
            acc
        end

      _ ->
        if spec["requiresOpts"],
          do: add(acc, finding("missing-opts", join(path, "opts"), node, %{"type" => type})),
          else: acc
    end
  end

  # The paths (relative to the opt) where a literal opt is not what the player
  # reads as `expected`: [[]] for the opt itself, [[i]] for its entry i. Unset
  # or a binding always passes; `array of <type>s` also requires each literal
  # entry to be a <type>, since the entries of a literal array do not resolve
  # bindings.
  defp opt_type_errors(nil, _expected), do: []

  defp opt_type_errors(value, expected) do
    entry =
      case Regex.run(~r/^array of (.+)s$/, expected) do
        [_, type] -> type
        nil -> nil
      end

    cond do
      is_map(value) and binding_kind(value) != nil ->
        []

      typeof(value) != if(entry, do: "array", else: expected) ->
        [[]]

      entry ->
        for {item, i} <- Enum.with_index(value), typeof(item) != entry, do: [i]

      true ->
        []
    end
  end

  # JavaScript's `typeof` of a decoded JSON value, with arrays as "array".
  defp typeof(nil), do: "null"
  defp typeof(value) when is_list(value), do: "array"
  defp typeof(value) when is_binary(value), do: "string"
  defp typeof(value) when is_number(value), do: "number"
  defp typeof(value) when is_boolean(value), do: "boolean"
  defp typeof(_value), do: "object"

  defp styles(acc, node, type, spec, path) do
    supported = spec["styles"] == true

    case node do
      %{"$styles" => _} when not supported ->
        add(acc, finding("styles-ignored", join(path, "$styles"), node, %{"type" => type}))

      %{"$styles" => entries} when is_list(entries) ->
        entries
        |> Enum.with_index()
        |> Enum.reduce(acc, fn {entry, i}, acc ->
          if valid_styles_entry?(entry),
            do: acc,
            else: add(acc, finding("styles-shape", join(path, ["$styles", i]), node))
        end)

      %{"$styles" => _} ->
        add(acc, finding("styles-shape", join(path, "$styles"), node))

      _ ->
        acc
    end
  end

  defp valid_styles_entry?(%{"style" => style} = entry) when is_map(style),
    do: not Map.has_key?(entry, "filter") or is_map(entry["filter"])

  defp valid_styles_entry?(_entry), do: false

  # The `filter` maps of the node and of its valid `$styles` entries, with their paths.
  defp filter_maps(node, spec, path) do
    own = if is_map(node["filter"]), do: [{join(path, "filter"), node["filter"]}], else: []

    own ++
      for {entry, i} <- styles_entries(node, spec),
          is_map(entry["filter"]),
          do: {join(path, ["$styles", i, "filter"]), entry["filter"]}
  end

  defp styles_entries(node, spec) do
    supported = spec["styles"] == true

    case node["$styles"] do
      entries when is_list(entries) and supported ->
        entries |> Enum.with_index() |> Enum.filter(fn {e, _} -> valid_styles_entry?(e) end)

      _ ->
        []
    end
  end

  defp filters(acc, node, spec, path) do
    for {filter_path, filter} <- filter_maps(node, spec, path),
        key <- sorted_keys(filter),
        reduce: acc do
      acc ->
        acc = data_key(acc, key, join(filter_path, key))

        if scalar?(filter[key]),
          do: acc,
          else: add(acc, finding("filter-value", join(filter_path, key), node, %{"key" => key}))
    end
  end

  defp scalar?(value),
    do: is_binary(value) or is_number(value) or is_boolean(value) or is_nil(value)

  defp style_maps(node, spec, path) do
    own = if is_map(node["style"]), do: [{join(path, "style"), node["style"]}], else: []

    own ++
      for {entry, i} <- styles_entries(node, spec),
          do: {join(path, ["$styles", i, "style"]), entry["style"]}
  end

  # The literals a value can resolve to (`resolveOption`), with their paths; see
  # `outcomes`.
  defp reachable_literals(value, path, walked, elements \\ nil),
    do:
      for(
        {v, _at, _w} = found <- outcomes(value, path, walked, elements),
        v not in @unknowns,
        do: found
      )

  # What a value can resolve to (`resolveOption`), with their paths: the value itself
  # unless it is a binding, else what its switch cases, cond branches and reachable first
  # entries (`resolved_children`) can resolve to, and what a key binding reads
  # (`element_reads`), plus :unknown for anything else: data, or what a binding resolves
  # to besides its literals (such as `undefined`; see `beyond_children`), which may be
  # empty and which a `$` key may fail to read (a list, concat or fmt builds an array or
  # a string, so it reaches no literal map), or :inherited when that is never empty. `walked`: `binding` checks the bindings in
  # the value as non-data; a key's `default` it never walks. `elements`: what a list
  # `item` resolves against, nil when the list elements are data (or outside an item).
  defp outcomes(value, path, walked, elements \\ nil) do
    case if(is_map(value), do: binding_kind(value)) do
      nil -> reach([{value, path, walked}])
      "key" -> reach(element_reads(value, path, elements))
      "list" -> reach([{:unknown, path, walked}])
      _kind -> listed(value, path, walked, elements)
    end
  end

  # What a binding outside list items lists is kept for this check, by `walked` and path
  # (with the value it listed), so `reachable_entries` and `resolved_children` list each
  # nested binding once however deep it is. Each sentinel is listed once, so nested
  # switches, conds and firsts do not pile up one per level.
  defp listed(value, path, walked, nil) do
    case Process.get(@listed, %{}) do
      %{{^walked, ^path} => {listed, found}} when listed === value ->
        found

      _ ->
        found = binding_outcomes(value, path, walked, nil)
        # Read again: listing the children kept theirs.
        Process.put(@listed, Map.put(Process.get(@listed, %{}), {walked, path}, {value, found}))
        found
    end
  end

  defp listed(value, path, walked, elements),
    do: binding_outcomes(value, path, walked, elements)

  defp binding_outcomes(value, path, walked, elements) do
    children = resolved_children(value, path, walked, elements)
    beyond = beyond_children(value, children)
    sentinels = if beyond, do: [beyond], else: []

    {found, _sentinels} =
      for {_, _, found} <- children, {v, _, _} = outcome <- found, reduce: {[], sentinels} do
        {found, sentinels} ->
          cond do
            v not in @unknowns -> {[outcome | found], sentinels}
            v in sentinels -> {found, sentinels}
            true -> {[outcome | found], [v | sentinels]}
          end
      end

    found = Enum.reverse(found)
    reach(if beyond, do: [{beyond, path, walked} | found], else: found)
  end

  # What a binding may resolve to besides what its children resolve to, if anything:
  # `undefined` (:unknown) from a `first` only when its last reached entry may be empty,
  # from a switch without a `default` case and from a cond without both `then` and `else`;
  # else (:inherited, never empty) a value a switch with a `default` reads by a label
  # every object inherits (`in` reads `Object.prototype`); anything (:unknown) from other
  # kinds.
  defp beyond_children(value, children) do
    case {binding_kind(value), value} do
      {"first", _} ->
        if children == [] or may_be_empty?(children |> List.last() |> elem(2)),
          do: :unknown

      {"switch", %{"switch" => %{"cases" => %{"default" => _}}}} ->
        :inherited

      {"cond", %{"cond" => %{"then" => _, "else" => _}}} ->
        nil

      _ ->
        :unknown
    end
  end

  # Listing outcomes costs one unit of a budget of `renderedBytes` per check for each
  # outcome a value lists and each value a key step reads, so their work is bounded
  # however often switch cases, cond branches or first entries read the same list
  # elements. Past it no opt item entry reads list elements (`opt_item_entries`) and the
  # template is `bindings-too-complex`.
  defp reach(found) do
    case Process.get(@outcome_budget) do
      :unbounded ->
        found

      budget ->
        # Spent even past the budget, as in the player, so once it runs out every later
        # listing stops at its first outcome.
        left = budget - length(found)
        Process.put(@outcome_budget, left)
        if left < 0, do: throw(@too_complex)
        found
    end
  end

  # The children a binding resolves to as they are (`child_bindings`), with their paths and
  # what each can resolve to (`outcomes`); of a `first`, only the entries up to one that
  # cannot be empty, as `resolveFirstBinding` never reads past it. Each child's outcomes
  # are enumerated once and also tell whether it can be empty, so nested bindings cost
  # work linear in their size.
  defp resolved_children(value, path, walked, elements \\ nil) do
    first = binding_kind(value) == "first"

    value
    |> child_bindings()
    |> Enum.reduce_while([], fn
      {segments, child, true}, acc ->
        at = join(path, segments)
        found = outcomes(child, at, walked, elements)
        next = if first and not may_be_empty?(found), do: :halt, else: :cont
        {next, [{at, child, found} | acc]}

      _unresolved, acc ->
        {:cont, acc}
    end)
    |> Enum.reverse()
  end

  # Whether any of a value's outcomes is empty (`isEmptyValue`).
  defp may_be_empty?(outcomes),
    do: Enum.any?(outcomes, fn {v, _at, _w} -> v in [:unknown, nil, "", []] end)

  # What a key binding resolves to (`resolveBinding`): when its key reads data, :unknown
  # and its `default`; else (a `$` key in a list item) what it reads from each list
  # element (`resolveKey`, `Model.get`), and its `default` (or :unknown without one) when
  # a read can fail: a missing key, or a step into an :unknown element. An inherited key
  # reads a function, so it never fails at the last step. A step only known on the
  # player (an array index or slice, a `__proto__` key) may read anything nested in the
  # value.
  defp element_reads(binding, path, elements) do
    unknown = [{:unknown, path, false}]

    fallback =
      if Map.has_key?(binding, "default"),
        do: [{binding["default"], join(path, "default"), false}],
        else: unknown

    key = binding["key"]

    if elements == nil or not element_key?(key) do
      fallback ++ unknown
    else
      steps =
        if key == "$", do: [], else: String.split(binary_part(key, 2, byte_size(key) - 2), ".")

      last = length(steps) - 1

      {found, fails} =
        steps
        |> Enum.with_index()
        |> Enum.reduce({elements, false}, fn {step, i}, {found, fails} ->
          reach(found)

          # `seen`: the paths this step already listed, so each nested literal is
          # enumerated once per step however many of `found` it is nested in.
          {next, _seen, fails} =
            Enum.reduce(found, {[], MapSet.new(), fails}, fn {value, at, walked},
                                                             {next, seen, fails} ->
              known =
                value not in @unknowns and is_map(value) and not String.contains?(step, "[") and
                  step != "__proto__" and not Map.has_key?(value, "__proto__")

              cond do
                known and Map.has_key?(value, step) ->
                  {Enum.reverse(outcomes(value[step], join(at, step), walked), next), seen, fails}

                known and step in @inherited_keys ->
                  {if(i < last, do: [{:unknown, at, walked} | next], else: next), seen, fails}

                known ->
                  {next, seen, true}

                value in @unknowns ->
                  {[{:unknown, at, walked} | next], seen, true}

                true ->
                  {next, seen} = nested_literals(value, at, walked, {next, seen})
                  {[{:unknown, at, walked} | next], seen, true}
              end
            end)

          {Enum.reverse(next), fails}
        end)

      fails = fails or Enum.any?(found, &match?({:unknown, _, _}, &1))
      if fails, do: found ++ fallback, else: found
    end
  end

  # Adds the literals a value and everything nested in it can resolve to (reversed) to
  # `{found, seen}`, skipping the paths in `seen`, so each is enumerated once.
  defp nested_literals(value, path, walked, acc) do
    for {literal, at, w} = entry <- reachable_literals(value, path, walked), reduce: acc do
      {found, seen} = acc ->
        if MapSet.member?(seen, {at, w}) do
          acc
        else
          for {child, segment} <- nested_children(literal),
              reduce: {[entry | found], MapSet.put(seen, {at, w})} do
            acc -> nested_literals(child, join(at, segment), w, acc)
          end
        end
    end
  end

  defp nested_children(value) when is_list(value), do: Enum.with_index(value)

  defp nested_children(value) when is_map(value),
    do: for({key, child} <- sorted_entries(value), do: {child, key})

  defp nested_children(_value), do: []

  # The entries of every array a value can resolve to, with their paths and whether
  # `binding` already walks them (see `reachable_literals`): a literal list's, those of the
  # arrays its switch cases, cond branches and reachable first entries can resolve to, a
  # key `default` that is a literal list's, and a list binding's (without a string `join`): each literal its `item`
  # can resolve to against the list's elements, else each literal its `items` can
  # (`resolveDeep`; `binding` walks list items as non-data). Without `read_elements`, an
  # `item` resolves as if the elements were data: work linear in the value, and still every
  # entry `binding` does not walk (those read from elements it walks as list items).
  defp reachable_entries(value, path, read_elements \\ true) do
    case if(is_map(value), do: binding_kind(value)) do
      nil ->
        literal_entries(value, path)

      # `resolveBinding` returns the default as is: a binding there never resolves.
      "key" ->
        literal_entries(value["default"], join(path, "default"))

      "list" ->
        list_entries(value["list"], join(path, "list"), read_elements)

      _kind ->
        for {at, child, _found} <- resolved_children(value, path, false),
            found <- reachable_entries(child, at, read_elements),
            do: found
    end
  end

  # The entries of a literal list, with their paths; none of anything else.
  defp literal_entries(value, path) when is_list(value),
    do: for({entry, i} <- Enum.with_index(value), do: {entry, join(path, i), false})

  defp literal_entries(_value, _path), do: []

  defp list_entries(%{"join" => separator}, _path, _read_elements) when is_binary(separator),
    do: []

  defp list_entries(list, path, read_elements) do
    elements = list_elements(list, path)

    if Map.has_key?(list, "item"),
      do:
        reachable_literals(
          list["item"],
          join(path, "item"),
          false,
          if(read_elements, do: elements)
        ),
      else: for({v, _at, _w} = found <- elements || [], v not in @unknowns, do: found)
  end

  # The literal elements a list binding reads (`resolveListBinding`): its literal items,
  # else nil for the data its key reads.
  defp list_elements(%{"items" => items}, path) when is_list(items) do
    for {entry, i} <- Enum.with_index(items),
        found <- outcomes(entry, join(path, ["items", i]), true),
        do: found
  end

  defp list_elements(%{"key" => key}, _path) when is_binary(key), do: nil
  defp list_elements(_list, _path), do: []

  # The object entries of every array an `optItems` opt can resolve to, with their paths
  # and whether `binding` already walks them: the player resolves only their listed fields.
  defp opt_item_entries(%{"opts" => opts} = node, spec, opt, path)
       when is_map(opts) and is_map_key(opts, opt) do
    if shadowed_opt?(spec, opts, opt), do: [], else: reached_entries(node, opt, path)
  end

  defp opt_item_entries(_node, _spec, _opt, _path), do: []

  defp reached_entries(%{"opts" => opts}, opt, path) do
    at = join(path, ["opts", opt])

    reached =
      try do
        reachable_entries(opts[opt], at)
      catch
        @too_complex ->
          # Past the outcome budget the entries are listed without reading list elements,
          # so the walk still checks every entry's fields.
          Process.put(@too_complex, true)
          unread_entries(opts[opt], at)
      end

    for {entry, at, walked} <- reached, is_map(entry), uniq: true, do: {entry, at, walked}
  end

  # Whether the player never reads `opt` of `opts` (`optShadows`).
  defp shadowed_opt?(spec, opts, opt),
    do: Enum.any?((spec["optShadows"] || %{})[opt] || [], &(opts[&1] != nil))

  # `reachable_entries` without reading list elements, unbudgeted as that work is linear:
  # the entries listed whatever the outcome budget.
  defp unread_entries(value, path) do
    left = Process.put(@outcome_budget, :unbounded)

    try do
      reachable_entries(value, path, false)
    after
      Process.put(@outcome_budget, left)
    end
  end

  # The style maps of the entries of `optStyles` opts (layout containers), and whether
  # their entry is read from list elements, so only listed within the outcome budget.
  defp opt_style_maps(node, spec, path) do
    opt_styles = spec["optStyles"] || %{}

    for opt <- sorted_keys(opt_styles),
        entries = opt_item_entries(node, spec, opt, path),
        unread = unread_paths(entries, node, opt, path),
        {entry, at, _walked} <- entries,
        {key, rendered} <- Enum.sort(opt_styles[opt]),
        is_map(entry[key]),
        over = overridden(entry, opt_styles[opt], spec["optOverrides"][opt][key]),
        style = rendered_style(entry[key], rendered),
        style = Map.reject(style, fn {prop, _} -> String.downcase(prop, :ascii) in over end),
        do: {join(at, key), style, not MapSet.member?(unread, at)}
  end

  # The properties an entry's style never renders, as another of its keys sets them after
  # it (`optOverrides`; a container's rect, `rectToStyle`).
  defp overridden(entry, entry_styles, %{"by" => by, "always" => always}) do
    case entry[by] do
      sides when is_map(sides) ->
        for {prop, value} <- rendered_style(sides, entry_styles[by] || true),
            value != nil and not (is_map(value) and binding_kind(value) != nil),
            into: MapSet.new(always),
            do: String.downcase(prop, :ascii)

      _none ->
        MapSet.new()
    end
  end

  defp overridden(_entry, _entry_styles, _override), do: MapSet.new()

  defp unread_paths([], _node, _opt, _path), do: MapSet.new()

  defp unread_paths(_entries, node, opt, path) do
    node["opts"][opt]
    |> unread_entries(join(path, ["opts", opt]))
    |> MapSet.new(fn {_entry, at, _walked} -> at end)
  end

  # `true`: every property renders; a list: only those properties (a rect's sides).
  defp rendered_style(style, true), do: style
  defp rendered_style(style, properties), do: Map.take(style, properties)

  defp css(acc, node, spec, path, ctx) do
    maps = for({at, style} <- style_maps(node, spec, path), do: {at, style, false})

    for {style_path, style, read} <- maps ++ opt_style_maps(node, spec, path),
        prop <- sorted_keys(style),
        reduce: acc do
      acc ->
        value = style[prop]
        prop_path = join(style_path, prop)
        # A binding-free value renders as it is: its texts never depend on the budget. A map
        # read from list elements is only reached within it.
        bound = not binding_free?(value)
        texts = if(bound, do: texts(value), else: own_budget_texts(value))
        texts = Enum.map(texts, &css_text(&1, ctx.css_tokens))

        acc =
          for {rule, properties, values, font_scale_only} <- ctx.css,
              not font_scale_only or ctx.font_scale,
              feature <- css_features(prop, texts, properties, values),
              reduce: acc do
            acc ->
              found = finding(rule, prop_path, node, %{"property" => prop, "feature" => feature})

              if read or (bound and feature != prop), do: bound_css(found)
              add(acc, found)
          end

        if prop == "font-family" and is_binary(value) and not generic_fallback?(value) do
          found = finding("font-stack", prop_path, node, %{"value" => value})
          if read, do: bound_css(found)
          add(acc, found)
        else
          acc
        end
    end
  end

  defp bound_css(found), do: Process.put(@bound_css, MapSet.put(Process.get(@bound_css), found))

  defp css_features(prop, texts, properties, values) do
    if(property?(properties, prop), do: [prop], else: []) ++
      for {name, regex, only} <- values,
          only == nil or property?(only, prop),
          Enum.any?(texts, &Regex.match?(regex, &1)),
          do: name
  end

  # A css property name ending in `*` matches every property with that prefix. The player
  # sets each style key as a property name (`setProperty`), ASCII case-insensitive and never
  # tokenized, so a key with a comment or any other character no property name has is no
  # property.
  defp property?(names, prop) do
    prop = String.downcase(prop, :ascii)

    Enum.any?(names, fn name ->
      if String.ends_with?(name, "*") do
        prefix = String.trim_trailing(name, "*")

        String.starts_with?(prop, prefix) and
          String.match?(
            binary_part(prop, byte_size(prefix), byte_size(prop) - byte_size(prefix)),
            ~r/^[a-z0-9-]*$/
          )
      else
        name == prop
      end
    end)
  end

  # Regexes cannot live in module attributes, so they are compiled once per check.
  # `:unicode` reads the opaque character as one character; patterns spell out ASCII
  # classes because PCRE's \w, \b and \d differ from JavaScript's.
  defp css_rules do
    for {id, properties, values, font_scale_only} <- @css_rules do
      {id, properties,
       Enum.map(values, fn {name, p, only} -> {name, Regex.compile!(p, [:unicode]), only} end),
       font_scale_only}
    end
  end

  # The CSS text patterns read: ASCII lowercased, with quoted strings, comments and
  # url(...) contents (closed or not) blanked by `cssTokens`, which reads them in the order
  # they start, so URLs, data URIs, font names and comments never look like tokens.
  # A backslash escapes the next character, inside strings (`"a\" b"`) and out (kept as is).
  # A string still open at the end runs to the end, as in CSS.
  defp css_text(text, tokens) do
    Regex.replace(tokens, String.downcase(text, :ascii), fn
      "\\" <> _ = escape -> escape
      "\"" <> _ -> ~s("")
      "'" <> _ -> ~s("")
      "/" <> _ -> " "
      _url -> "url()"
    end)
  end

  defp generic_fallback?(value) do
    family =
      value
      |> String.split(",")
      |> List.last()
      |> String.trim()
      |> String.trim("\"")
      |> String.trim("'")
      |> String.downcase()

    family in @generic_fonts
  end

  # The texts a style value can render, as `resolveOption` (binding.ts) and `String`
  # print it: literals (a list comma-joined, other maps as @object), and for bindings
  # their possible outputs: a key's value (@unknown or "", or the literal list element it
  # reads) or default, switch cases ("" when none applies), the cond branches that can
  # apply ("" when missing), the `first` entries up to one that cannot be empty, a
  # `list`'s joined results, and for `concat` and `fmt` every combination of their parts
  # (a fmt placeholder renders @unknown or the `default`s it can reach, and an empty one
  # empties the fmt), never key paths, formatter syntax or comparison operands. Switches
  # on the same key pick the same case, and keys read twice agree. "" is among the texts
  # of every value that can be empty (`first` skips it).
  #
  # Once rendering runs out of budget (`spend`), every value renders @unknown.
  defp texts(value) do
    if Process.get(@too_complex) do
      [@unknown]
    else
      value
      |> shared_reads()
      |> assignments(
        %{cases: %{}, keys: %{}, element: nil, top: true},
        &(&2 == :case or not own_key?(&1))
      )
      |> Enum.flat_map(&renderings(value, &1))
      |> printed()
    end
  catch
    @too_complex ->
      Process.put(@too_complex, true)
      [@unknown]
  end

  # `texts` for checks other than the css rules, on a render budget of their own, so
  # they do not depend on where in the walk the css checks ran out of it. Running out of
  # this budget renders @unknown (any text), which each check reads as it reads a value
  # only known on the player, and leaves the css budget state exactly as it was: it
  # never hides css findings nor reports `bindings-too-complex`.
  defp own_budget_texts(value) do
    {budget, complex} = {Process.get(@render_budget), Process.get(@too_complex)}
    Process.put(@render_budget, @rendered_bytes)
    Process.delete(@too_complex)

    try do
      texts(value)
    after
      Process.put(@render_budget, budget)
      Process.put(@too_complex, complex)
    end
  end

  # What a rendering knows. `cases`: the case each switch key that several switches read
  # takes (a label, or nil: no label matches, so `default`). `keys`: whether each key
  # that several key bindings or fmt placeholders read is "missing", "empty" or has a
  # "value". `element`: in a list item, the element its `$` keys read, either
  # `{:literal, json, outer}` (with the assignment its own bindings resolve in) or
  # `{:unknown, texts}` (only known on the player; every text of the literal it may come
  # from). `top`: the value is the whole style value, with no text around it.
  #
  # Every combination of the cases of the keys several switches read, then of the states
  # of the keys several key bindings or fmt placeholders read. Keys that would make more
  # than `cssCandidates` combinations stay independent (more texts, never fewer).
  #
  # Each key it considers costs a byte of the render budget.
  defp assignments({cases, keys}, base, keep) do
    spend("", length(cases) + length(keys))

    all =
      for {key, labels} <- cases, keep.(key, :case), reduce: [base] do
        all -> expand(all, labels, &put_in(&1, [:cases, key], &2))
      end

    for key <- keys, keep.(key, :key), reduce: all do
      all -> expand(all, @key_states, &put_in(&1, [:keys, key], &2))
    end
  end

  # The keys several switches in a value read, with the labels of their cases (and nil:
  # `default`), and the keys several key bindings or fmt placeholders read, each sorted
  # (`reads`). A list finds them once for all its elements.
  defp shared_reads(value) do
    found = reads(value)
    cases = for {:case, key, labels} <- found, do: {key, labels}
    switch_reads = Enum.frequencies_by(cases, &elem(&1, 0))
    key_reads = Enum.frequencies(for {:key, key} <- found, do: key)

    labels =
      cases
      |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
      |> Map.new(fn {key, names} ->
        {key, Enum.uniq([nil | Enum.concat(names)]) -- ["default"]}
      end)

    {for(key <- sorted_keys(switch_reads), switch_reads[key] > 1, do: {key, labels[key]}),
     for(key <- sorted_keys(key_reads), key_reads[key] > 1, do: key)}
  end

  # Whether a text or key in a value holds `text` (as its JSON would). Each value it
  # reads costs a byte of the render budget.
  defp mentions?(value, text) do
    spend("", 1)

    cond do
      is_binary(value) ->
        String.contains?(value, text)

      is_list(value) ->
        Enum.reduce(value, false, &(mentions?(&1, text) or &2))

      is_map(value) ->
        Enum.reduce(value, false, fn {key, v}, found ->
          mentions?(v, text) or String.contains?(key, text) or found
        end)

      true ->
        false
    end
  end

  defp expand(all, options, assign) do
    if length(all) * length(options) > @css_candidates,
      do: all,
      else: for(at <- all, option <- options, do: assign.(at, option))
  end

  # Every switch in a value (its key and case labels), and every key a key binding or
  # fmt placeholder reads. Each value it reads costs a byte of the render budget.
  defp reads(value) do
    spend("", 1)
    value_reads(value)
  end

  defp value_reads(value) when is_list(value), do: Enum.flat_map(value, &reads/1)

  defp value_reads(value) when is_map(value) do
    switch =
      case value do
        %{"switch" => %{"key" => key, "cases" => cases}} when is_binary(key) and is_map(cases) ->
          [{:case, key, sorted_keys(cases)}]

        _value ->
          []
      end

    keys =
      case {binding_kind(value), value} do
        {"key", %{"key" => key}} when is_binary(key) -> [{:key, key}]
        {"fmt", %{"fmt" => fmt}} -> for {path, _formatters} <- fmt_segments(fmt), do: {:key, path}
        _kind -> []
      end

    switch ++ keys ++ Enum.flat_map(child_bindings(value), &reads(elem(&1, 1)))
  end

  defp value_reads(_value), do: []

  defp renderings(value, at) do
    texts = rendered(value, at)
    spend("", @rendering_cost + length(texts))
    texts
  end

  defp rendered(value, _at) when is_binary(value), do: [value]
  defp rendered(value, _at) when is_number(value), do: [number_text(value)]
  defp rendered(value, _at) when is_boolean(value), do: [to_string(value)]

  defp rendered(value, at) when is_list(value) do
    texts =
      value
      |> Enum.map(&renderings(&1, inner(at)))
      |> Enum.intersperse([","])
      |> joinings("", at.top)

    if value == [],
      do: texts,
      else: texts |> printed() |> Enum.map(&if(&1 == "", do: @kept, else: &1))
  end

  defp rendered(%{"fmt" => fmt}, at) when is_binary(fmt), do: fmt_renderings(fmt, at)
  defp rendered(%{"list" => list}, at) when is_map(list), do: list_renderings(list, at)
  defp rendered(%{"first" => first}, at) when is_list(first), do: first_renderings(first, at)

  # The case of a switch its key's literal picks, or its assigned case, or every case; ""
  # when none applies.
  defp rendered(%{"switch" => %{"cases" => cases} = switch}, at) when is_map(cases) do
    key = switch["key"]
    fallback = if Map.has_key?(cases, "default"), do: [], else: [""]

    label =
      case literal_label(key, cases, at) do
        :unknown when is_binary(key) and is_map_key(at.cases, key) -> at.cases[key]
        label -> label
      end

    cond do
      label == :unknown ->
        Enum.uniq(union(sorted_values(cases), at) ++ fallback)

      Map.has_key?(cases, label) ->
        renderings(cases[label], at)

      fallback == [] ->
        renderings(cases["default"], at)

      true ->
        fallback
    end
  end

  defp rendered(%{"switch" => _}, _at), do: []

  defp rendered(%{"cond" => cond}, at) when is_map(cond), do: union(cond_branches(cond, at), at)

  defp rendered(%{"cond" => _}, _at), do: []

  defp rendered(%{"concat" => parts}, at) when is_list(parts),
    do: parts |> Enum.map(&renderings(&1, inner(at))) |> joinings("", at.top) |> printed()

  defp rendered(%{"key" => _} = binding, at), do: key_renderings(binding, at)
  defp rendered(value, _at) when is_map(value), do: [@object]
  # Nothing (a missing cond branch or default) renders "" in a concat.
  defp rendered(_value, _at), do: [""]

  # A part of a larger text.
  defp inner(at), do: %{at | top: false}

  # The case label a switch's key picks when it reads a known literal
  # (`resolveSwitchBinding` matches `String(value)`): nil when it matches no label (or is
  # missing or null), so `default`; :unknown when unknown (a value whose text both
  # implementations may print differently, or a label every object inherits).
  defp literal_label(key, cases, at) do
    label =
      case literal_value(key, at) do
        :missing -> nil
        {:ok, nil, _outer} -> nil
        {:ok, value, _outer} when is_binary(value) or is_boolean(value) -> to_string(value)
        {:ok, value, _outer} when is_number(value) -> whole_text(value)
        _unknown -> :unknown
      end

    cond do
      label in [nil, :unknown] or Map.has_key?(cases, label) -> label
      label in @inherited_keys or label == "__proto__" -> :unknown
      true -> nil
    end
  end

  # A whole number as JavaScript's `String` prints it, or :unknown.
  defp whole_text(value) do
    if trunc(value) == value and abs(value) < @exact_numbers,
      do: Integer.to_string(trunc(value)),
      else: :unknown
  end

  # @kept prints "" in a concat and a joined list.
  defp printed(texts), do: texts |> Enum.map(&if(&1 == @kept, do: "", else: &1)) |> Enum.uniq()

  defp union(values, at), do: values |> Enum.flat_map(&renderings(&1, at)) |> Enum.uniq()

  defp key_renderings(binding, at) do
    key = binding["key"]

    case literal_value(key, at) do
      {:ok, value, outer} ->
        renderings(value, outer)

      literal ->
        # `resolveBinding` returns the default as is: a binding there never resolves.
        default = binding["default"]
        missing = if is_map(default), do: [@object], else: renderings(default, at)

        case if(literal == :missing, do: "missing", else: if(is_binary(key), do: at.keys[key])) do
          "missing" -> missing
          "empty" -> [""]
          "value" -> [@unknown, ""]
          nil -> Enum.uniq([@unknown, "" | element_texts(key, at)] ++ missing)
        end
    end
  end

  # A list item reads its `$` keys from its element, not the outer context.
  defp in_list(at, element),
    do: %{cases: outside(at.cases), keys: outside(at.keys), element: element, top: false}

  defp outside(map), do: Map.reject(map, fn {key, _} -> own_key?(key) end)

  # A key a list item reads from its own element.
  defp own_key?(key), do: String.starts_with?(key, "$")

  # The texts a list item renders for one element: the switches it has on the same
  # element key pick the same case, unless the element's literal already picks their
  # label (`literal_label`, the switch `rendered`). Element keys read twice stay independent: each may read
  # any text of a literal element.
  defp item_renderings(item, shared, at) do
    shared
    |> assignments(at, fn key, kind ->
      kind == :case and own_key?(key) and literal_label(key, %{}, at) == :unknown
    end)
    |> Enum.flat_map(&renderings(item, &1))
    |> Enum.uniq()
  end

  defp element_key?(key),
    do: is_binary(key) and (key == "$" or String.starts_with?(key, "$."))

  # The literal a `$` key reads from a literal list element (`resolveKey`, `Model.get`)
  # when each step is a key of a map that is not a binding (bindings resolve before the
  # item reads them), or :missing when a step is neither an own nor an inherited key of
  # such a map (the key fails, so a binding takes its default). An own `__proto__` key
  # becomes the copied element's prototype (`resolveDeep`), so reading it, or a key it
  # may supply, is unknown.
  defp literal_value(key, %{element: {:literal, value, outer}}) do
    cond do
      not element_key?(key) ->
        nil

      key == "$" ->
        {:ok, value, outer}

      true ->
        key
        |> binary_part(2, byte_size(key) - 2)
        |> String.split(".")
        |> Enum.reduce_while({:ok, value, outer}, fn step, {:ok, value, outer} ->
          cond do
            String.contains?(step, "[") or step == "__proto__" or not is_map(value) or
                binding_kind(value) != nil ->
              {:halt, nil}

            Map.has_key?(value, step) ->
              {:cont, {:ok, value[step], outer}}

            step in @inherited_keys or Map.has_key?(value, "__proto__") ->
              {:halt, nil}

            true ->
              {:halt, :missing}
          end
        end)
    end
  end

  defp literal_value(_key, _at), do: nil

  # Every text a `$` key may read from the element when its value is unknown.
  defp element_texts(key, %{element: element}) do
    case element_key?(key) && element do
      {:unknown, texts} -> texts
      {:literal, value, outer} -> nested_texts(value, outer)
      _none -> []
    end
  end

  defp nested_texts(value, at) do
    inner =
      cond do
        is_list(value) -> value
        is_map(value) and binding_kind(value) == nil -> sorted_values(value)
        true -> []
      end

    Enum.uniq(renderings(value, at) ++ Enum.flat_map(inner, &nested_texts(&1, at)))
  end

  # The texts of each entry, until one that cannot be empty (`resolveFirstBinding`).
  defp first_renderings(entries, at, found \\ [])

  defp first_renderings([], _at, found),
    do: [[""] | found] |> Enum.reverse() |> Enum.concat() |> Enum.uniq()

  defp first_renderings([entry | rest], at, found) do
    texts = renderings(entry, at)
    found = [Enum.reject(texts, &(&1 == "")) | found]

    if "" in texts,
      do: first_renderings(rest, at, found),
      else: found |> Enum.reverse() |> Enum.concat() |> Enum.uniq()
  end

  # Whether a cond's `then` can apply (`resolveConditionalBinding`): a numeric comparison
  # may hold, else only the first of `eq`/`neq` is tested, and a null value takes `else`,
  # so `eq: null` never holds.
  # (`===` never holds between two JSON values that are not scalars, so neither does an
  # `eq` map or list).
  defp then_applies?(cond) do
    Enum.any?(~w(gte gt lte lt), &Map.has_key?(cond, &1)) or
      if(Map.has_key?(cond, "eq"),
        do: cond["eq"] != nil and scalar?(cond["eq"]),
        else: Map.has_key?(cond, "neq")
      )
  end

  # The cond branches that can apply: the one its key's literal picks, else `then` (when
  # it can apply) and `else`.
  defp cond_branches(cond, at) do
    holds =
      case literal_value(cond["key"], at) do
        :missing -> cond_holds(cond, nil)
        {:ok, value, _outer} -> cond_holds(cond, value)
        nil -> :unknown
      end

    cond do
      holds == :unknown ->
        if then_applies?(cond), do: [cond["then"], cond["else"]], else: [cond["else"]]

      holds ->
        [cond["then"]]

      true ->
        [cond["else"]]
    end
  end

  # Whether a cond holds for a known literal value (`resolveConditionalBinding`), or
  # :unknown when that is not known in both implementations: a missing or null value takes
  # `else`; a number meets the first numeric comparison set, anything else the first of
  # `eq`/`neq` (`===`, never between non-scalars).
  defp cond_holds(_cond, nil), do: false

  defp cond_holds(cond, value) do
    op = Enum.find(~w(gte gt lte lt), &(is_number(value) and Map.has_key?(cond, &1)))

    cond do
      not scalar?(value) ->
        :unknown

      op != nil ->
        if exact_number?(value) and exact_number?(cond[op]),
          do: compare(op, value, cond[op]),
          else: :unknown

      Map.has_key?(cond, "eq") ->
        strict_equal(value, cond["eq"])

      Map.has_key?(cond, "neq") ->
        with equal when is_boolean(equal) <- strict_equal(value, cond["neq"]), do: not equal

      true ->
        false
    end
  end

  defp compare("gte", a, b), do: a >= b
  defp compare("gt", a, b), do: a > b
  defp compare("lte", a, b), do: a <= b
  defp compare("lt", a, b), do: a < b

  # JavaScript's `===` between a scalar and a JSON value.
  defp strict_equal(a, b) when is_number(a) and is_number(b),
    do: if(exact_number?(a) and exact_number?(b), do: a == b, else: :unknown)

  defp strict_equal(a, b), do: a === b

  # A number both implementations read alike.
  defp exact_number?(value), do: is_number(value) and abs(value) < @exact_numbers

  # A list renders its results joined (`resolveListBinding`; an array prints
  # comma-joined): each element renders its `item` (whose `$` keys read the element) or
  # itself, and the non-empty results are skipped and limited. `where` can leave out any
  # element and sorting by an element key puts literal elements in order (`sorted_order`)
  # or else any element anywhere. A list of
  # elements only known on the player can have any length.
  defp list_renderings(list, at) do
    shared = if Map.has_key?(list, "item"), do: shared_reads(list["item"])

    render = fn
      element when shared != nil -> item_renderings(list["item"], shared, in_list(at, element))
      {:literal, value, outer} -> renderings(value, outer)
      {:unknown, texts} -> Enum.uniq([@unknown | texts])
    end

    separator = if is_binary(list["join"]), do: list["join"], else: ","

    limit =
      if is_number(list["limit"]) and list["limit"] >= 0,
        do: floor(list["limit"]),
        else: :infinity

    output = fn texts -> if is_binary(list["join"]), do: printed(texts), else: texts end

    case list_source(list, at) do
      {:unknown, _texts} = element ->
        for(
          text <- render.(element),
          text != "" and (text != @kept or separator != ""),
          do: if(text == @kept, do: "", else: text)
        )
        |> Enum.uniq()
        |> any_list(separator, limit)
        |> then(output)

      {:values, values, outer} ->
        # Elements render once in all when no `$` reads them.
        same = shared != nil and not mentions?(list["item"], "$")

        {parts, _once} =
          Enum.map_reduce(values, nil, fn value, once ->
            cond do
              not same -> {render.({:literal, value, outer}), once}
              once -> {once, once}
              true -> render.({:literal, value, outer}) |> then(&{&1, &1})
            end
          end)

        parts =
          if is_list(list["where"]) and list["where"] != [],
            do: Enum.map(parts, &Enum.uniq(&1 ++ [""])),
            else: parts

        # Sorting by a key outside the element keeps the order (one sort key).
        parts =
          cond do
            not element_key?(list["sort"]) ->
              parts

            order = sorted_order(list, values, outer) ->
              by_index = List.to_tuple(parts)
              Enum.map(order, &elem(by_index, &1))

            true ->
              List.duplicate(parts |> Enum.concat() |> Enum.uniq(), length(parts))
          end

        skip = if is_number(list["skip"]) and list["skip"] > 0, do: floor(list["skip"]), else: 0
        output.(joinings(parts, separator, at.top, skip, limit))
    end
  end

  # The order `resolveListBinding` sorts literal elements in when their sort keys
  # (`sortKey`) are all known numbers, or all known texts that cannot be dates (a missing
  # key or nil sorts as ""); else nil. Texts compare by UTF-16 code units, as JavaScript.
  defp sorted_order(list, values, outer) do
    keys =
      Enum.map(values, fn value ->
        case literal_value(list["sort"], in_list(outer, {:literal, value, outer})) do
          :missing -> ""
          {:ok, nil, _outer} -> ""
          {:ok, key, _outer} when is_binary(key) -> key
          {:ok, key, _outer} when is_number(key) -> js_number(key)
          _unknown -> nil
        end
      end)

    cond do
      not (Enum.all?(keys, &is_number/1) or Enum.all?(keys, &is_binary/1)) or
          Enum.any?(keys, &(is_binary(&1) and Regex.match?(~r/[0-9]{4}-[0-9]{2}-[0-9]{2}/, &1))) ->
        nil

      true ->
        desc = list["desc"] not in [nil, false, ""] and list["desc"] != 0

        keys
        |> Enum.map(
          &if(is_binary(&1), do: :unicode.characters_to_binary(&1, :utf8, :utf16), else: &1)
        )
        |> Enum.with_index()
        |> Enum.sort(fn {a, i}, {b, j} ->
          cond do
            a < b -> not desc
            a > b -> desc
            true -> i <= j
          end
        end)
        |> Enum.map(&elem(&1, 1))
    end
  end

  # A number as the JavaScript double the player compares, or nil when none holds it.
  defp js_number(number) do
    :erlang.float(number)
  rescue
    ArgumentError -> nil
  end

  # The texts of a list of any number of elements in any order, each printing one of
  # `results` (none: ""): every window of a long list is also in the short list of the
  # results it touches (with the separators around it), so a list only grows while the
  # text between its first and next result fits what a css pattern reads (`cssWindow`,
  # and the character before a match) with the rest of those two separators.
  defp any_list(results, separator, limit) do
    step = chars(separator)
    # A window holds no cssBreak after its first character (see run_parts).
    most = if run_parts(results, separator) == 3, do: min(limit, 3), else: limit
    sized = Enum.map(results, &{&1, chars(&1)})
    any_list(Enum.map(results, &{&1, step}), sized, separator, most, 1, MapSet.new([""]))
  end

  defp any_list(lists, _results, _separator, limit, count, all)
       when lists == [] or (limit != :infinity and count > limit),
       do: MapSet.to_list(all)

  defp any_list(lists, results, separator, limit, count, all) do
    all =
      Enum.reduce(
        lists,
        all,
        &MapSet.put(&2, if(elem(&1, 0) == "", do: @kept, else: elem(&1, 0)))
      )

    step = chars(separator)

    next =
      for {text, between} <- lists,
          between <= @css_window - 1 + 2 * step,
          {result, size} <- results,
          uniq: true do
        {spend(text <> separator <> result, 1), between + size + step}
      end

    any_list(next, results, separator, limit, count + 1, all)
  end

  defp chars(text), do: length(String.codepoints(text))

  # The elements a list reads: its literal `items`, the literal list its `$` key reads,
  # or elements only known on the player.
  defp list_source(%{"items" => items}, at) when is_list(items),
    do: {:values, items, inner(at)}

  defp list_source(%{"key" => key}, at) when is_binary(key) do
    case literal_value(key, at) do
      {:ok, value, outer} when not is_map(value) ->
        {:values, if(is_list(value), do: value, else: []), outer}

      {:ok, value, outer} when is_map(value) ->
        if binding_kind(value),
          do: {:unknown, element_texts(key, at)},
          else: {:values, [], outer}

      :missing ->
        {:values, [], at}

      nil ->
        {:unknown, element_texts(key, at)}
    end
  end

  defp list_source(_list, at), do: {:values, [], at}

  # Every text that parts render when each renders one of its texts and the results are
  # joined with `separator` (`resolveListBinding`; `concat` and `fmt` join with ""): a ""
  # result is left out (a @kept one is not), the first `skip` results are dropped and at
  # most `limit` kept. A part that renders nothing renders "". Consecutive parts with one
  # text join once, and a trailing run of identical parts with several texts keeps `skip`
  # + `run_parts` of them (longer runs only repeat what a css pattern can read). Each join
  # costs one byte more than the text it builds. Results that all print
  # "" render @kept. At the `top`, texts `settle`.
  defp joinings(parts, separator, top, skip \\ 0, limit \\ :infinity) do
    final = List.last(parts) || []
    last = MapSet.new(or_empty(final))

    run =
      parts
      |> Enum.reverse()
      |> Enum.take_while(&(&1 == final or MapSet.new(or_empty(&1)) == last))
      |> length()

    parts =
      if MapSet.size(last) > 1,
        do:
          Enum.take(
            parts,
            length(parts) - run + skip + run_parts(MapSet.to_list(last), separator)
          ),
        else: parts

    # Results past skip + limit never show, and a count past skip means one did.
    cap = skip + if(limit == :infinity, do: 1, else: limit)

    {states, settled} =
      parts
      |> Enum.map(&Enum.uniq(or_empty(&1)))
      |> choices()
      |> Enum.reduce({[{0, ""}], MapSet.new()}, fn choices, {states, settled} ->
        {next, _ids} =
          Enum.reduce(states, {[], MapSet.new()}, fn {count, text} = state, acc ->
            # Past skip + limit nothing more shows.
            if count == cap and limit != :infinity do
              add_state(acc, state)
            else
              Enum.reduce(choices, acc, fn results, acc ->
                shown = visible(results, skip, limit, count)

                joined =
                  cond do
                    shown == [] -> text
                    count > skip -> text <> separator <> Enum.join(shown, separator)
                    true -> Enum.join(shown, separator)
                  end

                spend(if(shown == [], do: "", else: joined), 1)
                add_state(acc, {min(count + length(results), cap), joined})
              end)
            end
          end)

        next = Enum.reverse(next)

        if top do
          {next, settled} =
            Enum.map_reduce(next, settled, fn {count, text}, settled ->
              {text, settled} = settle(text, settled)
              {{count, text}, settled}
            end)

          {Enum.uniq(next), settled}
        else
          {next, settled}
        end
      end)

    Enum.uniq(
      Enum.map(states, fn {count, text} ->
        if text == "" and count > skip, do: @kept, else: text
      end) ++ MapSet.to_list(settled)
    )
  end

  # What a css pattern can still read of a text that is the start of the whole style
  # value: the text up to its last `cssBreak` is final (no match holds one after its first
  # character) unless a quote, a comment or an open url() spans it, so it is kept (in `settled`) and
  # the text goes on from the cssBreak; and the content of an open url( with no quote or
  # ")" is blanked whatever follows, so it stays one character (and a trailing backslash,
  # which escapes what follows). An escaped ")" never closes a url(.
  defp settle(text, settled) do
    text =
      case open_url(text) do
        nil ->
          text

        open ->
          content = binary_part(text, open + 4, byte_size(text) - open - 4)
          [backslashes] = Regex.run(~r/\\*\z/, content)

          if String.contains?(content, ["\"", "'", ")"]) or
               not Regex.match?(~r/[^ \t\n\r\f]/, content),
             do: text,
             else:
               binary_part(text, 0, open + 4) <>
                 "x" <> String.duplicate("\\", rem(byte_size(backslashes), 2))
      end

    cut = last_match(text, @css_break)
    head = binary_part(text, 0, cut || 0)

    if cut in [nil, 0] or String.contains?(head, ["\"", "'", "/*"]) or open_url(head) != nil,
      do: {text, settled},
      else:
        {binary_part(text, cut, byte_size(text) - cut),
         MapSet.put(settled, binary_part(text, 0, cut + 1))}
  end

  # Where a url( that `cssTokens` reads as still open at the end of text starts, if any:
  # a url( in a comment or a string, or one closed before the end, is not one.
  defp open_url(text) do
    lower = String.downcase(text, :ascii)

    with {_, _} <- :binary.match(lower, "url("),
         [{start, length}, _content, {_, 0}] when start + length == byte_size(text) <-
           List.last(Regex.scan(css_tokens(), lower, return: :index)),
         "url(" <- binary_part(lower, start, 4) do
      start
    else
      _ -> nil
    end
  end

  # Regexes cannot be module attributes; this one is compiled where it is used.
  defp css_tokens, do: Regex.compile!(@table["cssTokens"], [:unicode])

  defp last_match(text, pattern) do
    case :binary.matches(text, pattern) do
      [] -> nil
      matches -> matches |> List.last() |> elem(0)
    end
  end

  defp or_empty([]), do: [""]
  defp or_empty(texts), do: texts

  # Adds a state once.
  defp add_state({next, ids} = acc, state) do
    if MapSet.member?(ids, state),
      do: acc,
      else: {[state | next], MapSet.put(ids, state)}
  end

  # The results past the first `skip`, and at most `limit` (`count` came before).
  defp visible(results, skip, :infinity, count), do: Enum.drop(results, max(0, skip - count))

  defp visible(results, skip, limit, count),
    do: results |> Enum.take(max(0, skip + limit - count)) |> Enum.drop(max(0, skip - count))

  # What each step of `joinings` can add: a run of parts with one text, all of them, or
  # one text (or nothing) of a part.
  defp choices([]), do: []

  defp choices([[text] | _] = parts) when text != "" do
    {fixed, rest} = Enum.split_while(parts, &match?([text] when text != "", &1))
    [[Enum.flat_map(fixed, &result(hd(&1)))] | choices(rest)]
  end

  defp choices([texts | rest]), do: [Enum.map(texts, &result/1) | choices(rest)]

  defp result(@kept), do: [""]
  defp result(""), do: []
  defp result(text), do: [text]

  # How many of a run of parts that render `texts` cover what a css pattern can read:
  # the parts `cssWindow` characters can touch, and one more. No match reads past a
  # `cssBreak` character, so a separator with one keeps each match to one part and its
  # neighbours, unless quotes, comments or url() (blanked before matching) hide it.
  defp run_parts(texts, separator) do
    pieces =
      for text <- texts,
          text != "",
          piece = separator <> if(text == @kept, do: "", else: text),
          piece != "",
          do: piece

    cond do
      pieces == [] ->
        0

      String.contains?(separator, @css_break) and
          not Enum.any?(pieces, &Regex.match?(~r/["']|url\(|\/\*/i, &1 <> separator)) ->
        3

      true ->
        shortest = pieces |> Enum.map(&chars/1) |> Enum.min()
        div(@css_window + shortest - 1, shortest) + 2
    end
  end

  # Rendering stops when it would build more text than `renderedBytes` (each rendering
  # also costs `renderingCost` bytes, and one per text it returns).
  defp spend(text, extra) do
    left = Process.get(@render_budget) - byte_size(text) - extra
    if left < 0, do: throw(@too_complex)
    Process.put(@render_budget, left)
    text
  end

  # Integers render exactly; other numbers only keep their shape (digits and a decimal
  # point), so both implementations print them alike. Larger numbers (`exactNumbers`)
  # print differently in each, so they render "0".
  defp number_text(value) do
    whole = trunc(value)

    cond do
      abs(whole) >= @exact_numbers -> "0"
      whole == value -> Integer.to_string(whole)
      true -> Integer.to_string(whole) <> ".5"
    end
  end

  # A fmt renders "" when a placeholder is empty, else its parts joined.
  defp fmt_renderings(fmt, at) do
    case TemplateBindings.segments(fmt) do
      {:ok, segments} ->
        outputs = Enum.map(segments, &fmt_output(&1, at))
        empty = if Enum.any?(outputs, &("" in &1)), do: [""], else: []
        parts = Enum.map(outputs, fn texts -> Enum.reject(texts, &(&1 == "")) end)

        if Enum.any?(parts, &(&1 == [])),
          do: [""],
          else: printed(joinings(parts, "", at.top) ++ empty)

      {:error, _message} ->
        [""]
    end
  end

  defp fmt_output(text, _at) when is_binary(text), do: [text]

  # A placeholder renders its value: @unknown, or the literal list element it reads, or a
  # `default` it reaches: one applied while the value can be empty (a @kept value is not
  # empty and prints "" in the fmt). `trim`, `truncate` (a whole length) and the case
  # formatters rewrite a known text as the player does, and a formatted number or date
  # renders @unknown; a formatter keeps an empty value empty and empties a @kept one
  # (`formatter_empties?`). "" marks a placeholder that can end empty.
  defp fmt_output({path, formatters}, at) do
    value =
      case literal_value(path, at) do
        # A present empty list is not empty in a fmt (`evaluateFmt`) and prints "".
        {:ok, [], _outer} ->
          [@kept]

        {:ok, value, outer} ->
          renderings(value, outer)

        :missing ->
          [""]

        nil when is_map_key(at.keys, path) ->
          [if(at.keys[path] == "value", do: @unknown, else: "")]

        nil ->
          Enum.uniq([@unknown, "" | element_texts(path, at)])
      end

    # Whether every known output is a string or a number (a missing or assigned value
    # has none; a `default` adds a string, every formatter but `timed`, which keeps its
    # value, prints one).
    known =
      case literal_value(path, at) do
        {:ok, value, _outer} -> is_binary(value) or is_number(value)
        :missing -> true
        nil -> is_map_key(at.keys, path)
      end

    {outputs, empty, _known} =
      Enum.reduce(formatters, {Enum.reject(value, &(&1 == "")), "" in value, known}, fn
        {"default", [text]}, {outputs, empty, known} ->
          {if(empty and text != "", do: Enum.uniq(outputs ++ [text]), else: outputs),
           empty and text == "", known}

        {name, args}, {outputs, empty, known} ->
          {for(
             text <- outputs,
             text != @kept,
             text = formatted(name, args, text),
             text != "",
             uniq: true,
             do: text
           ), empty or Enum.any?(outputs, &formatter_empties?(name, args, &1, known)),
           known or name != "timed"}
      end)

    if empty, do: outputs ++ [""], else: outputs
  end

  # Whether a formatter can empty a value that renders `text`: a @kept value formats as
  # "" (a list is no text), @unknown can be any value, and the formatters that do not
  # rewrite a known text can fail on it, except `number` on a `known` string or number
  # that is not blank, with a whole number of decimals up to 20 or none (`formatNumber`
  # keeps or formats it); the others empty it only when they rewrite it to "".
  defp formatter_empties?(name, args, text, known) do
    cond do
      text == @kept or String.contains?(text, @unknown) -> true
      name == "number" -> not (known and formatted("trim", [], text) != "" and decimals?(args))
      true -> name not in @rewrites or formatted(name, args, text) == ""
    end
  end

  defp decimals?([]), do: true
  defp decimals?(["auto" | _]), do: true

  defp decimals?([decimals | _]),
    do: Regex.match?(~r/\A[0-9]+\z/, decimals) and String.to_integer(decimals) <= 20

  # A non-empty text after a formatter (`FORMATTERS`). @unknown is unknown text that has
  # no case, is never a space and is at least one character long.
  # `number` formats numbers for the player's locale, and keeps other texts.
  defp formatted("number", _args, text) do
    if String.contains?(text, @unknown) or
         Regex.match?(~r/\A-?[0-9]+(\.[0-9]+)?\z/, formatted("trim", [], text)),
       do: @unknown,
       else: text
  end

  defp formatted("date", [pattern | _], _text), do: date_pattern(pattern)

  defp formatted("trim", _args, text),
    do: Regex.replace(~r/\A#{@space}+|#{@space}+\z/u, text, "")

  defp formatted("upper", _args, text), do: String.upcase(text)
  defp formatted("lower", _args, text), do: String.downcase(text)

  defp formatted("capitalize", _args, <<char::utf8, rest::binary>>) when char < 0x10000,
    do: String.upcase(<<char::utf8>>) <> rest

  defp formatted("truncate", [size], text) do
    chars = String.codepoints(text)
    unknown = Enum.find_index(chars, &(&1 == @unknown))

    cond do
      not Regex.match?(~r/\A[0-9]+\z/, size) ->
        @unknown

      unknown != nil and unknown < String.to_integer(size) ->
        Enum.join(Enum.take(chars, unknown)) <> @unknown

      length(chars) > String.to_integer(size) ->
        prefix = chars |> Enum.take(String.to_integer(size)) |> Enum.join()
        Regex.replace(~r/#{@space}+\z/u, prefix, "") <> "…"

      true ->
        text
    end
  end

  defp formatted(_name, _args, text), do: text

  # The text a date pattern formats a valid date as (`formatDate`): its [bracketed] and
  # other literal text kept and each field @unknown. An invalid date formats as nothing
  # (`formatter_empties?`). Like the player, a "[" after the last "]" is literal.
  defp date_pattern(pattern) do
    last_closing = :binary.matches(pattern, "]") |> List.last({-1, 0}) |> elem(0)
    date_pattern(pattern, 0, last_closing, "")
  end

  defp date_pattern(pattern, index, _last_closing, text) when index >= byte_size(pattern),
    do: text

  defp date_pattern(pattern, index, last_closing, text) do
    rest = binary_part(pattern, index, byte_size(pattern) - index)
    token = Enum.find(@date_tokens, &String.starts_with?(rest, &1))

    cond do
      String.starts_with?(rest, "[") and index <= last_closing ->
        [literal, _] = :binary.split(binary_part(rest, 1, byte_size(rest) - 1), "]")
        date_pattern(pattern, index + byte_size(literal) + 2, last_closing, text <> literal)

      token ->
        date_pattern(pattern, index + byte_size(token), last_closing, text <> @unknown)

      true ->
        <<char::utf8, _::binary>> = rest
        size = byte_size(<<char::utf8>>)
        date_pattern(pattern, index + size, last_closing, text <> binary_part(rest, 0, size))
    end
  end

  # An invalid fmt has no segments.
  defp fmt_segments(fmt) do
    case TemplateBindings.segments(fmt) do
      {:ok, segments} -> segments
      {:error, _message} -> []
    end
  end

  defp sorted_values(map), do: map |> sorted_entries() |> Enum.map(&elem(&1, 1))

  defp style_values(style) when is_map(style), do: sorted_values(style)
  defp style_values(_style), do: []

  # --- bindings -------------------------------------------------------------------

  # The node entries the player resolves (`resolveOption`): `when`, a group's `context`,
  # and each entry of `style`, of a `$styles` entry's style, of the opts its component
  # reads and of the entries it reads inside a key or opt (`keyEntries`, `optEntries`) or
  # inside the entries of the arrays an opt resolves to (`optItems`).
  # Ignored keys, opts and entries are never resolved, so they hold no bindings to check.
  defp bindings(acc, node, spec, path) do
    reads = @node_keys ++ (spec["keys"] || [])
    all = fn _key -> true end
    key_entries = spec["keyEntries"] || %{}
    opt_entries = spec["optEntries"] || %{}
    opt_items = spec["optItems"] || %{}
    opt_styles = spec["optStyles"] || %{}

    for key <- sorted_keys(node), key in reads, reduce: acc do
      acc ->
        value = node[key]
        at = join(path, key)

        case key do
          key when key in ~w(when context) ->
            binding(acc, value, at, node, true)

          key when is_map_key(key_entries, key) ->
            binding_values(acc, value, at, node, all, key_entries[key])

          "style" ->
            binding_values(acc, value, at, node, all)

          "opts" when is_map(value) ->
            for {opt, option} <- sorted_entries(value), reduce: acc do
              acc ->
                cond do
                  shadowed_opt?(spec, value, opt) ->
                    acc

                  is_map_key(opt_entries, opt) ->
                    binding_values(acc, option, join(at, opt), node, all, opt_entries[opt])

                  # The arrays it resolves to are data: only their entries' fields resolve
                  # (the walk above already checks a list's items).
                  is_map_key(opt_items, opt) ->
                    acc = binding(acc, option, join(at, opt), node, true)

                    for {entry, entry_at, false} <- opt_item_entries(node, spec, opt, path),
                        field <- sorted_keys(Map.take(entry, opt_items[opt])),
                        reduce: acc do
                      acc ->
                        if is_map_key(opt_styles[opt] || %{}, field),
                          do: binding_values(acc, entry[field], join(entry_at, field), node, all),
                          else: binding(acc, entry[field], join(entry_at, field), node, true)
                    end

                  opt in (spec["opts"] || []) ->
                    binding(acc, option, join(at, opt), node, opt in (spec["dataOpts"] || []))

                  true ->
                    acc
                end
            end

          "$styles" ->
            for {entry, i} <- styles_entries(node, spec), reduce: acc do
              acc -> binding_values(acc, entry["style"], join(at, [i, "style"]), node, all)
            end

          _key ->
            acc
        end
    end
  end

  # `data` tells the entries whose resolved values are data, not bindings; `known`, when
  # given, the only entries the player reads.
  defp binding_values(acc, map, path, node, data, known \\ nil)

  defp binding_values(acc, map, path, node, data, known) when is_map(map) do
    for {key, value} <- sorted_entries(map), known == nil or key in known, reduce: acc do
      acc -> binding(acc, value, join(path, key), node, data.(key))
    end
  end

  defp binding_values(acc, _value, _path, _node, _data, _known), do: acc

  # `data`: a list or plain map this value resolves to is data, not bindings (a group's
  # `context` and the player's other `resolveOption` results keep it as is; only list
  # `items` resolve nested bindings). It carries on to the binding's resolved values
  # (case values, then/else, first entries, list item).
  defp binding(acc, value, path, node, data) when is_map(value) do
    if data and binding_kind(value) == nil,
      do: acc,
      else: map_binding(acc, value, path, node, data)
  end

  defp binding(acc, value, _path, _node, true) when is_list(value), do: acc

  defp binding(acc, value, path, node, false) when is_list(value) do
    value
    |> Enum.with_index()
    |> Enum.reduce(acc, fn {child, i}, acc -> binding(acc, child, join(path, i), node, false) end)
  end

  defp binding(acc, _value, _path, _node, _data), do: acc

  defp map_binding(acc, value, path, node, data) do
    acc =
      acc
      |> binding_shape(binding_kind(value), value, path, node)
      |> string_key(value, path)

    acc =
      case value do
        %{"fmt" => fmt} when is_binary(fmt) ->
          for {key, _formatters} <- fmt_segments(fmt),
              reduce: acc,
              do: (acc -> data_key(acc, key, join(path, "fmt")))

        _ ->
          acc
      end

    for {segments, child, resolved} <- child_bindings(value), reduce: acc do
      acc ->
        case segments do
          [_op, "key"] when is_binary(child) -> data_key(acc, child, join(path, segments))
          [_op, "key"] -> acc
          _segments -> binding(acc, child, join(path, segments), node, data and resolved)
        end
    end
  end

  @resolved_fields %{"cond" => ~w(then else), "list" => ~w(item)}

  # The fields of each binding spec the player reads (`resolveSwitchBinding`,
  # `resolveConditionalBinding`, `resolveListBinding`); comparison operands and list
  # options are literal.
  @spec_fields %{"switch" => ~w(cases), "cond" => ~w(then else), "list" => ~w(items where item)}

  # The spec fields the player only reads when they are lists.
  @array_fields %{"list" => ~w(items where)}

  # The values in a binding map that are bindings, with their path and whether the
  # binding resolves to them as they are. A binding only reads the field of its own kind
  # (`binding_kind`): the others are ignored. The map of a switch, cond or list is the
  # binding's spec, not a binding: its key is a path (returned as is), switch case labels
  # are values to match, and a list `where` condition only resolves its key, so only the
  # case values, then/else and the list items and item are bindings. A key binding's
  # `default` is literal data (`resolveBinding` returns it as is). A plain map's values
  # may all be bindings a component resolves (e.g. `motion`).
  defp child_bindings(value) do
    kind = binding_kind(value)

    value
    |> sorted_entries()
    |> Enum.filter(&(kind == nil or elem(&1, 0) == kind))
    |> Enum.flat_map(fn
      {op, spec} when is_map_key(@spec_fields, op) and is_map(spec) ->
        own = if Map.has_key?(spec, "key"), do: [{[op, "key"], spec["key"], false}], else: []

        own ++
          Enum.flat_map(sorted_entries(spec), fn
            {"cases", cases} when op == "switch" and is_map(cases) ->
              for {label, child} <- sorted_entries(cases),
                  do: {[op, "cases", label], child, true}

            {"where", conditions} when op == "list" and is_list(conditions) ->
              for {%{"key" => key}, i} <- Enum.with_index(conditions),
                  do: {[op, "where", i], %{"key" => key}, false}

            {field, child} ->
              array = field in Map.get(@array_fields, op, [])

              if field in @spec_fields[op] and (is_list(child) or not array),
                do: [{[op, field], child, field in Map.get(@resolved_fields, op, [])}],
                else: []
          end)

      {"first", entries} when is_list(entries) ->
        for {child, i} <- Enum.with_index(entries), do: {["first", i], child, true}

      {key, child} ->
        [{[key], child, false}]
    end)
  end

  # Whether a value holds no binding, so it renders as it is: a map that is not a binding
  # prints as @object, whatever it holds.
  defp binding_free?(value) when is_list(value), do: Enum.all?(value, &binding_free?/1)
  defp binding_free?(value) when is_map(value), do: binding_kind(value) == nil
  defp binding_free?(_value), do: true

  # The binding a map resolves as, in the precedence of `resolveOption` (binding.ts).
  defp binding_kind(%{"fmt" => fmt}) when is_binary(fmt), do: "fmt"
  defp binding_kind(%{"list" => list}) when is_map(list), do: "list"
  defp binding_kind(%{"first" => first}) when is_list(first), do: "first"
  defp binding_kind(%{"switch" => _}), do: "switch"
  defp binding_kind(%{"cond" => _}), do: "cond"
  defp binding_kind(%{"concat" => parts}) when is_list(parts), do: "concat"
  defp binding_kind(%{"key" => _}), do: "key"
  defp binding_kind(_value), do: nil

  # The fields the player reads without checking them (`resolveKey` calls key.slice).
  defp binding_shape(acc, "switch", %{"switch" => switch}, path, node) do
    case switch do
      %{"key" => key, "cases" => %{"default" => _}} when is_binary(key) ->
        acc

      %{"key" => key, "cases" => cases} when is_binary(key) and is_map(cases) ->
        add(acc, finding("switch-default", join(path, "switch"), node, %{"key" => key}))

      _ ->
        malformed(acc, join(path, "switch"), node, "switch", "a string key and a cases object")
    end
  end

  defp binding_shape(acc, "cond", %{"cond" => %{"key" => key}}, _path, _node)
       when is_binary(key),
       do: acc

  defp binding_shape(acc, "cond", _value, path, node),
    do: malformed(acc, join(path, "cond"), node, "cond", "a string key")

  defp binding_shape(acc, "key", %{"key" => key}, _path, _node) when is_binary(key), do: acc

  defp binding_shape(acc, "key", _value, path, node),
    do: malformed(acc, join(path, "key"), node, "key", "a string key")

  # A condition with a non-string key is a malformed key binding of its own.
  defp binding_shape(acc, "list", %{"list" => %{"where" => where}}, path, node)
       when is_list(where) do
    where
    |> Enum.with_index()
    |> Enum.reduce(acc, fn
      {%{"key" => _}, _i}, acc ->
        acc

      {_condition, i}, acc ->
        malformed(
          acc,
          join(path, ["list", "where", i]),
          node,
          "list",
          "where conditions with a string key"
        )
    end)
  end

  defp binding_shape(acc, _kind, _value, _path, _node), do: acc

  defp malformed(acc, path, node, binding, expected),
    do:
      add(
        acc,
        finding("malformed-binding", path, node, %{"binding" => binding, "expected" => expected})
      )

  defp string_key(acc, %{"key" => key}, path) when is_binary(key),
    do: data_key(acc, key, join(path, "key"))

  defp string_key(acc, _map, _path), do: acc

  defp data_key({findings, keys}, "data." <> rest, path) do
    case Regex.run(~r/^[^.\[]+/, rest) do
      [key] -> {findings, [{key, path} | keys]}
      nil -> {findings, keys}
    end
  end

  defp data_key(acc, _key, _path), do: acc

  defp unbound_data_keys(keys, data_schema, data) do
    # A set, so each binding is one lookup rather than a scan of every key.
    known =
      [data_schema, data]
      |> Enum.flat_map(fn
        map when is_map(map) -> Map.keys(map)
        _ -> []
      end)
      |> MapSet.new()

    if MapSet.size(known) == 0 do
      []
    else
      keys
      |> Enum.uniq_by(&elem(&1, 0))
      |> Enum.reject(fn {key, _path} -> MapSet.member?(known, key) end)
      |> Enum.map(fn {key, path} -> finding("unbound-data-key", path, nil, %{"key" => key}) end)
    end
  end

  # --- animations -----------------------------------------------------------------

  defp animations(acc, node, type, spec, path, ctx) do
    anim_path = join(path, "animations")
    supported = spec["animations"] == true

    case node["animations"] do
      nil ->
        acc

      # The player never reads the animations of a component that ignores them.
      _list when not supported ->
        add(acc, finding("animations-ignored", anim_path, node, %{"type" => type}))

      list when not is_list(list) ->
        add(acc, finding("animation-shape", anim_path, node))

      [] ->
        acc

      list ->
        conditioned = ctx.conditioned or conditioned?(node)

        acc
        |> add_if(type == "text", finding("animated-text", anim_path, node))
        |> add_if(
          Enum.any?(style_maps(node, spec, path), fn {_p, s} -> Map.has_key?(s, "transform") end),
          finding("animation-transform-style", anim_path, node)
        )
        |> add_if(
          node["style"]
          |> style_values()
          |> own_budget_texts()
          |> Enum.any?(&String.contains?(&1, "data:image")),
          finding("animated-data-uri", anim_path, node)
        )
        |> then(fn acc ->
          list
          |> Enum.with_index()
          |> Enum.reduce(acc, fn {animation, i}, acc ->
            animation(acc, animation, join(anim_path, i), node, conditioned)
          end)
        end)
    end
  end

  defp animation(acc, animation, path, node, conditioned) do
    if valid_animation?(animation) do
      init = if is_map(animation["init"]), do: animation["init"], else: %{}
      repeat = init["repeat"]
      one_shot = repeat in [nil, 0, false]

      problems =
        if repeat == -1 do
          [
            {"coast", animation["coast"] != true},
            {"start", Map.has_key?(animation, "start")},
            {"repeatDelay", Map.has_key?(init, "repeatDelay")}
          ]
          |> Enum.filter(&elem(&1, 1))
          |> Enum.map(&elem(&1, 0))
        else
          []
        end

      properties =
        for frame <- animation["keyframes"],
            kind <- ~w(from set to),
            is_map(frame[kind]),
            property <- sorted_keys(frame[kind]),
            property not in @animation_properties,
            uniq: true,
            do: property

      acc =
        Enum.reduce(problems, acc, fn problem, acc ->
          add(acc, finding("perpetual-loop", path, node, %{"problem" => problem}))
        end)
        |> add_if(one_shot and conditioned, finding("one-shot-conditioned", path, node))

      Enum.reduce(properties, acc, fn property, acc ->
        add(acc, finding("animation-property", path, node, %{"property" => property}))
      end)
    else
      add(acc, finding("animation-shape", path, node))
    end
  end

  defp valid_animation?(%{"keyframes" => [_ | _] = frames}),
    do: Enum.all?(frames, &valid_keyframe?/1)

  defp valid_animation?(_animation), do: false

  defp valid_keyframe?(frame) when is_map(frame),
    do: Enum.any?(~w(from to set), &is_map(frame[&1]))

  defp valid_keyframe?(_frame), do: false

  defp conditioned?(node), do: Map.has_key?(node, "when") or Map.has_key?(node, "filter")

  # The pages of an activeOnly list mount with their own timelines, so their one-shot
  # animations play from each page's start even when the list itself mounted late.
  defp page_local?(node, %{"list" => true}),
    do: match?(%{"opts" => %{"activeOnly" => true}}, node)

  defp page_local?(_node, _spec), do: false

  # --- media and children ---------------------------------------------------------

  defp video(acc, node, %{"video" => true}, path, %{video_rule: rule}) when is_binary(rule),
    do: add(acc, finding(rule, path, node))

  defp video(acc, _node, _spec, _path, _ctx), do: acc

  defp child_nodes(node, %{"children" => "components"}),
    do: if(is_list(node["components"]), do: node["components"], else: [])

  defp child_nodes(node, %{"children" => "component"}), do: [node["component"]]
  defp child_nodes(_node, _spec), do: []

  # How many copies of its children a node mounts at once. Scrollers duplicate their
  # items and lists mount every page, except a paginated list showing one active page of
  # one item, plus the next page while it slides in (`active-pages.tsx`).
  defp mounted_copies(%{"scroller" => true}, _opts), do: @many_videos

  defp mounted_copies(%{"list" => true}, %{"activeOnly" => true} = opts) do
    cond do
      active_page_size(opts["pageSize"]) != 1 -> @many_videos
      opts["transition"] |> own_budget_texts() |> Enum.any?(&two_page_transition?/1) -> 2
      true -> 1
    end
  end

  defp mounted_copies(%{"list" => true}, _opts), do: @many_videos
  defp mounted_copies(_spec, _opts), do: 1

  # Slides and fades mount the next page while it enters.
  defp two_page_transition?(text), do: renders?(text, "slide-left") or renders?(text, "fade")

  # The items per page of an activeOnly list with a literal `pageSize`, as the player
  # pages them (`active-pages.tsx`): unset (JavaScript falsy) uses the default; nil for a
  # bound one.
  defp active_page_size(size) when size in [nil, false, 0, ""], do: @active_page_size
  defp active_page_size(size) when is_number(size), do: max(1, floor(size))
  defp active_page_size(_size), do: nil

  # Whether a rendered text, whose @unknown parts can be anything, can be `target`.
  defp renders?(text, target) do
    case String.split(text, @unknown) do
      [whole] ->
        whole == target

      [first | rest] ->
        {middle, [last]} = Enum.split(rest, -1)
        to = byte_size(target) - byte_size(last)

        to >= byte_size(first) and String.starts_with?(target, first) and
          String.ends_with?(target, last) and
          pieces_fit?(Enum.reject(middle, &(&1 == "")), target, byte_size(first), to)
    end
  end

  # Whether the pieces occur in order in `target` between the byte offsets.
  defp pieces_fit?([], _target, _from, _to), do: true

  defp pieces_fit?([piece | rest], target, from, to) do
    case :binary.match(target, piece, scope: {from, to - from}) do
      {at, size} -> pieces_fit?(rest, target, at + size, to)
      :nomatch -> false
    end
  end

  # The videos a node mounts at once, at most @many_videos, and the counts of its
  # child_nodes as a tuple: `{count, children}`. Counted once, bottom-up, so the walk
  # reads each node's count instead of recounting its subtree.
  defp video_counts(%{"type" => type} = node) when is_binary(type) do
    case @components[type] do
      nil -> {0, {}}
      %{"deprecated" => replacement} -> video_counts(node, @components[replacement])
      spec -> video_counts(node, spec)
    end
  end

  defp video_counts(_node), do: {0, {}, %{}}

  defp video_counts(node, %{"video" => true}), do: {1, {}, required_values(node)}

  defp video_counts(node, spec) do
    counts = node |> child_nodes(spec) |> Enum.map(&video_counts/1)
    videos = mounted_videos(counts, spec, node["opts"])

    {min(@many_videos, videos * mounted_copies(spec, node["opts"])), List.to_tuple(counts),
     video_requirements(node, counts)}
  end

  # The values keys must equal for any video of a node to mount: its own, and those every
  # child with videos requires of the template config or globals (not of the context,
  # `$`, which can differ between a node and its children).
  defp video_requirements(node, counts) do
    inherited =
      case for {count, _, requires} <- counts, count > 0, do: requires do
        [] ->
          %{}

        [first | rest] ->
          for {key, value} <- first,
              not String.starts_with?(key, "$"),
              Enum.all?(rest, &(Map.fetch(&1, key) == {:ok, value})),
              into: %{},
              do: {key, value}
      end

    Map.merge(inherited, required_values(node))
  end

  # The videos of the children that can mount at once. A `limit` opt mounts at most that
  # many (`group.tsx`), and siblings whose videos need the same key to equal different
  # values never show them together (`isVisible`), so only the worst value of each such
  # key counts, and the key that shows fewest wins.
  defp mounted_videos(counts, spec, opts) do
    limit =
      case opts do
        %{"limit" => limit} when is_number(limit) and limit >= 0 ->
          if "limit" in (spec["opts"] || []), do: floor(limit), else: :infinity

        _opts ->
          :infinity
      end

    # Histograms: how many children mount each count of videos (count => children).
    all = counts |> Enum.map(&elem(&1, 0)) |> Enum.frequencies()

    by_key =
      for {count, _, requires} <- counts,
          count > 0,
          {key, value} <- requires,
          reduce: %{} do
        by_key ->
          update_in(by_key, [Access.key(key, %{}), Access.key(value, %{})], fn histogram ->
            Map.update(histogram, count, 1, &(&1 + 1))
          end)
      end

    Enum.reduce(by_key, top_videos(all, limit), fn {_key, classes}, videos ->
      keyed = classes |> Map.values() |> Enum.reduce(%{}, &merge_histograms(&2, &1, 1))

      worst =
        classes
        |> Map.values()
        |> Enum.map(&(all |> merge_histograms(keyed, -1) |> merge_histograms(&1, 1)))
        |> Enum.map(&top_videos(&1, limit))
        |> Enum.max()

      min(videos, worst)
    end)
  end

  defp merge_histograms(histogram, other, sign),
    do:
      Map.merge(histogram, Map.new(other, fn {k, n} -> {k, sign * n} end), fn _, a, b -> a + b end)

  # The videos of the `limit` children that mount the most, by histogram.
  defp top_videos(histogram, limit) do
    @many_videos..1//-1
    |> Enum.reduce({0, limit}, fn count, {videos, left} ->
      n = min(left, Map.get(histogram, count, 0))
      {videos + n * count, if(left == :infinity, do: left, else: left - n)}
    end)
    |> elem(0)
  end

  # The values a node's keys must equal for it to show: its `filter`'s scalar entries,
  # and a `when` that is only a cond on `eq` with a present `then` and an absent `else`
  # (`isVisible`, `resolveConditionalBinding`).
  defp required_values(node) when is_map(node) do
    values =
      case node["filter"] do
        filter when is_map(filter) ->
          for {key, value} <- filter, comparable?(value), into: %{}, do: {key, scalar_key(value)}

        _ ->
          %{}
      end

    case node["when"] do
      %{"cond" => %{"key" => key, "eq" => eq} = cond} = whn
      when map_size(whn) == 1 and is_binary(key) and not is_map_key(values, key) and
             not is_nil(eq) ->
        if comparable?(eq) and not Enum.any?(~w(gte gt lte lt), &Map.has_key?(cond, &1)) and
             present_literal?(cond["then"]) and absent_literal?(cond["else"]),
           do: Map.put(values, key, scalar_key(eq)),
           else: values

      _ ->
        values
    end
  end

  defp required_values(_node), do: %{}

  # Numbers compare alike in both implementations below `exactNumbers`.
  defp comparable?(value),
    do: scalar?(value) and not (is_number(value) and abs(value) >= @exact_numbers)

  # JavaScript compares 1 and 1.0 (and -0.0 and 0) as equal.
  defp scalar_key(value) when is_float(value) and trunc(value) == value, do: trunc(value)
  defp scalar_key(value), do: value

  # A literal `isPresent` accepts, or one it rejects (`visibility.ts`).
  defp present_literal?(value),
    do:
      value == true or (is_number(value) and value != 0) or
        (is_binary(value) and not blank?(value))

  defp absent_literal?(value),
    do:
      value in [nil, false] or (is_number(value) and value == 0) or
        (is_binary(value) and blank?(value))

  defp blank?(text), do: Regex.match?(~r/\A#{@space}*\z/u, text)

  defp children(acc, node, type, spec, path, ctx) do
    {count, counts, _} = ctx.videos
    overflows = count > @video_decoders

    child_ctx = %{
      ctx
      | root: false,
        conditioned: not page_local?(node, spec) and (ctx.conditioned or conditioned?(node)),
        # Every ancestor counts: a single-page list inside a scroller is still repeated,
        # and the whole template shares the decoders.
        video_rule:
          if(overflows and (spec["list"] == true or spec["scroller"] == true),
            do: "video-in-list",
            else: ctx.video_rule || if(overflows, do: "too-many-videos")
          )
    }

    case spec["children"] do
      "components" ->
        case Map.get(node, "components", []) do
          components when is_list(components) ->
            components
            |> Enum.with_index()
            |> Enum.reduce(acc, fn
              {child, i}, acc when is_map(child) ->
                walk(
                  child,
                  join(path, ["components", i]),
                  %{child_ctx | videos: elem(counts, i)},
                  acc
                )

              {_child, i}, acc ->
                add(acc, children_finding(path, ["components", i], node, type))
            end)

          _ ->
            add(acc, children_finding(path, ["components"], node, type))
        end

      "component" ->
        case node["component"] do
          child when is_map(child) ->
            walk(child, join(path, "component"), %{child_ctx | videos: elem(counts, 0)}, acc)

          _ ->
            add(acc, children_finding(path, ["component"], node, type))
        end

      nil ->
        acc
    end
  end

  defp children_finding(path, segments, node, type) do
    expected =
      if segments == ["component"], do: "one component object", else: "a components array"

    finding("children", join(path, segments), node, %{"type" => type, "expected" => expected})
  end

  # --- widget level ---------------------------------------------------------------

  # Nesting levels of maps and lists (`jsonStats`).
  defp json_depth(value) when is_map(value) and not is_struct(value),
    do: 1 + Enum.reduce(value, 0, fn {_key, item}, depth -> max(depth, json_depth(item)) end)

  defp json_depth(value) when is_list(value),
    do: 1 + Enum.reduce(value, 0, &max(&2, json_depth(&1)))

  defp json_depth(_value), do: 0

  defp template_size(template) do
    bytes = template |> Jason.encode!() |> byte_size()

    if bytes > @max_template_bytes,
      do: [
        finding("template-size", "/template", nil, %{
          "bytes" => bytes,
          "limit" => @max_template_bytes
        })
      ],
      else: []
  end

  defp fonts(fonts) when is_list(fonts) do
    for {font, i} <- Enum.with_index(fonts),
        is_map(font),
        font = normalize(font),
        font["optional"] != true,
        do: finding("font-required", "/fonts/#{i}", nil, %{"name" => font["name"]})
  end

  defp fonts(_fonts), do: []

  # --- helpers --------------------------------------------------------------------

  defp finding(rule, path, node, params \\ %{}) do
    %{
      severity: String.to_existing_atom(@rules[rule]["severity"]),
      rule: rule,
      path: path,
      node_name: node_name(node),
      message_key: "templateLint." <> rule,
      params: params
    }
  end

  defp node_name(%{"name" => name}) when is_binary(name), do: name
  defp node_name(_node), do: nil

  defp add({findings, keys}, finding), do: {[finding | findings], keys}
  defp add_if(acc, true, finding), do: add(acc, finding)
  defp add_if(acc, _false, _finding), do: acc

  # Keys sort by UTF-16 code units, as JavaScript sorts them.
  defp sorted_keys(map), do: map |> Map.keys() |> Enum.map(&to_string/1) |> Enum.sort_by(&utf16/1)

  defp sorted_entries(map),
    do: map |> Enum.map(fn {k, v} -> {to_string(k), v} end) |> Enum.sort_by(&utf16(elem(&1, 0)))

  defp utf16(text), do: :unicode.characters_to_binary(text, :utf8, :utf16)

  defp join(path, segments) when is_list(segments), do: Enum.reduce(segments, path, &join(&2, &1))
  defp join(path, segment) when is_integer(segment), do: "#{path}/#{segment}"

  defp join(path, segment) do
    "#{path}/" <>
      (segment |> to_string() |> String.replace("~", "~0") |> String.replace("/", "~1"))
  end
end
