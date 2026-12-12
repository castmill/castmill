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
      multi_list: false,
      font_scale: font_scale,
      root: true,
      css: css_rules()
    }

    {findings, data_keys} =
      if is_map(template) do
        walk(template, "/template", ctx, {[], []})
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
        ["", "## CSS that old players reject or ignore", "" | css] ++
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

  defp css(acc, node, spec, path, ctx) do
    for {style_path, style} <- style_maps(node, spec, path),
        prop <- sorted_keys(style),
        reduce: acc do
      acc ->
        value = style[prop]
        prop_path = join(style_path, prop)
        texts = value |> strings() |> Enum.map(&Regex.replace(~r/url\([^)]*\)/, &1, "url()"))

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
    if(prop in properties, do: [prop], else: []) ++
      for {name, regex, only} <- values,
          only == nil or prop in only,
          Enum.any?(texts, &Regex.match?(regex, &1)),
          do: name
  end

  # Regexes cannot live in module attributes, so they are compiled once per check.
  defp css_rules do
    for {id, properties, values, font_scale_only} <- @css_rules do
      {id, properties,
       Enum.map(values, fn {name, p, only} -> {name, Regex.compile!(p), only} end),
       font_scale_only}
    end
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

  # The strings a style value can render: literals and the value-producing parts of
  # bindings (defaults, cases, branches...), in the engine's precedence (`resolveOption`
  # in binding.ts), never key paths or comparison operands. Other maps (`list` items)
  # are resolved deeply, so all their values count.
  defp strings(value) when is_binary(value), do: [value]
  defp strings(value) when is_list(value), do: Enum.flat_map(value, &strings/1)
  defp strings(%{"fmt" => fmt}) when is_binary(fmt), do: [fmt]

  defp strings(%{"list" => list}) when is_map(list),
    do: strings([list["items"], list["item"], list["join"]])

  defp strings(%{"first" => first}) when is_list(first), do: strings(first)

  defp strings(%{"switch" => switch}),
    do:
      if(is_map(switch) and is_map(switch["cases"]),
        do: strings(Map.values(switch["cases"])),
        else: []
      )

  defp strings(%{"cond" => cond}),
    do: if(is_map(cond), do: strings([cond["then"], cond["else"]]), else: [])

  defp strings(%{"concat" => parts}) when is_list(parts), do: strings(parts)
  defp strings(%{"key" => _} = binding), do: strings(binding["default"])
  defp strings(value) when is_map(value), do: strings(Map.values(value))
  defp strings(_value), do: []

  defp style_values(style) when is_map(style), do: Map.values(style)
  defp style_values(_style), do: []

  # --- bindings -------------------------------------------------------------------

  defp bindings(acc, node, spec, path) do
    children = [spec["children"]]

    for key <- sorted_keys(node), key not in children, reduce: acc do
      acc -> binding(acc, node[key], join(path, key), node)
    end
  end

  defp binding(acc, value, path, node) when is_map(value) do
    acc =
      case value do
        %{"switch" => %{"cases" => %{"default" => _}}} ->
          acc

        %{"switch" => switch} ->
          key = if is_map(switch), do: switch["key"]
          add(acc, finding("switch-default", join(path, "switch"), node, %{"key" => key}))

        _ ->
          acc
      end

    acc =
      case value do
        %{"key" => key} when is_binary(key) -> data_key(acc, key, join(path, "key"))
        _ -> acc
      end

    acc =
      case value do
        %{"fmt" => fmt} when is_binary(fmt) ->
          # "{{" and "}}" are literal braces, not placeholders.
          ~r/\{([\w$.\[\]@]+)/
          |> Regex.scan(String.replace(fmt, ~r/\{\{|\}\}/, ""), capture: :all_but_first)
          |> List.flatten()
          |> Enum.reduce(acc, &data_key(&2, &1, join(path, "fmt")))

        _ ->
          acc
      end

    for {key, child} <- sorted_entries(value), reduce: acc do
      acc -> binding(acc, child, join(path, key), node)
    end
  end

  defp binding(acc, value, path, node) when is_list(value) do
    value
    |> Enum.with_index()
    |> Enum.reduce(acc, fn {child, i}, acc -> binding(acc, child, join(path, i), node) end)
  end

  defp binding(acc, _value, _path, _node), do: acc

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
          |> strings()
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
      add_if(acc, spec["video"] == true and ctx.multi_list, finding("video-in-list", path, node))

  # A list or scroller that can show more than one child at a time (scrollers duplicate
  # their items). Only a paginated list showing one active page of one item cannot.
  defp multi_list?(spec, opts) do
    single_page? =
      spec["list"] == true and is_map(opts) and opts["activeOnly"] == true and
        opts["pageSize"] == 1

    (spec["list"] == true or spec["scroller"] == true) and not single_page?
  end

  defp children(acc, node, type, spec, path, ctx) do
    child_ctx = %{
      ctx
      | root: false,
        conditioned: ctx.conditioned or conditioned?(node),
        # Every ancestor counts: a single-page list inside a scroller is still repeated.
        multi_list: ctx.multi_list or multi_list?(spec, node["opts"])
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

  defp sorted_keys(map), do: map |> Map.keys() |> Enum.map(&to_string/1) |> Enum.sort()
  defp sorted_entries(map), do: map |> Enum.map(fn {k, v} -> {to_string(k), v} end) |> Enum.sort()

  defp join(path, segments) when is_list(segments), do: Enum.reduce(segments, path, &join(&2, &1))
  defp join(path, segment) when is_integer(segment), do: "#{path}/#{segment}"

  defp join(path, segment) do
    "#{path}/" <>
      (segment |> to_string() |> String.replace("~", "~0") |> String.replace("/", "~1"))
  end
end
