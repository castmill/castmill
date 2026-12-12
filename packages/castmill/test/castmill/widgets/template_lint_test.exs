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

      # template-size needs a 240 KB template, see below.
      uncovered =
        TemplateLint.table()["rules"]
        |> Map.keys()
        |> Enum.reject(&(&1 in covered or &1 == "template-size"))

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
