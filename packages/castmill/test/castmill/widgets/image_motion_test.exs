defmodule Castmill.Widgets.ImageMotionTest do
  # The AddMotionToImageWidget migration adds the `motion` option (slow
  # zoom/pan, see the player's template motion.ts) to the system Image widget.
  use Castmill.DataCase, async: true

  alias Castmill.Repo.Migrations.AddMotionToImageWidget
  alias Castmill.Widgets.Schema
  alias Castmill.Widgets.Widget

  unless Code.ensure_loaded?(AddMotionToImageWidget) do
    Code.require_file(
      "../../../priv/repo/migrations/20261129100000_add_motion_to_image_widget.exs",
      __DIR__
    )
  end

  @effects ~w(none zoom-in zoom-out pan-left pan-right pan-up pan-down ken-burns random)

  test "the image widget has a motion option shown with autozoom" do
    widget = Repo.get_by!(Widget, slug: "image")
    motion = widget.options_schema["motion"]

    assert motion["type"] == "string"
    assert motion["enum"] == @effects
    assert motion["default"] == "none"
    assert motion["visible_when"] == %{"autozoom" => [true]}
    assert widget.template["opts"]["motion"] == %{"key" => "options.motion"}

    assert {:ok, _} = Schema.validate_schema(widget.options_schema, visible_when: true)

    assert Enum.sort_by(
             ~w(image autozoom motion duration),
             &widget.options_schema[&1]["order"]
           ) == ~w(image autozoom motion duration)
  end

  test "the motion option is translated into every dashboard language" do
    widget = Repo.get_by!(Widget, slug: "image")

    for locale <- ~w(en es sv de fr zh ar ko ja) do
      motion = widget.translations[locale]["options"]["motion"]
      assert is_binary(motion["label"]), locale
      assert is_binary(motion["description"]), locale
      assert Enum.sort(Map.keys(motion["values"])) == Enum.sort(@effects), locale
    end

    # Existing option labels are kept.
    assert widget.translations["en"]["options"]["autozoom"]["label"] == "Autozoom"
  end

  test "motion is only kept while autozoom is on" do
    schema = Repo.get_by!(Widget, slug: "image").options_schema
    data = %{"image" => %{"id" => 1}, "duration" => 10}

    assert Schema.visible?(schema, schema["motion"], Map.put(data, "autozoom", true))
    refute Schema.visible?(schema, schema["motion"], Map.put(data, "autozoom", false))
    refute Schema.visible?(schema, schema["motion"], data)
  end

  test "down restores the original options, template and translations" do
    schema = %{
      "image" => %{"type" => "ref", "required" => true, "collection" => "medias|type:image"},
      "autozoom" => "boolean",
      "duration" => %{"type" => "number", "required" => true, "default" => 10}
    }

    template = %{"type" => "image", "opts" => %{"url" => %{"key" => "options.url"}}}
    translations = %{"en" => %{"name" => "Image", "options" => %{"autozoom" => %{}}}}

    assert schema
           |> AddMotionToImageWidget.add_motion_option()
           |> AddMotionToImageWidget.remove_motion_option() == schema

    assert template
           |> AddMotionToImageWidget.add_motion_binding()
           |> AddMotionToImageWidget.remove_motion_binding() == template

    assert translations
           |> AddMotionToImageWidget.add_translations()
           |> AddMotionToImageWidget.remove_translations()
           |> Map.take(["en"]) == translations
  end
end
