defmodule Castmill.Repo.Migrations.AddMessagesWidget do
  use Ecto.Migration
  import Ecto.Query

  @template Path.expand("data/20261227090000_messages_template.json", __DIR__)
  @schema %{
    "messages" => %{
      "type" => "list",
      "required" => true,
      "min" => 1,
      "max" => 10,
      "order" => 1,
      "items" => %{
        "type" => "map",
        "schema" => %{
          "text" => %{"type" => "string", "required" => true, "nonblank" => true},
          "support" => "string"
        }
      }
    },
    "page_duration" => %{
      "type" => "number",
      "min" => 5,
      "max" => 60,
      "default" => 10,
      "order" => 2
    },
    "layout" => %{
      "type" => "string",
      "enum" => ~w(centered editorial),
      "strict_enum" => true,
      "default" => "editorial",
      "order" => 3
    },
    "theme" => %{
      "type" => "string",
      "enum" => ~w(night poster brand),
      "strict_enum" => true,
      "default" => "night",
      "order" => 4
    },
    "accent" => %{
      "type" => "color",
      "default" => "#7FE0C2",
      "visible_when" => %{"theme" => ["brand"]},
      "order" => 5
    },
    "background" => %{
      "type" => "string",
      "enum" => ~w(none image video),
      "strict_enum" => true,
      "default" => "none",
      "order" => 6
    },
    "image" => %{
      "type" => "ref",
      "collection" => "medias|type:image",
      "required" => true,
      "optional_playback" => true,
      "visible_when" => %{"background" => ["image"]},
      "order" => 7
    },
    "photo_motion" => %{
      "type" => "boolean",
      "default" => true,
      "visible_when" => %{"background" => ["image"]},
      "order" => 8
    },
    "video" => %{
      "type" => "ref",
      "collection" => "medias|type:video",
      "required" => true,
      "optional_playback" => true,
      "visible_when" => %{"background" => ["video"]},
      "order" => 9
    },
    "overlay" => %{
      "type" => "string",
      "enum" => ~w(themed subtle none),
      "strict_enum" => true,
      "default" => "subtle",
      "visible_when" => %{"background" => ~w(image video)},
      "order" => 10
    },
    "motion" => %{
      "type" => "string",
      "enum" => ~w(calm full still),
      "strict_enum" => true,
      "default" => "calm",
      "order" => 11
    }
  }

  def up do
    now = NaiveDateTime.utc_now() |> NaiveDateTime.truncate(:second)
    translations = translations()

    # Installed packages own their slug and the asset paths derived from it.
    slug =
      if repo().exists?(from(w in "widgets", where: w.slug == "messages")),
        do: "castmill-messages-#{Ecto.UUID.generate()}",
        else: "messages"

    options =
      Map.new(@schema, fn {key, field} ->
        {key, Map.put(field, "description", translations["en"]["options"][key]["description"])}
      end)

    repo().insert_all("widgets", [
      %{
        slug: slug,
        meta: %{"system_widget" => "messages"},
        name: translations["en"]["name"],
        description: translations["en"]["description"],
        is_system: true,
        aspect_ratio: "liquid",
        icon: "/widgets/messages/icon.svg",
        small_icon: "/widgets/messages/icon-small.svg",
        template: @template |> File.read!() |> Jason.decode!(),
        options_schema: options,
        data_schema: %{},
        fonts: [
          %{
            "name" => "CastmillNewsSerif",
            "url" => "/widgets/rss-news/fonts/castmill-news-serif.woff2",
            "optional" => true
          },
          %{
            "name" => "CastmillMessageBold",
            "url" => "/widgets/messages/fonts/noto-sans-latin-700-normal.woff",
            "optional" => true
          },
          %{
            "name" => "CastmillMessageRegular",
            "url" => "/widgets/messages/fonts/noto-sans-latin-400-normal.woff",
            "optional" => true
          }
        ],
        translations: translations,
        inserted_at: now,
        updated_at: now
      }
    ])
  end

  def down do
    widgets =
      from(w in "widgets",
        where:
          w.is_system and w.icon == "/widgets/messages/icon.svg" and
            (w.slug == "messages" or fragment("?->>'system_widget' = 'messages'", w.meta)),
        select: w.id
      )

    # Cascading widget deletion drops the config, not the linked playlist item.
    items =
      from(i in "playlists_items",
        join: c in "widgets_config",
        on: c.playlist_item_id == i.id,
        where: c.widget_id in subquery(widgets),
        select: {i.playlist_id, i.id}
      )

    for {playlist_id, item_id} <- repo().all(items) do
      {:ok, {:ok, _}} = Castmill.Resources.remove_item_from_playlist(playlist_id, item_id)
    end

    repo().delete_all(from(w in "widgets", where: w.id in subquery(widgets)))
  end

  defp option(label, description), do: %{"label" => label, "description" => description}

  defp option(label, description, values),
    do: Map.put(option(label, description), "values", values)

  defp translations do
    %{
      "en" => %{
        "name" => "Messages",
        "description" =>
          "Share announcements and messages with a themed background, photo or video.",
        "options" => %{
          "messages" => option("Messages", "Add up to 10 messages in playback order."),
          "page_duration" =>
            option("Seconds per message", "Show each message for 5 to 60 seconds."),
          "layout" =>
            option("Layout", "Center the text or align it to the leading edge.", %{
              "centered" => "Centered",
              "editorial" => "Editorial"
            }),
          "theme" =>
            option("Theme", "Choose a dark, light or branded palette.", %{
              "night" => "Night",
              "poster" => "Paper",
              "brand" => "Brand"
            }),
          "accent" => option("Accent colour", "Choose a colour for decorative details."),
          "background" =>
            option("Background", "Use one background for the whole sequence.", %{
              "none" => "Theme only",
              "image" => "Image",
              "video" => "Video"
            }),
          "image" => option("Background image", "Choose a photo to fill the screen."),
          "photo_motion" =>
            option("Gentle photo motion", "Slowly move the photo across all messages."),
          "video" => option("Background video", "Choose a video to loop without sound."),
          "overlay" =>
            option(
              "Background overlay",
              "Choose how much of the image or video to shade behind the text.",
              %{"none" => "None", "subtle" => "Subtle", "themed" => "Themed"}
            ),
          "motion" =>
            option("Text motion", "Fade in, rise and fade in, or appear instantly.", %{
              "calm" => "Calm",
              "full" => "Full",
              "still" => "Still"
            })
        }
      },
      "es" => %{
        "name" => "Mensajes",
        "description" =>
          "Comparte anuncios y mensajes con un fondo temático, una foto o un vídeo.",
        "options" => %{
          "messages" => option("Mensajes", "Añade hasta 10 mensajes en orden de reproducción."),
          "page_duration" =>
            option("Segundos por mensaje", "Muestra cada mensaje de 5 a 60 segundos."),
          "layout" =>
            option("Diseño", "Centra el texto o alinéalo al margen inicial.", %{
              "centered" => "Centrado",
              "editorial" => "Editorial"
            }),
          "theme" =>
            option("Tema", "Elige una paleta oscura, clara o de marca.", %{
              "night" => "Noche",
              "poster" => "Papel",
              "brand" => "Marca"
            }),
          "accent" => option("Color de acento", "Elige un color para los detalles decorativos."),
          "background" =>
            option("Fondo", "Usa el mismo fondo en toda la secuencia.", %{
              "none" => "Solo tema",
              "image" => "Imagen",
              "video" => "Vídeo"
            }),
          "image" => option("Imagen de fondo", "Elige una foto para llenar la pantalla."),
          "photo_motion" =>
            option(
              "Movimiento suave de la foto",
              "Mueve la foto lentamente durante todos los mensajes."
            ),
          "video" => option("Vídeo de fondo", "Elige un vídeo para repetirlo sin sonido."),
          "overlay" =>
            option(
              "Capa de fondo",
              "Elige cómo matizar la imagen o el vídeo detrás del texto.",
              %{"none" => "Ninguna", "subtle" => "Sutil", "themed" => "Según el tema"}
            ),
          "motion" =>
            option("Movimiento del texto", "Aparición gradual, con subida o instantánea.", %{
              "calm" => "Suave",
              "full" => "Completo",
              "still" => "Sin movimiento"
            })
        }
      },
      "sv" => %{
        "name" => "Meddelanden",
        "description" =>
          "Visa anslag och meddelanden med ett tema, ett foto eller en video som bakgrund.",
        "options" => %{
          "messages" =>
            option("Meddelanden", "Lägg till upp till 10 meddelanden i visningsordning."),
          "page_duration" =>
            option("Sekunder per meddelande", "Visa varje meddelande i 5 till 60 sekunder."),
          "layout" =>
            option("Layout", "Centrera texten eller placera den vid startkanten.", %{
              "centered" => "Centrerad",
              "editorial" => "Redaktionell"
            }),
          "theme" =>
            option("Tema", "Välj mörka, ljusa eller egna färger.", %{
              "night" => "Natt",
              "poster" => "Papper",
              "brand" => "Varumärke"
            }),
          "accent" => option("Accentfärg", "Välj färg för dekorativa detaljer."),
          "background" =>
            option("Bakgrund", "Använd samma bakgrund i hela sekvensen.", %{
              "none" => "Endast tema",
              "image" => "Bild",
              "video" => "Video"
            }),
          "image" => option("Bakgrundsbild", "Välj ett foto som fyller skärmen."),
          "photo_motion" =>
            option("Mjuk bildrörelse", "Flytta bilden långsamt medan meddelandena visas."),
          "video" => option("Bakgrundsvideo", "Välj en video som upprepas utan ljud."),
          "overlay" =>
            option("Bakgrundsfilter", "Välj hur bilden eller videon bakom texten ska tonas.", %{
              "none" => "Inget",
              "subtle" => "Diskret",
              "themed" => "Enligt temat"
            }),
          "motion" =>
            option("Textrörelse", "Tona in, tona in uppåt eller visa direkt.", %{
              "calm" => "Lugn",
              "full" => "Full",
              "still" => "Stilla"
            })
        }
      },
      "de" => %{
        "name" => "Mitteilungen",
        "description" =>
          "Ankündigungen und Mitteilungen mit einem Design, Foto oder Video als Hintergrund anzeigen.",
        "options" => %{
          "messages" =>
            option("Mitteilungen", "Bis zu 10 Mitteilungen in Wiedergabereihenfolge hinzufügen."),
          "page_duration" =>
            option("Sekunden pro Mitteilung", "Jede Mitteilung 5 bis 60 Sekunden anzeigen."),
          "layout" =>
            option("Layout", "Text zentrieren oder am Zeilenanfang ausrichten.", %{
              "centered" => "Zentriert",
              "editorial" => "Redaktionell"
            }),
          "theme" =>
            option("Design", "Dunkle, helle oder eigene Markenfarben wählen.", %{
              "night" => "Nacht",
              "poster" => "Papier",
              "brand" => "Marke"
            }),
          "accent" => option("Akzentfarbe", "Farbe für dekorative Details wählen."),
          "background" =>
            option("Hintergrund", "Einen Hintergrund für die gesamte Folge verwenden.", %{
              "none" => "Nur Design",
              "image" => "Bild",
              "video" => "Video"
            }),
          "image" => option("Hintergrundbild", "Ein bildschirmfüllendes Foto auswählen."),
          "photo_motion" =>
            option("Sanfte Bildbewegung", "Das Foto während aller Mitteilungen langsam bewegen."),
          "video" =>
            option("Hintergrundvideo", "Ein Video zur lautlosen Wiederholung auswählen."),
          "overlay" =>
            option(
              "Hintergrundüberlagerung",
              "Wähle, wie das Bild oder Video hinter dem Text getönt wird.",
              %{"none" => "Keine", "subtle" => "Dezent", "themed" => "Nach Farbschema"}
            ),
          "motion" =>
            option("Textbewegung", "Einblenden, nach oben einblenden oder sofort anzeigen.", %{
              "calm" => "Ruhig",
              "full" => "Voll",
              "still" => "Statisch"
            })
        }
      },
      "fr" => %{
        "name" => "Messages",
        "description" =>
          "Diffusez des annonces et des messages sur un fond thématique, une photo ou une vidéo.",
        "options" => %{
          "messages" =>
            option("Messages", "Ajoutez jusqu’à 10 messages dans l’ordre de diffusion."),
          "page_duration" =>
            option("Secondes par message", "Affichez chaque message pendant 5 à 60 secondes."),
          "layout" =>
            option("Mise en page", "Centrez le texte ou alignez-le en début de ligne.", %{
              "centered" => "Centrée",
              "editorial" => "Éditoriale"
            }),
          "theme" =>
            option("Thème", "Choisissez une palette sombre, claire ou de marque.", %{
              "night" => "Nuit",
              "poster" => "Papier",
              "brand" => "Marque"
            }),
          "accent" =>
            option("Couleur d’accent", "Choisissez une couleur pour les détails décoratifs."),
          "background" =>
            option("Arrière-plan", "Utilisez un même fond pour toute la séquence.", %{
              "none" => "Thème seul",
              "image" => "Image",
              "video" => "Vidéo"
            }),
          "image" => option("Image de fond", "Choisissez une photo pour remplir l’écran."),
          "photo_motion" =>
            option(
              "Mouvement doux de la photo",
              "Déplacez lentement la photo pendant toute la séquence."
            ),
          "video" => option("Vidéo de fond", "Choisissez une vidéo à lire en boucle sans son."),
          "overlay" =>
            option(
              "Voile de fond",
              "Choisissez la teinte à appliquer à l’image ou à la vidéo derrière le texte.",
              %{"none" => "Aucun", "subtle" => "Discret", "themed" => "Selon le thème"}
            ),
          "motion" =>
            option(
              "Animation du texte",
              "Apparition en fondu, en fondu ascendant ou immédiate.",
              %{"calm" => "Douce", "full" => "Complète", "still" => "Aucune"}
            )
        }
      },
      "zh" => %{
        "name" => "消息",
        "description" => "以主题、照片或视频为背景，展示公告和消息。",
        "options" => %{
          "messages" => option("消息", "按播放顺序添加最多 10 条消息。"),
          "page_duration" => option("每条消息的秒数", "每条消息显示 5 至 60 秒。"),
          "layout" => option("布局", "将文字居中或沿行首对齐。", %{"centered" => "居中", "editorial" => "杂志式"}),
          "theme" =>
            option("主题", "选择深色、浅色或品牌配色。", %{"night" => "夜间", "poster" => "纸张", "brand" => "品牌"}),
          "accent" => option("强调色", "选择装饰细节的颜色。"),
          "background" =>
            option("背景", "所有消息使用同一个背景。", %{"none" => "仅主题", "image" => "图片", "video" => "视频"}),
          "image" => option("背景图片", "选择一张铺满屏幕的照片。"),
          "photo_motion" => option("照片缓动", "在显示所有消息时缓慢移动照片。"),
          "video" => option("背景视频", "选择静音循环播放的视频。"),
          "overlay" =>
            option("背景蒙层", "选择如何为文字后方的图片或视频添加蒙层。", %{
              "none" => "无",
              "subtle" => "轻微",
              "themed" => "跟随主题"
            }),
          "motion" =>
            option("文字动画", "淡入、上移淡入或立即显示。", %{"calm" => "舒缓", "full" => "完整", "still" => "静止"})
        }
      },
      "ar" => %{
        "name" => "الرسائل",
        "description" => "اعرض الإعلانات والرسائل على خلفية من نسق أو صورة أو فيديو.",
        "options" => %{
          "messages" => option("الرسائل", "أضف حتى 10 رسائل بترتيب العرض."),
          "page_duration" => option("الثواني لكل رسالة", "اعرض كل رسالة لمدة 5 إلى 60 ثانية."),
          "layout" =>
            option("التخطيط", "وسّط النص أو حاذه مع بداية السطر.", %{
              "centered" => "توسيط",
              "editorial" => "تحريري"
            }),
          "theme" =>
            option("النسق", "اختر ألوانًا داكنة أو فاتحة أو ألوان العلامة التجارية.", %{
              "night" => "ليلي",
              "poster" => "ورقي",
              "brand" => "العلامة التجارية"
            }),
          "accent" => option("لون التمييز", "اختر لونًا للتفاصيل الزخرفية."),
          "background" =>
            option("الخلفية", "استخدم خلفية واحدة لجميع الرسائل.", %{
              "none" => "النسق فقط",
              "image" => "صورة",
              "video" => "فيديو"
            }),
          "image" => option("صورة الخلفية", "اختر صورة تملأ الشاشة."),
          "photo_motion" => option("حركة لطيفة للصورة", "حرّك الصورة ببطء طوال عرض الرسائل."),
          "video" => option("فيديو الخلفية", "اختر فيديو يتكرر من دون صوت."),
          "overlay" =>
            option("طبقة الخلفية", "اختر كيفية تظليل الصورة أو الفيديو خلف النص.", %{
              "none" => "بدون",
              "subtle" => "خفيفة",
              "themed" => "حسب السمة"
            }),
          "motion" =>
            option("حركة النص", "ظهور تدريجي أو تدريجي مع ارتفاع أو فوري.", %{
              "calm" => "هادئة",
              "full" => "كاملة",
              "still" => "ثابتة"
            })
        }
      },
      "ko" => %{
        "name" => "메시지",
        "description" => "테마, 사진 또는 동영상을 배경으로 공지 사항과 메시지를 표시합니다.",
        "options" => %{
          "messages" => option("메시지", "재생 순서대로 메시지를 최대 10개까지 추가하세요."),
          "page_duration" => option("메시지당 시간(초)", "각 메시지를 5~60초 동안 표시합니다."),
          "layout" =>
            option("레이아웃", "텍스트를 가운데 또는 줄 시작 부분에 맞춥니다.", %{
              "centered" => "가운데",
              "editorial" => "잡지형"
            }),
          "theme" =>
            option("테마", "어두운 색상, 밝은 색상 또는 브랜드 색상을 선택하세요.", %{
              "night" => "야간",
              "poster" => "종이",
              "brand" => "브랜드"
            }),
          "accent" => option("강조색", "장식 요소에 사용할 색상을 선택하세요."),
          "background" =>
            option("배경", "모든 메시지에 같은 배경을 사용합니다.", %{
              "none" => "테마만",
              "image" => "이미지",
              "video" => "동영상"
            }),
          "image" => option("배경 이미지", "화면을 채울 사진을 선택하세요."),
          "photo_motion" => option("부드러운 사진 움직임", "메시지가 표시되는 동안 사진을 천천히 움직입니다."),
          "video" => option("배경 동영상", "음소거로 반복 재생할 동영상을 선택하세요."),
          "overlay" =>
            option("배경 오버레이", "텍스트 뒤의 이미지나 동영상에 적용할 음영을 선택하세요.", %{
              "none" => "없음",
              "subtle" => "은은하게",
              "themed" => "테마에 맞게"
            }),
          "motion" =>
            option("텍스트 움직임", "서서히, 위로 떠오르며 또는 즉시 나타납니다.", %{
              "calm" => "잔잔하게",
              "full" => "전체",
              "still" => "정지"
            })
        }
      },
      "ja" => %{
        "name" => "メッセージ",
        "description" => "テーマ、写真、動画を背景に、お知らせやメッセージを表示します。",
        "options" => %{
          "messages" => option("メッセージ", "再生順に最大10件のメッセージを追加します。"),
          "page_duration" => option("メッセージごとの秒数", "各メッセージを5～60秒間表示します。"),
          "layout" =>
            option("レイアウト", "テキストを中央または行頭に揃えます。", %{"centered" => "中央揃え", "editorial" => "雑誌風"}),
          "theme" =>
            option("テーマ", "暗い配色、明るい配色、ブランドカラーから選びます。", %{
              "night" => "夜",
              "poster" => "紙",
              "brand" => "ブランド"
            }),
          "accent" => option("アクセントカラー", "装飾に使う色を選びます。"),
          "background" =>
            option("背景", "すべてのメッセージで同じ背景を使用します。", %{
              "none" => "テーマのみ",
              "image" => "画像",
              "video" => "動画"
            }),
          "image" => option("背景画像", "画面全体に表示する写真を選びます。"),
          "photo_motion" => option("写真をゆっくり動かす", "メッセージの表示中に写真をゆっくり動かします。"),
          "video" => option("背景動画", "無音で繰り返し再生する動画を選びます。"),
          "overlay" =>
            option("背景オーバーレイ", "テキストの背後にある画像や動画に重ねる色合いを選びます。", %{
              "none" => "なし",
              "subtle" => "控えめ",
              "themed" => "テーマに合わせる"
            }),
          "motion" =>
            option("テキストの動き", "フェードイン、上昇しながらフェードイン、または即時表示。", %{
              "calm" => "穏やか",
              "full" => "フル",
              "still" => "静止"
            })
        }
      }
    }
  end
end
