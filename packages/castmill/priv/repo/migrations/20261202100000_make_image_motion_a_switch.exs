defmodule Castmill.Repo.Migrations.MakeImageMotionASwitch do
  @moduledoc """
  Turns the Image widget's `motion` option into an on/off switch. With it
  on, each image gets its own slow zoom or pan (the Ken Burns effect), so a
  slideshow of images moves like a screensaver without choosing an effect
  for every image. The player picks the effect (`true` means "random", see
  `packages/player/src/widgets/template/motion.ts`).

  Saved items keep their motion: "none" becomes `false`, any effect `true`.
  `down` restores the list of effects, with "random" for items that were on.
  """
  use Ecto.Migration

  import Ecto.Query

  alias Castmill.Repo.Migrations.AddMotionToImageWidget

  @slug "image"

  @motion %{
    "type" => "boolean",
    "description" => "Slowly zoom and pan the image while it is shown, like a screensaver",
    "default" => false,
    "order" => 3,
    "visible_when" => %{"autozoom" => [true]}
  }

  # locale => description (the labels are kept)
  @descriptions %{
    "en" => "Slowly zoom and pan the image while it is shown, like a screensaver",
    "es" => "Acerca y desplaza la imagen lentamente mientras se muestra, como un salvapantallas",
    "sv" => "Zoomar och panorerar bilden långsamt medan den visas, som en skärmsläckare",
    "de" =>
      "Zoomt und schwenkt das Bild langsam, während es angezeigt wird, wie ein Bildschirmschoner",
    "fr" =>
      "Zoome et déplace lentement l'image pendant son affichage, comme un économiseur d'écran",
    "zh" => "在显示图片时缓慢缩放和平移，就像屏幕保护程序一样",
    "ar" => "تكبير الصورة وتحريكها ببطء أثناء عرضها، مثل شاشة التوقف",
    "ko" => "화면 보호기처럼 이미지가 표시되는 동안 천천히 확대하고 이동합니다",
    "ja" => "スクリーンセーバーのように、表示中に画像をゆっくりズームしてパンします"
  }

  def up do
    update_widget(fn widget ->
      [
        options_schema: Map.put(widget.options_schema || %{}, "motion", @motion),
        translations: switch_translations(widget.translations || %{})
      ]
    end)

    update_configs(&to_switch/1)
  end

  def down do
    unless Code.ensure_loaded?(AddMotionToImageWidget) do
      Code.require_file("20261129100000_add_motion_to_image_widget.exs", __DIR__)
    end

    update_widget(fn widget ->
      schema = widget.options_schema || %{}
      motion = AddMotionToImageWidget.add_motion_option(schema)["motion"]

      [
        options_schema: Map.put(schema, "motion", motion),
        translations: AddMotionToImageWidget.add_translations(widget.translations || %{})
      ]
    end)

    update_configs(&to_effect/1)
  end

  def to_switch(value) when is_boolean(value), do: value
  def to_switch(value) when value in [nil, "", "none", "false"], do: false
  def to_switch(_effect), do: true

  def to_effect(true), do: "random"
  def to_effect(false), do: "none"
  def to_effect(value), do: value

  def switch_translations(translations) do
    Map.new(translations, fn
      {locale, %{"options" => %{"motion" => motion} = options} = locale_translations}
      when is_map(motion) ->
        motion =
          motion
          |> Map.delete("values")
          |> Map.put("description", Map.get(@descriptions, locale, @descriptions["en"]))

        {locale, Map.put(locale_translations, "options", Map.put(options, "motion", motion))}

      other ->
        other
    end)
  end

  defp widget_ids do
    from(w in "widgets", where: w.slug == @slug, select: w.id) |> repo().all()
  end

  # Schemaless, so later Widget schema fields don't break this migration.
  defp update_widget(changes) do
    from(w in "widgets",
      where: w.slug == @slug,
      select: %{id: w.id, options_schema: w.options_schema, translations: w.translations}
    )
    |> repo().all()
    |> Enum.each(fn widget ->
      from(w in "widgets", where: w.id == ^widget.id)
      |> repo().update_all(set: changes.(widget) ++ [updated_at: now()])
    end)
  end

  defp update_configs(convert) do
    ids = widget_ids()

    from(c in "widgets_config",
      where: c.widget_id in ^ids and fragment("? \\? 'motion'", c.options),
      select: %{id: c.id, options: c.options}
    )
    |> repo().all()
    |> Enum.each(fn config ->
      options = Map.update!(config.options, "motion", convert)

      from(c in "widgets_config", where: c.id == ^config.id)
      |> repo().update_all(set: [options: options])
    end)
  end

  defp now, do: NaiveDateTime.utc_now() |> NaiveDateTime.truncate(:second)
end
