defmodule Castmill.Repo.Migrations.AddMotionToImageWidget do
  @moduledoc """
  Adds a `motion` option to the system Image widget: like a screensaver, the
  image slowly zooms and/or pans while it is shown (the Ken Burns effect).

  The player implements motion generically in the template system (see
  `packages/player/src/widgets/template/motion.ts`); the widget binds the
  image component's `motion` option to `options.motion`. Motion fills the
  widget with a moving image, so the option is only shown (and saved) while
  `autozoom` is on. Its default, "none", keeps existing items still.

  The options get an explicit order so that motion follows autozoom.
  """
  use Ecto.Migration

  import Ecto.Query

  @slug "image"

  @effects ~w(none zoom-in zoom-out pan-left pan-right pan-up pan-down ken-burns random)

  @motion %{
    "type" => "string",
    "description" => "Slowly zoom or pan the image while it is shown",
    "enum" => @effects,
    "default" => "none",
    "order" => 3,
    "visible_when" => %{"autozoom" => [true]}
  }

  @orders %{"image" => 1, "autozoom" => 2, "duration" => 4}

  # locale => {label, description, values in @effects order}
  @translations %{
    "en" =>
      {"Motion", "Slowly zoom or pan the image while it is shown",
       [
         "None",
         "Zoom in",
         "Zoom out",
         "Pan left",
         "Pan right",
         "Pan up",
         "Pan down",
         "Ken Burns (zoom and pan)",
         "Random"
       ]},
    "es" =>
      {"Movimiento", "Acerca o desplaza la imagen lentamente mientras se muestra",
       [
         "Ninguno",
         "Acercar",
         "Alejar",
         "Desplazar a la izquierda",
         "Desplazar a la derecha",
         "Desplazar hacia arriba",
         "Desplazar hacia abajo",
         "Ken Burns (acercar y desplazar)",
         "Aleatorio"
       ]},
    "sv" =>
      {"Rörelse", "Zoomar eller panorerar bilden långsamt medan den visas",
       [
         "Ingen",
         "Zooma in",
         "Zooma ut",
         "Panorera åt vänster",
         "Panorera åt höger",
         "Panorera uppåt",
         "Panorera nedåt",
         "Ken Burns (zooma och panorera)",
         "Slumpmässig"
       ]},
    "de" =>
      {"Bewegung", "Zoomt oder schwenkt das Bild langsam, während es angezeigt wird",
       [
         "Keine",
         "Hineinzoomen",
         "Herauszoomen",
         "Nach links schwenken",
         "Nach rechts schwenken",
         "Nach oben schwenken",
         "Nach unten schwenken",
         "Ken Burns (zoomen und schwenken)",
         "Zufällig"
       ]},
    "fr" =>
      {"Mouvement", "Zoome ou déplace lentement l'image pendant son affichage",
       [
         "Aucun",
         "Zoom avant",
         "Zoom arrière",
         "Panoramique vers la gauche",
         "Panoramique vers la droite",
         "Panoramique vers le haut",
         "Panoramique vers le bas",
         "Ken Burns (zoom et panoramique)",
         "Aléatoire"
       ]},
    "zh" =>
      {"动态效果", "在显示图片时缓慢缩放或平移",
       ["无", "放大", "缩小", "向左平移", "向右平移", "向上平移", "向下平移", "Ken Burns（缩放并平移）", "随机"]},
    "ar" =>
      {"الحركة", "تكبير الصورة أو تحريكها ببطء أثناء عرضها",
       [
         "بلا",
         "تكبير",
         "تصغير",
         "تحريك لليسار",
         "تحريك لليمين",
         "تحريك للأعلى",
         "تحريك للأسفل",
         "كين بيرنز (تكبير وتحريك)",
         "عشوائي"
       ]},
    "ko" =>
      {"움직임", "이미지가 표시되는 동안 천천히 확대하거나 이동합니다",
       ["없음", "확대", "축소", "왼쪽으로 이동", "오른쪽으로 이동", "위로 이동", "아래로 이동", "켄 번즈 (확대 및 이동)", "무작위"]},
    "ja" =>
      {"モーション", "表示中に画像をゆっくりズームまたはパンします",
       ["なし", "ズームイン", "ズームアウト", "左へパン", "右へパン", "上へパン", "下へパン", "ケン・バーンズ（ズームとパン）", "ランダム"]}
  }

  def up do
    update_widget(fn widget ->
      [
        options_schema: add_motion_option(widget.options_schema || %{}),
        template: add_motion_binding(widget.template || %{}),
        translations: add_translations(widget.translations || %{})
      ]
    end)
  end

  def down do
    update_widget(fn widget ->
      [
        options_schema: remove_motion_option(widget.options_schema || %{}),
        template: remove_motion_binding(widget.template || %{}),
        translations: remove_translations(widget.translations || %{})
      ]
    end)
  end

  # Schemaless, so later Widget schema fields don't break this migration.
  defp update_widget(changes) do
    from(w in "widgets",
      where: w.slug == @slug,
      select: %{
        id: w.id,
        options_schema: w.options_schema,
        template: w.template,
        translations: w.translations
      }
    )
    |> repo().all()
    |> Enum.each(fn widget ->
      from(w in "widgets", where: w.id == ^widget.id)
      |> repo().update_all(set: changes.(widget) ++ [updated_at: now()])
    end)
  end

  defp now, do: NaiveDateTime.utc_now() |> NaiveDateTime.truncate(:second)

  def add_motion_option(schema) do
    schema
    |> Map.new(fn {key, field} ->
      case Map.fetch(@orders, key) do
        {:ok, order} -> {key, field |> to_map_field() |> Map.put("order", order)}
        :error -> {key, field}
      end
    end)
    |> Map.put("motion", @motion)
  end

  def remove_motion_option(schema) do
    schema
    |> Map.delete("motion")
    |> Map.new(fn {key, field} ->
      if Map.has_key?(@orders, key), do: {key, from_map_field(field)}, else: {key, field}
    end)
  end

  defp to_map_field(type) when is_binary(type), do: %{"type" => type}
  defp to_map_field(field), do: field

  # Fields that were only a type, such as autozoom's "boolean", get it back.
  defp from_map_field(field) when is_map(field) do
    case Map.delete(field, "order") do
      %{"type" => type} = plain when map_size(plain) == 1 -> type
      plain -> plain
    end
  end

  defp from_map_field(field), do: field

  def add_motion_binding(%{"opts" => opts} = template) when is_map(opts),
    do: Map.put(template, "opts", Map.put(opts, "motion", %{"key" => "options.motion"}))

  def add_motion_binding(template), do: template

  def remove_motion_binding(%{"opts" => opts} = template) when is_map(opts),
    do: Map.put(template, "opts", Map.delete(opts, "motion"))

  def remove_motion_binding(template), do: template

  def add_translations(translations) do
    Enum.reduce(@translations, translations, fn {locale, {label, description, values}}, acc ->
      locale_translations = Map.get(acc, locale) || %{}
      options = Map.get(locale_translations, "options") || %{}

      motion = %{
        "label" => label,
        "description" => description,
        "values" => @effects |> Enum.zip(values) |> Map.new()
      }

      Map.put(
        acc,
        locale,
        Map.put(locale_translations, "options", Map.put(options, "motion", motion))
      )
    end)
  end

  def remove_translations(translations) do
    Map.new(translations, fn
      {locale, %{"options" => options} = locale_translations} when is_map(options) ->
        {locale, Map.put(locale_translations, "options", Map.delete(options, "motion"))}

      other ->
        other
    end)
  end
end
