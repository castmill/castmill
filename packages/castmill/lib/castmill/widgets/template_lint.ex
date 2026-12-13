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
  @max_template_bytes @table["limits"]["templateBytes"]
  @css_candidates @table["limits"]["cssCandidates"]
  @rendered_bytes @table["limits"]["renderedBytes"]
  @render_budget {__MODULE__, :render_budget}
  @too_complex {__MODULE__, :too_complex}
  @video_decoders @table["limits"]["videoDecoders"]
  # Video counts stop here: more than the decoders.
  @many_videos @video_decoders + 1
  # A value only known on the player: css patterns never read it as a token.
  @unknown @table["opaque"]

  @doc "The shared rule table (the decoded rules.json)."
  def table, do: @table

  @doc """
  Lints a widget: a map (string or atom keys) or a `Castmill.Widgets.Widget`.

  Options:
    * `:data` - sample data; its keys count as bound data keys (see `unbound-data-key`).
  """
  def check(widget, opts \\ []) do
    widget = normalize(widget)
    template = widget["template"]
    font_scale = is_map(template) and template["fontScale"] == true

    ctx = %{
      conditioned: false,
      too_many_videos: false,
      font_scale: font_scale,
      root: true,
      css: css_rules()
    }

    {findings, data_keys} =
      if is_map(template) do
        Process.put(@render_budget, @rendered_bytes)

        try do
          walk(template, "/template", ctx, {[], []})
        catch
          @too_complex ->
            limit = %{"limit" => @rendered_bytes}
            {[finding("bindings-too-complex", "/template", nil, limit)], []}
        after
          Process.delete(@render_budget)
        end
      else
        {[finding("unknown-type", "/template", nil, %{"type" => nil})], []}
      end

    Enum.reverse(findings) ++
      unbound_data_keys(Enum.reverse(data_keys), widget["data_schema"], opts[:data]) ++
      template_size(template) ++ fonts(widget["fonts"])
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

  # The `style` maps of the entries of `optStyles` opts (layout containers).
  defp opt_style_maps(%{"opts" => opts}, spec, path) when is_map(opts) do
    for opt <- spec["optStyles"] || [],
        is_list(opts[opt]),
        {entry, i} <- Enum.with_index(opts[opt]),
        is_map(entry) and is_map(entry["style"]),
        do: {join(path, ["opts", opt, i, "style"]), entry["style"]}
  end

  defp opt_style_maps(_node, _spec, _path), do: []

  defp css(acc, node, spec, path, ctx) do
    for {style_path, style} <- style_maps(node, spec, path) ++ opt_style_maps(node, spec, path),
        prop <- sorted_keys(style),
        reduce: acc do
      acc ->
        value = style[prop]
        prop_path = join(style_path, prop)
        texts = value |> texts() |> Enum.map(&css_text/1)

        acc =
          for {rule, properties, values, font_scale_only} <- ctx.css,
              not font_scale_only or ctx.font_scale,
              feature <- css_features(prop, texts, properties, values),
              reduce: acc do
            acc ->
              add(
                acc,
                finding(rule, prop_path, node, %{"property" => prop, "feature" => feature})
              )
          end

        if prop == "font-family" and is_binary(value) and not generic_fallback?(value),
          do: add(acc, finding("font-stack", prop_path, node, %{"value" => value})),
          else: acc
    end
  end

  defp css_features(prop, texts, properties, values) do
    if(property?(properties, prop), do: [prop], else: []) ++
      for {name, regex, only} <- values,
          only == nil or property?(only, prop),
          Enum.any?(texts, &Regex.match?(regex, &1)),
          do: name
  end

  # A css property name ending in `*` matches every property with that prefix.
  defp property?(names, prop) do
    Enum.any?(names, fn name ->
      if String.ends_with?(name, "*"),
        do: String.starts_with?(prop, String.trim_trailing(name, "*")),
        else: name == prop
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

  # The CSS text patterns read: ASCII lowercased, with url(...) contents (closed or not)
  # and quoted strings blanked, so URLs, data URIs and font names never look like tokens.
  defp css_text(text) do
    text = String.downcase(text, :ascii)

    text =
      Regex.replace(
        ~r/url\(([ \t\n\r\f]*"[^"]*"[ \t\n\r\f]*|[ \t\n\r\f]*'[^']*'[ \t\n\r\f]*|[^)]*)(\)|$)/,
        text,
        "url()"
      )

    Regex.replace(~r/"[^"]*"|'[^']*'/, text, ~s(""))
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

  # The texts a style value can render: literals, and for bindings their possible outputs
  # in the precedence of `resolveOption` (binding.ts): a key's value (@unknown or "") or
  # default, switch cases ("" when none applies), cond branches ("" when missing), `first`
  # and `list` entries, and for `concat` and `fmt` every combination of their parts (a fmt
  # placeholder renders @unknown or the `default`s it can reach, and an empty one empties
  # the fmt), never key paths, formatter syntax or comparison operands. Other maps are
  # resolved deeply. Switches on the same key pick the same case.
  defp texts(value),
    do: value |> assignments() |> Enum.flat_map(&renderings(value, &1)) |> Enum.uniq()

  # Every combination of the cases of the keys several switches read: a label, or none
  # (nil, so `default`). Keys that would make more than `cssCandidates` combinations pick
  # cases independently (more texts, never fewer).
  defp assignments(value) do
    found = switches(value)
    reads = Enum.frequencies_by(found, &elem(&1, 0))

    labels =
      Enum.reduce(found, %{}, fn {key, cases}, acc ->
        labels = Enum.uniq(Map.get(acc, key, [nil]) ++ cases) -- ["default"]
        Map.put(acc, key, labels)
      end)

    for key <- sorted_keys(reads), reduce: [%{}] do
      all ->
        if reads[key] < 2 or length(all) * length(labels[key]) > @css_candidates,
          do: all,
          else: for(at <- all, label <- labels[key], do: Map.put(at, key, label))
    end
  end

  # Every switch in a value: its key and case labels.
  defp switches(value) when is_list(value), do: Enum.flat_map(value, &switches/1)

  defp switches(value) when is_map(value) do
    own =
      case value do
        %{"switch" => %{"key" => key, "cases" => cases}} when is_binary(key) and is_map(cases) ->
          [{key, sorted_keys(cases)}]

        _value ->
          []
      end

    own ++ Enum.flat_map(sorted_values(value), &switches/1)
  end

  defp switches(_value), do: []

  defp renderings(value, _at) when is_binary(value), do: [value]
  defp renderings(value, _at) when is_number(value), do: [number_text(value)]
  defp renderings(value, _at) when is_boolean(value), do: [to_string(value)]
  defp renderings(value, at) when is_list(value), do: union(value, at)

  defp renderings(%{"fmt" => fmt}, _at) when is_binary(fmt) do
    case TemplateBindings.segments(fmt) do
      {:ok, segments} ->
        outputs = Enum.map(segments, &fmt_output/1)
        empty = if Enum.any?(outputs, &("" in &1)), do: [""], else: []
        Enum.uniq(combine(Enum.map(outputs, &(&1 -- [""]))) ++ empty)

      {:error, _message} ->
        []
    end
  end

  # A list item reads its `$` keys from each element, not the outer context.
  defp renderings(%{"list" => list}, at) when is_map(list),
    do:
      union(
        [list["items"], list["item"], list["join"]],
        Map.reject(at, fn {key, _label} -> String.starts_with?(key, "$") end)
      )

  defp renderings(%{"first" => first}, at) when is_list(first), do: union(first, at)

  defp renderings(%{"switch" => %{"cases" => cases} = switch}, at) when is_map(cases) do
    key = switch["key"]
    fallback = if Map.has_key?(cases, "default"), do: [], else: [""]

    cond do
      not (is_binary(key) and Map.has_key?(at, key)) ->
        Enum.uniq(union(sorted_values(cases), at) ++ fallback)

      Map.has_key?(cases, at[key]) ->
        renderings(cases[at[key]], at)

      fallback == [] ->
        renderings(cases["default"], at)

      true ->
        fallback
    end
  end

  defp renderings(%{"switch" => _}, _at), do: []

  defp renderings(%{"cond" => cond}, at),
    do: if(is_map(cond), do: union([cond["then"], cond["else"]], at), else: [])

  defp renderings(%{"concat" => parts}, at) when is_list(parts),
    do: parts |> Enum.map(&renderings(&1, at)) |> combine()

  defp renderings(%{"key" => _} = binding, at),
    do: Enum.uniq([@unknown, "" | renderings(binding["default"], at)])

  defp renderings(value, at) when is_map(value), do: union(sorted_values(value), at)
  # Nothing (a missing cond branch or default) renders "" in a concat.
  defp renderings(_value, _at), do: [""]

  defp union(values, at), do: values |> Enum.flat_map(&renderings(&1, at)) |> Enum.uniq()

  # Every concatenation of one candidate per part, in order, stopping at `cssCandidates`,
  # plus enough concatenations that every candidate of every part renders in at least
  # one (the k-th of each part, cycling). A part that renders nothing renders "" (as in
  # `resolveConcatBinding`).
  defp combine(parts) do
    choices = Enum.map(parts, fn texts -> if texts == [], do: [""], else: texts end)

    product =
      Enum.reduce(choices, [""], fn texts, heads ->
        heads
        |> Stream.flat_map(fn head -> Stream.map(texts, &[head | &1]) end)
        |> Enum.take(@css_candidates)
      end)

    tuples = Enum.map(choices, &List.to_tuple/1)
    longest = tuples |> Enum.map(&tuple_size/1) |> Enum.max(fn -> 0 end)

    covering =
      for k <- 0..(longest - 1)//1,
          do: spend(Enum.map_join(tuples, &elem(&1, rem(k, tuple_size(&1)))))

    Enum.uniq(Enum.map(product, &spend(IO.iodata_to_binary(&1))) ++ covering)
  end

  # Rendering stops when it would build more text than `renderedBytes`.
  defp spend(text) do
    left = Process.get(@render_budget) - byte_size(text)
    if left < 0, do: throw(@too_complex)
    Process.put(@render_budget, left)
    text
  end

  # Integers render exactly; other numbers only keep their shape (digits and a decimal
  # point), so both implementations print them alike.
  defp number_text(value) do
    whole = trunc(value)

    cond do
      abs(whole) >= 1_000_000_000_000_000 -> "0"
      whole == value -> Integer.to_string(whole)
      true -> Integer.to_string(whole) <> ".5"
    end
  end

  defp fmt_output(text) when is_binary(text), do: [text]

  # A placeholder renders @unknown or a `default` it reaches: one applied while the value
  # can be empty. Other formatters keep the texts (their shape) but can empty them. ""
  # marks a placeholder that can end empty.
  defp fmt_output({_path, formatters}) do
    {outputs, empty} =
      Enum.reduce(formatters, {[@unknown], true}, fn
        {"default", [text]}, {outputs, true} ->
          if text == "", do: {outputs, true}, else: {Enum.uniq(outputs ++ [text]), false}

        {"default", [_text]}, state ->
          state

        _formatter, {outputs, _empty} ->
          {outputs, true}
      end)

    if empty, do: outputs ++ [""], else: outputs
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

  # Only `when` and `context` are bindings themselves; the other node maps (style, opts,
  # editable, filter) hold one value or binding per entry.
  @binding_node_keys ~w(when context)

  defp bindings(acc, node, spec, path) do
    for key <- sorted_keys(node), key != spec["children"], reduce: acc do
      acc ->
        value = node[key]

        if is_map(value) and key not in @binding_node_keys,
          do: binding_values(acc, value, join(path, key), node),
          else: binding(acc, value, join(path, key), node)
    end
  end

  defp binding_values(acc, map, path, node) do
    for {key, value} <- sorted_entries(map), reduce: acc do
      acc -> binding(acc, value, join(path, key), node)
    end
  end

  defp binding(acc, value, path, node) when is_map(value) do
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

    for {key, child} <- sorted_entries(value), reduce: acc do
      acc -> operand(acc, key, child, join(path, key), node)
    end
  end

  defp binding(acc, value, path, node) when is_list(value) do
    value
    |> Enum.with_index()
    |> Enum.reduce(acc, fn {child, i}, acc -> binding(acc, child, join(path, i), node) end)
  end

  defp binding(acc, _value, _path, _node), do: acc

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

  # The object of a switch, cond or list is the binding's spec, not a binding: its key is
  # a path and switch case labels are values to match, so only the values are bindings.
  defp operand(acc, op, spec, path, node) when op in ~w(switch cond list) and is_map(spec) do
    acc = string_key(acc, spec, path)

    for {key, child} <- sorted_entries(spec), key != "key", reduce: acc do
      acc ->
        if op == "switch" and key == "cases" and is_map(child),
          do: binding_values(acc, child, join(path, key), node),
          else: binding(acc, child, join(path, key), node)
    end
  end

  defp operand(acc, _key, child, path, node), do: binding(acc, child, path, node)

  defp data_key({findings, keys}, "data." <> rest, path) do
    case Regex.run(~r/^[^.\[]+/, rest) do
      [key] -> {findings, [{key, path} | keys]}
      nil -> {findings, keys}
    end
  end

  defp data_key(acc, _key, _path), do: acc

  defp unbound_data_keys(keys, data_schema, data) do
    known =
      Enum.flat_map([data_schema, data], fn
        map when is_map(map) -> Map.keys(map)
        _ -> []
      end)

    if known == [] do
      []
    else
      keys
      |> Enum.uniq_by(&elem(&1, 0))
      |> Enum.reject(fn {key, _path} -> key in known end)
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

      list when not is_list(list) ->
        add(acc, finding("animation-shape", anim_path, node))

      _list when not supported ->
        add(acc, finding("animations-ignored", anim_path, node, %{"type" => type}))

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
          |> texts()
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

  # --- media and children ---------------------------------------------------------

  defp video(acc, node, spec, path, ctx),
    do:
      add_if(
        acc,
        spec["video"] == true and ctx.too_many_videos,
        finding("video-in-list", path, node)
      )

  defp child_nodes(node, %{"children" => "components"}),
    do: if(is_list(node["components"]), do: node["components"], else: [])

  defp child_nodes(node, %{"children" => "component"}), do: [node["component"]]
  defp child_nodes(_node, _spec), do: []

  # How many copies of its children a node mounts at once. Scrollers duplicate their
  # items and lists mount every page, except a paginated list showing one active page of
  # one item, plus the next page while it slides in (`active-pages.tsx`).
  defp mounted_copies(%{"scroller" => true}, _opts), do: @many_videos

  defp mounted_copies(%{"list" => true}, %{"activeOnly" => true, "pageSize" => size} = opts)
       when size == 1 do
    if opts["transition"] |> texts() |> Enum.any?(&renders?(&1, "slide-left")),
      do: 2,
      else: 1
  end

  defp mounted_copies(%{"list" => true}, _opts), do: @many_videos
  defp mounted_copies(_spec, _opts), do: 1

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

  # The videos a node mounts at once, at most @many_videos.
  defp mounted_videos(%{"type" => type} = node) when is_binary(type) do
    case @components[type] do
      nil -> 0
      %{"deprecated" => replacement} -> mounted_videos(node, @components[replacement])
      spec -> mounted_videos(node, spec)
    end
  end

  defp mounted_videos(_node), do: 0

  defp mounted_videos(_node, %{"video" => true}), do: 1

  defp mounted_videos(node, spec) do
    videos = node |> child_nodes(spec) |> Enum.map(&mounted_videos/1) |> Enum.sum()
    min(@many_videos, videos * mounted_copies(spec, node["opts"]))
  end

  defp children(acc, node, type, spec, path, ctx) do
    child_ctx = %{
      ctx
      | root: false,
        conditioned: ctx.conditioned or conditioned?(node),
        # Every ancestor counts: a single-page list inside a scroller is still repeated.
        too_many_videos:
          ctx.too_many_videos or
            ((spec["list"] == true or spec["scroller"] == true) and
               mounted_videos(node) > @video_decoders)
    }

    case spec["children"] do
      "components" ->
        case Map.get(node, "components", []) do
          components when is_list(components) ->
            components
            |> Enum.with_index()
            |> Enum.reduce(acc, fn
              {child, i}, acc when is_map(child) ->
                walk(child, join(path, ["components", i]), child_ctx, acc)

              {_child, i}, acc ->
                add(acc, children_finding(path, ["components", i], node, type))
            end)

          _ ->
            add(acc, children_finding(path, ["components"], node, type))
        end

      "component" ->
        case node["component"] do
          child when is_map(child) -> walk(child, join(path, "component"), child_ctx, acc)
          _ -> add(acc, children_finding(path, ["component"], node, type))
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
