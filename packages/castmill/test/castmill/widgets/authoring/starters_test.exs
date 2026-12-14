defmodule Castmill.Widgets.Authoring.StartersTest do
  use ExUnit.Case, async: true

  alias Castmill.Widgets.{TemplateLint, Validation}
  alias Castmill.Widgets.Authoring.Starters

  @locales ~w(en es sv de fr zh ar ko ja)
  @required ~w(blank headline-image announcement clock ticker image-carousel qr-call-to-action big-number)

  test "lists the starters in order, without their draft sections" do
    starters = Starters.list()
    ids = Enum.map(starters, & &1["id"])

    assert Enum.all?(@required, &(&1 in ids))
    assert hd(ids) == "blank"

    for starter <- starters do
      assert Map.keys(starter) |> Enum.sort() ==
               ~w(aspect_ratio description id name translations)

      assert Map.keys(starter["translations"]) |> Enum.sort() == Enum.sort(@locales)
    end
  end

  test "an unknown starter is an error" do
    assert Starters.get("nope") == :error
  end

  test "the ticker and announcement fixtures preview their sample content" do
    {:ok, ticker} = Starters.get("ticker")
    [fixture] = Starters.document(ticker)["fixtures"]
    assert [_ | _] = fixture["options"]["messages"]

    {:ok, announcement} = Starters.get("announcement")
    [fixture] = Starters.document(announcement)["fixtures"]
    assert fixture["options"]["message"] != ""
  end

  test "fixture defaults keep the undeclared fields of list items" do
    schema = %{
      "items" => %{
        "type" => "list",
        "items" => %{
          "type" => "map",
          "schema" => %{
            "text" => %{"type" => "string"},
            "size" => %{"type" => "number", "default" => 3}
          }
        }
      }
    }

    fixture = %{"options" => %{"items" => [%{"text" => "a", "extra" => 1}, %{"text" => "b"}]}}

    assert Starters.with_defaults(fixture, schema)["options"]["items"] == [
             %{"text" => "a", "size" => 3, "extra" => 1},
             %{"text" => "b", "size" => 3}
           ]
  end

  test "fixture defaults are applied to resolved options, keeping the fixture's own values" do
    schema = %{
      "logo" => %{"type" => "url"},
      "items" => %{
        "type" => "list",
        "items" => %{
          "type" => "map",
          "schema" => %{
            "image" => %{"type" => "url"},
            "size" => %{"type" => "number", "default" => 3}
          }
        }
      },
      "title" => %{"type" => "string", "default" => "Hi"}
    }

    options = %{
      "logo" => "{{asset:images.logo}}",
      "items" => [%{"image" => "{{asset:images.a}}"}]
    }

    resolve = fn options ->
      options
      |> Jason.encode!()
      |> String.replace(~r/\{\{asset:[^}]+\}\}/, "https://cdn.test/a.png")
      |> Jason.decode!()
    end

    assert Starters.with_defaults(%{"options" => options}, schema, resolve)["options"] == %{
             "logo" => "{{asset:images.logo}}",
             "items" => [%{"image" => "{{asset:images.a}}", "size" => 3}],
             "title" => "Hi"
           }
  end

  for %{"id" => id} <- Starters.list() do
    @id id
    describe "starter #{id}" do
      test "is a fontScale template without lint findings" do
        {:ok, starter} = Starters.get(@id)
        assert starter["template"]["fontScale"] == true

        for fixture <- starter["fixtures"] do
          assert TemplateLint.check(starter, data: fixture["data"]) == []
        end
      end

      test "validates with each of its fixtures" do
        {:ok, starter} = Starters.get(@id)
        assert [_ | _] = starter["fixtures"]

        for fixture <- starter["fixtures"] do
          report = Validation.report(starter, data: fixture["data"])
          assert report.valid, inspect(report.findings)
          assert report.findings == []
        end
      end

      test "previews each fixture with the options schema defaults" do
        {:ok, starter} = Starters.get(@id)
        document = Starters.document(starter)
        schema = starter["options_schema"] || %{}

        for fixture <- document["fixtures"] do
          report = Validation.report(starter, data: fixture["data"], options: fixture["options"])
          assert report.valid, inspect(report.findings)

          # The preview does not apply schema defaults, so the fixture must.
          for {key, %{"default" => default}} <- schema do
            assert Map.has_key?(fixture["options"], key), "#{fixture["name"]}: #{key}"
            raw = Enum.find(starter["fixtures"], &(&1["name"] == fixture["name"]))["options"]
            assert fixture["options"][key] == Map.get(raw, key, default)
          end
        end
      end

      test "has translations of its name, description and option labels in every locale" do
        {:ok, starter} = Starters.get(@id)
        options = Map.keys(starter["options_schema"] || %{}) |> Enum.sort()

        for locale <- @locales do
          t = starter["translations"][locale]
          assert is_binary(t["name"]) and t["name"] != "", "#{locale} name"
          assert is_binary(t["description"]) and t["description"] != "", "#{locale} description"

          labels = t["options"] || %{}
          assert Map.keys(labels) |> Enum.sort() == options, "#{locale} options"
          assert Enum.all?(labels, fn {_key, %{"label" => label}} -> label != "" end)
        end
      end

      test "previews entrance animations after they finish" do
        {:ok, starter} = Starters.get(@id)
        template = starter["template"]

        animated? =
          template
          |> Castmill.Widgets.Authoring.Ops.nodes()
          |> Enum.any?(fn {_segs, node} -> node["animations"] not in [nil, []] end)

        if animated?, do: assert(is_integer(template["previewTime"]))
      end
    end
  end
end
