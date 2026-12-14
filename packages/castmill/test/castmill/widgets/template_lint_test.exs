defmodule Castmill.Widgets.TemplateLintTest do
  use Castmill.DataCase, async: true

  alias Castmill.Widgets.{TemplateLint, Validation, Widget}

  @cases Path.expand("../../../../player/tests/fixtures/template-lint-cases.json", __DIR__)

  defp project(findings) do
    findings
    |> Jason.encode!()
    |> Jason.decode!()
    |> Enum.map(&Map.take(&1, ~w(severity rule path node_name params)))
  end

  describe "shared cases (same report as @castmill/player/lint)" do
    %{"cases" => cases} = @cases |> File.read!() |> Jason.decode!()

    for %{"name" => name} = test_case <- cases do
      @test_case test_case
      test name do
        findings = TemplateLint.check(@test_case["widget"], data: @test_case["data"])

        assert project(findings) == @test_case["expected"]

        if messages = @test_case["messages"] do
          assert Enum.map(findings, &TemplateLint.describe/1) == messages
        end

        for finding <- findings do
          assert finding.message_key == "templateLint." <> finding.rule

          assert to_string(finding.severity) ==
                   TemplateLint.table()["rules"][finding.rule]["severity"]
        end
      end
    end

    test "cover every rule" do
      %{"cases" => cases} = @cases |> File.read!() |> Jason.decode!()
      covered = for c <- cases, f <- c["expected"], into: MapSet.new(), do: f["rule"]

      # template-size and template-depth need generated templates, see below.
      uncovered =
        TemplateLint.table()["rules"]
        |> Map.keys()
        |> Enum.reject(&(&1 in covered or &1 in ["template-size", "template-depth"]))

      assert uncovered == []
    end
  end

  test "warns about templates over the size limit" do
    limit = TemplateLint.table()["limits"]["templateBytes"]

    template = %{
      "type" => "text",
      "name" => "t",
      "opts" => %{"text" => String.duplicate("é", div(limit, 2))}
    }

    bytes = template |> Jason.encode!() |> byte_size()

    assert [
             %{
               rule: "template-size",
               severity: :warning,
               params: %{"bytes" => ^bytes, "limit" => ^limit}
             }
           ] =
             TemplateLint.check(%{template: template})
  end

  # 64 x n x n x n concatenations if each part were fully expanded.
  defp product_template(n) do
    concat =
      for {count, i} <- Enum.with_index([64, n, n, n]) do
        cases = Map.new(0..(count - 1), &{"c#{&1}", " #{&1}em"})
        %{"switch" => %{"key" => "options.s#{i}", "cases" => Map.put(cases, "default", " 0em")}}
      end

    %{
      "type" => "group",
      "name" => "root",
      "style" => %{"margin" => %{"concat" => concat ++ [" #abcdef12"]}},
      "components" => []
    }
  end

  # Work as reductions of this process: deterministic, unlike wall-clock time.
  defp work(fun) do
    {:reductions, before} = :erlang.process_info(self(), :reductions)
    result = fun.()
    {:reductions, later} = :erlang.process_info(self(), :reductions)
    {later - before, result}
  end

  test "warns, without blocking, on a product too large to check instead of building it" do
    small = product_template(200)
    big = product_template(2_000)

    {small_work, small_findings} = work(fn -> TemplateLint.check(%{"template" => small}) end)
    {big_work, big_findings} = work(fn -> TemplateLint.check(%{"template" => big}) end)

    for findings <- [small_findings, big_findings] do
      assert [%{rule: "bindings-too-complex", severity: :warning}] =
               Enum.reject(findings, &(&1.rule == "template-size"))
    end

    assert TemplateLint.errors(%{"template" => small}) == []
    assert %{valid: true} = Validation.report(%{"template" => small})
    # Ten times the cases cost at most about ten times the work (twice that as
    # margin), never the product the cases would expand to.
    assert big_work < 20 * small_work
  end

  # A group animating `count` properties the player does not animate, in two keyframes.
  defp unknown_animated_group(count) do
    from = Map.new(0..(count - 1), &{"p#{&1}", 0})

    %{
      "type" => "group",
      "name" => "root",
      "components" => [],
      "animations" => [%{"keyframes" => [%{"from" => from}, %{"to" => from}]}]
    }
  end

  test "lists unknown animated properties with work linear in their number" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(%{"template" => unknown_animated_group(500)}) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(%{"template" => unknown_animated_group(1000)}) end)

    assert length(small_findings) == 500
    assert length(big_findings) == 1000
    # Twice the properties cost about twice the work, not four times.
    assert big_work < 3 * small_work
  end

  # A layout whose containers are `levels` nested single-entry `first` bindings.
  defp nested_first_layout(levels) do
    containers =
      Enum.reduce(1..levels, [%{"playlist" => %{"key" => "options.p"}}], fn _, inner ->
        %{"first" => [inner]}
      end)

    %{"type" => "layout", "name" => "root", "opts" => %{"containers" => containers}}
  end

  test "checks nested first bindings with work linear in their depth" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(%{"template" => nested_first_layout(10)}) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(%{"template" => nested_first_layout(20)}) end)

    assert small_findings == []
    assert big_findings == []
    # Twice the nesting costs at most a few times the work, never twice it per level.
    assert big_work < 6 * small_work
  end

  # A layout whose containers are `levels` nested bindings of one kind: a switch with only
  # a default case, a cond without an else (which may resolve to nothing) or a first.
  defp nested_binding_layout(kind, levels) do
    containers =
      Enum.reduce(1..levels, [%{"playlist" => "p"}], fn i, inner ->
        case kind do
          :switch -> %{"switch" => %{"key" => "options.k#{i}", "cases" => %{"default" => inner}}}
          :cond -> %{"cond" => %{"key" => "options.k#{i}", "then" => inner}}
          :first -> %{"first" => [inner]}
        end
      end)

    %{"type" => "layout", "name" => "root", "opts" => %{"containers" => containers}}
  end

  test "lists nested switches, conds and firsts with work linear in their depth" do
    for kind <- [:switch, :cond, :first] do
      {small_work, small_findings} =
        work(fn -> TemplateLint.check(%{"template" => nested_binding_layout(kind, 10)}) end)

      {big_work, big_findings} =
        work(fn -> TemplateLint.check(%{"template" => nested_binding_layout(kind, 20)}) end)

      assert small_findings == [], "#{kind}"
      assert big_findings == [], "#{kind}"
      # Twice the nesting costs about twice the work, not four times.
      assert big_work < 3 * small_work, "#{kind}: #{small_work} -> #{big_work}"
    end
  end

  # A group whose margin lists `count` literal elements through an item that switches on
  # an element key over 2000 cases.
  defp switch_item_group(count) do
    cases = Map.new(0..1_999, &{"c#{&1}", "#{&1}px"}) |> Map.put("default", "0")
    items = List.duplicate(%{"k" => "c1"}, count)
    item = %{"switch" => %{"key" => "$.k", "cases" => cases}}

    %{
      "type" => "group",
      "name" => "root",
      "style" => %{"margin" => %{"list" => %{"items" => items, "item" => item, "join" => " "}}},
      "components" => []
    }
  end

  test "finds the switches of a list item once for all its literal elements" do
    small = %{"template" => switch_item_group(50)}
    big = %{"template" => switch_item_group(200)}

    {small_work, small_findings} = work(fn -> TemplateLint.check(small) end)
    {big_work, big_findings} = work(fn -> TemplateLint.check(big) end)

    assert small_findings == []
    assert big_findings == []
    # Four times the elements read the cases about as often, not four times.
    assert big_work < 2 * small_work
  end

  # Layout containers a list lists from `count` literal elements, through a data switch
  # whose `count` cases each read a key the elements lack.
  defp switch_cases_layout(count) do
    cases =
      Map.new(0..(count - 1), &{"c#{&1}", %{"key" => "$.missing"}}) |> Map.put("default", %{})

    items = List.duplicate(%{"rect" => %{}}, count)
    item = %{"switch" => %{"key" => "options.s", "cases" => cases}}
    containers = %{"list" => %{"items" => items, "item" => item}}
    %{"type" => "layout", "name" => "root", "opts" => %{"containers" => containers}}
  end

  test "bounds what switch cases read from many list elements by the render budget" do
    small = %{"template" => switch_cases_layout(1_000)}
    big = %{"template" => switch_cases_layout(2_000)}

    {small_work, small_findings} = work(fn -> TemplateLint.check(small) end)
    {big_work, big_findings} = work(fn -> TemplateLint.check(big) end)

    for findings <- [small_findings, big_findings] do
      assert [%{rule: "bindings-too-complex", path: "/template", severity: :warning}] =
               Enum.reject(findings, &(&1.rule == "template-size"))
    end

    # Past the budget the cases stop reading the elements: twice the cases and elements
    # cost about the same work, not four times it.
    assert big_work < 1.5 * small_work
  end

  # Layout containers listed by a list of `count` literal items, then by a data switch of
  # `count` cases.
  defp many_entries_group(count) do
    items = List.duplicate(%{}, count)
    cases = Map.new(0..(count - 1), &{"c#{&1}", [%{}]}) |> Map.put("default", [])

    %{
      "type" => "group",
      "name" => "root",
      "components" => [
        %{
          "type" => "layout",
          "name" => "a",
          "opts" => %{"containers" => %{"list" => %{"items" => items}}}
        },
        %{
          "type" => "layout",
          "name" => "b",
          "opts" => %{"containers" => %{"switch" => %{"key" => "options.s", "cases" => cases}}}
        }
      ]
    }
  end

  test "lists many layout container entries with work linear in their count" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(%{"template" => many_entries_group(2_000)}) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(%{"template" => many_entries_group(8_000)}) end)

    assert small_findings == []
    assert big_findings == []
    # Four times the entries cost about four times the work, not sixteen.
    assert big_work < 6 * small_work
  end

  # A margin joining `count` switches on one key, each with its own labels.
  defp many_switches_group(count) do
    concat =
      for i <- 0..(count - 1),
          do: %{
            "switch" => %{
              "key" => "options.s",
              "cases" => %{"a#{i}" => "1px", "b#{i}" => "2px", "default" => "0"}
            }
          }

    %{
      "type" => "group",
      "name" => "root",
      "style" => %{"margin" => %{"concat" => concat}},
      "components" => []
    }
  end

  test "merges the case labels of many switches on one key with linear work" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(%{"template" => many_switches_group(1_000)}) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(%{"template" => many_switches_group(4_000)}) end)

    # Their combinations are too many to render, which the lint reports.
    for findings <- [small_findings, big_findings] do
      assert [%{rule: "bindings-too-complex", path: "/template", severity: :warning}] =
               Enum.reject(findings, &(&1.rule == "template-size"))
    end

    # Four times the switches cost about four times the work, not sixteen.
    assert big_work < 6 * small_work
  end

  test "still checks the bindings of layout entries past the outcome budget" do
    # A layout whose 400 switch cases each read 400 list elements uses up the outcome
    # budget before the next layout is checked.
    cases = Map.new(0..399, &{"c#{&1}", %{"key" => "$.x"}}) |> Map.put("default", %{})
    items = List.duplicate(%{"x" => %{"rect" => %{}}}, 400)
    item = %{"switch" => %{"key" => "options.s", "cases" => cases}}

    heavy = %{
      "type" => "layout",
      "name" => "heavy",
      "opts" => %{"containers" => %{"list" => %{"items" => items, "item" => item}}}
    }

    bad = %{
      "type" => "layout",
      "name" => "bad",
      "opts" => %{
        "containers" => %{
          "switch" => %{
            "key" => "options.mode",
            "cases" => %{"default" => [%{"playlist" => %{"cond" => %{"eq" => 1}}}]}
          }
        }
      }
    }

    template = %{"type" => "group", "name" => "root", "components" => [heavy, bad]}

    assert [
             %{rule: "bindings-too-complex", severity: :warning},
             %{
               rule: "malformed-binding",
               severity: :error,
               path: "/template/components/1/opts/containers/switch/cases/default/0/playlist/cond"
             }
           ] = TemplateLint.check(%{"template" => template})
  end

  test "reports the css of layout entries alike wherever the outcome budget ran out" do
    # As above, `heavy` uses up the outcome budget. `read` lists its container from a list
    # element, which only a walk within the budget reads; `plain` lists a literal one.
    cases = Map.new(0..399, &{"c#{&1}", %{"key" => "$.x"}}) |> Map.put("default", %{})
    items = List.duplicate(%{"x" => %{"rect" => %{}}}, 400)
    layout = &%{"type" => "layout", "name" => &1, "opts" => %{"containers" => &2}}

    heavy =
      layout.("heavy", %{
        "list" => %{
          "items" => items,
          "item" => %{"switch" => %{"key" => "options.s", "cases" => cases}}
        }
      })

    grid = %{"style" => %{"display" => "grid"}}
    read = layout.("read", %{"list" => %{"items" => [grid], "item" => %{"key" => "$"}}})
    plain = layout.("plain", [grid])

    for components <- [[heavy, read, plain], [read, plain, heavy]] do
      template = %{"type" => "group", "name" => "root", "components" => components}

      assert [
               %{rule: "bindings-too-complex", severity: :warning, node_name: nil},
               %{rule: "css-unsupported", severity: :error, node_name: "plain"}
             ] = TemplateLint.check(%{"template" => template})
    end
  end

  # A layout whose list item reads `$.c[0]` `steps` times from a literal item of
  # `levels` nested `{c: [...]}` maps.
  defp indexed_key_layout(levels, steps) do
    item = Enum.reduce(1..levels, %{}, fn _, inner -> %{"c" => [inner]} end)
    key = "$" <> String.duplicate(".c[0]", steps)
    containers = %{"list" => %{"items" => [item], "item" => %{"key" => key}}}
    %{"type" => "layout", "name" => "root", "opts" => %{"containers" => containers}}
  end

  test "resolves list item keys with index steps with work linear in the literal" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(%{"template" => indexed_key_layout(12, 2)}) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(%{"template" => indexed_key_layout(12, 8)}) end)

    assert small_findings == big_findings
    # Each step lists every nested literal once: four times the steps cost at most
    # about four times the work, not a power of the literal's size.
    assert big_work < 4 * small_work
  end

  # A group filtering on `count` distinct data keys, all in the data schema.
  defp many_data_keys_widget(count) do
    keys = Enum.map(1..count, &"k#{&1}")

    %{
      "template" => %{
        "type" => "group",
        "name" => "root",
        "filter" => Map.new(keys, &{"data." <> &1, "x"}),
        "components" => []
      },
      "data_schema" => Map.new(keys, &{&1, "string"})
    }
  end

  test "looks up many data keys in the data schema with linear work" do
    {small_work, small_findings} =
      work(fn -> TemplateLint.check(many_data_keys_widget(1_000)) end)

    {big_work, big_findings} =
      work(fn -> TemplateLint.check(many_data_keys_widget(8_000)) end)

    assert small_findings == []
    assert big_findings == []
    # Eight times the keys cost about eight times the work, not sixty-four.
    assert big_work < 10 * small_work
  end

  test "keys with an index step only read what the steps after it reach" do
    item = %{"style" => %{"display" => "grid"}, "c" => [%{"inner" => %{}}]}

    layout = fn key ->
      containers = %{"list" => %{"items" => [item], "item" => %{"key" => key}}}
      %{"type" => "layout", "name" => "root", "opts" => %{"containers" => containers}}
    end

    # `.inner` never reads the element's style, so it is not linted as one.
    assert TemplateLint.check(%{"template" => layout.("$.c[0].inner")}) == []

    assert [
             %{
               rule: "css-unsupported",
               path: "/template/opts/containers/list/items/0/style/display"
             }
           ] =
             TemplateLint.check(%{"template" => layout.("$.c[0]")})
  end

  describe "nesting depth (same report as lintTemplate)" do
    @limit TemplateLint.table()["limits"]["templateDepth"]

    defp nest(levels, wrap, inner), do: Enum.reduce(1..levels//1, inner, fn _, v -> wrap.(v) end)

    defp depth_finding(depth),
      do: %{
        rule: "template-depth",
        severity: :error,
        params: %{"depth" => depth, "limit" => @limit}
      }

    # Each builds a template `depth` levels deep: option values, style bindings and
    # group chains, which the player checks by recursion.
    defp deep("nested option values", depth),
      do: %{"type" => "text", "opts" => %{"text" => nest(depth - 2, &[&1], "x")}}

    defp deep("nested concat bindings", depth),
      do: text_width(nest(div(depth - 2, 2), &%{"concat" => [&1]}, "px"))

    defp deep("nested style values", depth), do: text_width(nest(depth - 2, &%{"a" => &1}, "px"))

    defp deep("group chains", depth) do
      video = %{"type" => "video", "opts" => %{"url" => "v.mp4"}}
      nest(div(depth - 2, 2), &%{"type" => "group", "components" => [&1]}, video)
    end

    defp text_width(width),
      do: %{"type" => "text", "opts" => %{"text" => "x"}, "style" => %{"width" => width}}

    for name <- [
          "nested option values",
          "nested concat bindings",
          "nested style values",
          "group chains"
        ] do
      test "checks #{name} up to the limit and reports deeper ones" do
        depth_findings = fn depth ->
          for %{rule: "template-depth"} = found <-
                TemplateLint.check(%{template: deep(unquote(name), depth)}),
              do: Map.take(found, [:rule, :severity, :params])
        end

        assert depth_findings.(@limit) == []
        assert depth_findings.(@limit + 2) == [depth_finding(@limit + 2)]
      end
    end

    test "reports a chain far deeper than the limit, under the size limit, alone" do
      template = deep("group chains", 14_002)
      assert template |> Jason.encode!() |> byte_size() < 240_000

      assert [%{path: "/template"} = found] = TemplateLint.check(%{template: template})
      assert Map.take(found, [:rule, :severity, :params]) == depth_finding(14_002)
    end
  end

  test "describes findings in English" do
    [finding] = TemplateLint.check(%{"template" => %{"type" => "marquee"}})

    assert TemplateLint.describe(finding) ==
             "/template: Unknown component type marquee: the player cannot render this template."
  end

  test "accepts widget structs and splits errors from warnings" do
    widget = %Widget{
      template: %{
        "type" => "group",
        "style" => %{"display" => "grid", "gap" => "1em"},
        "components" => []
      }
    }

    assert [%{rule: "css-unsupported"}] = TemplateLint.errors(widget)
    assert [%{rule: "css-degraded"}] = TemplateLint.warnings(widget)
  end

  describe "Widget.changeset" do
    test "rejects templates with lint errors" do
      changeset =
        Widget.changeset(%Widget{}, %{
          name: "Grid",
          template: %{"type" => "group", "style" => %{"display" => "grid"}}
        })

      assert %{template: ["/template/style/display: display: grid is not supported" <> _]} =
               errors_on(changeset)
    end

    test "accepts templates with warnings only" do
      changeset =
        Widget.changeset(%Widget{}, %{
          name: "Gap",
          template: %{"type" => "group", "style" => %{"gap" => "1em"}}
        })

      assert changeset.valid?
    end
  end

  test "Validation.report reports schema fields without a type instead of crashing" do
    widget = %{
      "template" => %{"type" => "group"},
      "data_schema" => %{"properties" => %{"items" => %{"type" => "array"}}}
    }

    assert %{valid: false, findings: [%{rule: "data-schema", message: message}]} =
             Validation.report(widget)

    assert message =~ "has no type"
  end

  test "Validation.report reports sample data of the wrong type instead of crashing" do
    widget = %{"template" => %{"type" => "group"}, "data_schema" => %{"flag" => "boolean"}}

    assert %{valid: false, findings: [%{rule: "data", message: message}]} =
             Validation.report(widget, data: %{"flag" => "yes"})

    assert message =~ "flag"
  end

  test "Validation.report returns template-depth for deep templates with linear work" do
    deep = fn levels ->
      text = Enum.reduce(1..levels, "{data.x}", &%{"a#{&1}" => &2})
      %{"template" => %{"type" => "text", "opts" => %{"text" => text}}}
    end

    {small_work, small} = work(fn -> Validation.report(deep.(2_000)) end)
    {big_work, big} = work(fn -> Validation.report(deep.(8_000)) end)

    for report <- [small, big] do
      assert %{valid: false, findings: [%{rule: "template-depth"}]} = report
    end

    # Four times the depth costs about four times the work, not sixteen.
    assert big_work < 8 * small_work
  end

  test "Validation.report checks sample data that is not an object" do
    widget = %{"template" => %{"type" => "group"}, "data_schema" => %{"flag" => "boolean"}}

    assert %{valid: false, findings: [%{rule: "data", path: "/data"}]} =
             Validation.report(widget, data: ["wrong"])

    assert %{valid: true} = Validation.report(widget)
  end

  test "Validation.report rejects choices without a provider, like Widget.changeset" do
    widget = %{
      "name" => "Listings",
      "template" => %{"type" => "group"},
      "options_schema" => %{
        "listing" => %{"type" => "string", "choices" => %{"list" => "listings"}}
      }
    }

    assert %{valid: false, findings: [%{rule: "options-schema", message: message}]} =
             Validation.report(widget)

    assert %{options_schema: [^message]} = errors_on(Widget.changeset(%Widget{}, widget))

    feeds = put_in(widget, ["options_schema", "listing", "choices", "list"], "feeds")
    assert %{valid: true} = Validation.report(feeds)
  end

  test "Validation.report rejects fields the changeset cannot cast" do
    widget = %{"name" => "Typed", "template" => %{"type" => "group"}}

    for {field, value, message} <- [
          {"meta", "x", "meta must be an object"},
          {"fonts", "x", "fonts must be a list of objects"},
          {"fonts", [1], "fonts must be a list of objects"}
        ] do
      widget = Map.put(widget, field, value)

      assert %{valid: false, findings: [%{rule: "field", path: path, message: ^message}]} =
               Validation.report(widget)

      assert path == "/" <> field
      assert Map.has_key?(errors_on(Widget.changeset(%Widget{}, widget)), String.to_atom(field))
    end

    assert %{valid: true} = Validation.report(widget)
  end

  test "Validation.report skips sample data when the data schema is invalid" do
    widget = %{"template" => %{"type" => "group"}, "data_schema" => %{"flag" => "bool"}}

    assert %{findings: [%{rule: "data-schema"}]} =
             Validation.report(widget, data: %{"flag" => "yes"})
  end

  test "Validation.report cuts long values echoed in findings" do
    long = String.duplicate("a", 60_000)
    template = %{"type" => "group", "style" => %{"font-family" => long}}

    assert %{truncated: false, findings: [%{rule: "font-stack"} = finding]} =
             Validation.report(%{"template" => template})

    assert String.length(finding.params["value"]) == 500
    assert byte_size(finding.message) < 1_000
  end

  test "Validation.report cuts long node names" do
    template = %{"type" => "group", "name" => String.duplicate("n", 120_000), "bogus" => 1}

    assert %{truncated: false, findings: [%{rule: "unknown-key", node_name: name}]} =
             Validation.report(%{"template" => template})

    assert String.length(name) == 500
  end

  test "Validation.report turns a malformed schema into a finding" do
    # A list as a field type, and non-string defaults for url/color fields.
    for schema <- [
          %{"a" => ["string"]},
          %{"a" => %{"type" => "url", "default" => 1}},
          %{"a" => %{"type" => "color", "default" => %{}}}
        ] do
      widget = %{"template" => %{"type" => "group"}, "data_schema" => schema}

      assert %{findings: [%{rule: "data-schema", message: message}]} =
               Validation.report(widget)

      assert is_binary(message)
    end
  end

  test "Validation.report keeps its findings within the byte budget" do
    # 100 unknown keys whose JSON pointers alone are 2 KB each.
    template =
      Map.new(1..100, &{"x#{&1}" <> String.duplicate("k", 2_000), 1})
      |> Map.put("type", "group")

    report = Validation.report(%{"template" => template})

    assert report.warnings == 100
    assert report.truncated
    assert length(report.findings) in 1..99
    assert byte_size(Jason.encode!(report)) < 100_000
  end

  test "Validation.report annotates only the findings it can list" do
    template = Map.new(1..500, &{"bogus#{&1}", 1}) |> Map.put("type", "group")

    report =
      Validation.report(%{"template" => template},
        annotate: fn finding ->
          send(self(), :annotated)
          Map.put(finding, :node_id, "n")
        end
      )

    assert report.warnings == 500
    assert report.truncated
    assert Enum.all?(report.findings, &(&1.node_id == "n"))
    assert annotations() == 200
  end

  defp annotations(count \\ 0) do
    receive do
      :annotated -> annotations(count + 1)
    after
      0 -> count
    end
  end

  describe "Validation.template_warnings" do
    test "adds lint warnings to the binding warnings returned on upload" do
      widget = %Widget{
        template: %{
          "type" => "text",
          "opts" => %{"text" => "{data.price | number} kr"},
          "style" => %{"gap" => "1em"}
        }
      }

      assert [binding, lint] = Validation.template_warnings(widget)
      assert binding =~ "fmt"

      assert lint ==
               "/template/style/gap: gap: gap is ignored by Chrome 38 players; use margins or static positioning."
    end
  end

  test "every widget in the database has no lint errors" do
    widgets = Repo.all(Widget)
    assert length(widgets) > 0

    for widget <- widgets do
      assert TemplateLint.errors(widget) == [], "#{widget.slug} has template lint errors"
    end
  end
end
