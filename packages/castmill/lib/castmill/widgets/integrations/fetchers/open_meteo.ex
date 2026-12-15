defmodule Castmill.Widgets.Integrations.Fetchers.OpenMeteo do
  @moduledoc """
  Fetches current conditions and a short forecast from Open-Meteo.

  Open-Meteo is free for non-commercial use and requires no credentials. For
  commercial use an API key from an Open-Meteo subscription can be provided; when
  present the fetcher uses the commercial (`customer-api`) endpoint and appends
  the key as the `apikey` query parameter.
  """

  @behaviour Castmill.Widgets.Integrations.Fetcher

  alias Castmill.Widgets.Integrations.Fetchers.OpenMeteo.Glyphs

  @free_endpoint "https://api.open-meteo.com/v1/forecast"
  @commercial_endpoint "https://customer-api.open-meteo.com/v1/forecast"
  @timeout 10_000
  @day_keys ~w(monday tuesday wednesday thursday friday saturday sunday)
  @base_translations %{
    "en" => %{
      "selected_location" => "Selected location",
      "feels_like" => "Feels like {temperature}",
      "humidity" => "Humidity {humidity}%",
      "wind" => "Wind {wind} {unit}",
      "forecast_title" => "5-day forecast",
      "monday" => "Mon",
      "tuesday" => "Tue",
      "wednesday" => "Wed",
      "thursday" => "Thu",
      "friday" => "Fri",
      "saturday" => "Sat",
      "sunday" => "Sun",
      "clear_sky" => "Clear sky",
      "mostly_clear" => "Mostly clear",
      "partly_cloudy" => "Partly cloudy",
      "overcast" => "Overcast",
      "fog" => "Fog",
      "drizzle" => "Drizzle",
      "rain" => "Rain",
      "snow" => "Snow",
      "rain_showers" => "Rain showers",
      "snow_showers" => "Snow showers",
      "thunderstorm" => "Thunderstorm",
      "weather_unavailable" => "Weather unavailable"
    },
    "es" => %{
      "selected_location" => "Ubicación seleccionada",
      "feels_like" => "Sensación {temperature}",
      "humidity" => "Humedad {humidity}%",
      "wind" => "Viento {wind} {unit}",
      "forecast_title" => "Pronóstico de 5 días",
      "monday" => "lun",
      "tuesday" => "mar",
      "wednesday" => "mié",
      "thursday" => "jue",
      "friday" => "vie",
      "saturday" => "sáb",
      "sunday" => "dom",
      "clear_sky" => "Cielo despejado",
      "mostly_clear" => "Mayormente despejado",
      "partly_cloudy" => "Parcialmente nublado",
      "overcast" => "Cubierto",
      "fog" => "Niebla",
      "drizzle" => "Llovizna",
      "rain" => "Lluvia",
      "snow" => "Nieve",
      "rain_showers" => "Chubascos",
      "snow_showers" => "Nevadas",
      "thunderstorm" => "Tormenta",
      "weather_unavailable" => "Tiempo no disponible"
    },
    "sv" => %{
      "selected_location" => "Vald plats",
      "feels_like" => "Känns som {temperature}",
      "humidity" => "Luftfuktighet {humidity}%",
      "wind" => "Vind {wind} {unit}",
      "forecast_title" => "5-dygnsprognos",
      "monday" => "mån",
      "tuesday" => "tis",
      "wednesday" => "ons",
      "thursday" => "tors",
      "friday" => "fre",
      "saturday" => "lör",
      "sunday" => "sön",
      "clear_sky" => "Klart",
      "mostly_clear" => "Mestadels klart",
      "partly_cloudy" => "Delvis molnigt",
      "overcast" => "Mulet",
      "fog" => "Dimma",
      "drizzle" => "Duggregn",
      "rain" => "Regn",
      "snow" => "Snö",
      "rain_showers" => "Regnskurar",
      "snow_showers" => "Snöbyar",
      "thunderstorm" => "Åska",
      "weather_unavailable" => "Väder ej tillgängligt"
    },
    "de" => %{
      "selected_location" => "Ausgewählter Ort",
      "feels_like" => "Gefühlt {temperature}",
      "humidity" => "Luftfeuchte {humidity}%",
      "wind" => "Wind {wind} {unit}",
      "forecast_title" => "5-Tage-Vorhersage",
      "monday" => "Mo",
      "tuesday" => "Di",
      "wednesday" => "Mi",
      "thursday" => "Do",
      "friday" => "Fr",
      "saturday" => "Sa",
      "sunday" => "So",
      "clear_sky" => "Klarer Himmel",
      "mostly_clear" => "Meist klar",
      "partly_cloudy" => "Teilweise bewölkt",
      "overcast" => "Bedeckt",
      "fog" => "Nebel",
      "drizzle" => "Nieselregen",
      "rain" => "Regen",
      "snow" => "Schnee",
      "rain_showers" => "Regenschauer",
      "snow_showers" => "Schneeschauer",
      "thunderstorm" => "Gewitter",
      "weather_unavailable" => "Wetter nicht verfügbar"
    },
    "fr" => %{
      "selected_location" => "Lieu sélectionné",
      "feels_like" => "Ressenti {temperature}",
      "humidity" => "Humidité {humidity}%",
      "wind" => "Vent {wind} {unit}",
      "forecast_title" => "Prévisions sur 5 jours",
      "monday" => "lun.",
      "tuesday" => "mar.",
      "wednesday" => "mer.",
      "thursday" => "jeu.",
      "friday" => "ven.",
      "saturday" => "sam.",
      "sunday" => "dim.",
      "clear_sky" => "Ciel dégagé",
      "mostly_clear" => "Plutôt dégagé",
      "partly_cloudy" => "Partiellement nuageux",
      "overcast" => "Couvert",
      "fog" => "Brouillard",
      "drizzle" => "Bruine",
      "rain" => "Pluie",
      "snow" => "Neige",
      "rain_showers" => "Averses",
      "snow_showers" => "Averses de neige",
      "thunderstorm" => "Orage",
      "weather_unavailable" => "Météo indisponible"
    },
    "zh" => %{
      "selected_location" => "所选位置",
      "feels_like" => "体感 {temperature}",
      "humidity" => "湿度 {humidity}%",
      "wind" => "风速 {wind} {unit}",
      "forecast_title" => "5日预报",
      "monday" => "周一",
      "tuesday" => "周二",
      "wednesday" => "周三",
      "thursday" => "周四",
      "friday" => "周五",
      "saturday" => "周六",
      "sunday" => "周日",
      "clear_sky" => "晴朗",
      "mostly_clear" => "大部晴朗",
      "partly_cloudy" => "局部多云",
      "overcast" => "阴天",
      "fog" => "雾",
      "drizzle" => "毛毛雨",
      "rain" => "雨",
      "snow" => "雪",
      "rain_showers" => "阵雨",
      "snow_showers" => "阵雪",
      "thunderstorm" => "雷暴",
      "weather_unavailable" => "天气不可用"
    },
    "ar" => %{
      "selected_location" => "الموقع المحدد",
      "feels_like" => "تبدو كأنها {temperature}",
      "humidity" => "الرطوبة {humidity}%",
      "wind" => "الرياح {wind} {unit}",
      "forecast_title" => "توقعات 5 أيام",
      "monday" => "الاثنين",
      "tuesday" => "الثلاثاء",
      "wednesday" => "الأربعاء",
      "thursday" => "الخميس",
      "friday" => "الجمعة",
      "saturday" => "السبت",
      "sunday" => "الأحد",
      "clear_sky" => "سماء صافية",
      "mostly_clear" => "صافٍ غالبًا",
      "partly_cloudy" => "غائم جزئيًا",
      "overcast" => "ملبد بالغيوم",
      "fog" => "ضباب",
      "drizzle" => "رذاذ",
      "rain" => "مطر",
      "snow" => "ثلج",
      "rain_showers" => "زخات مطر",
      "snow_showers" => "زخات ثلج",
      "thunderstorm" => "عاصفة رعدية",
      "weather_unavailable" => "الطقس غير متاح"
    },
    "ko" => %{
      "selected_location" => "선택한 위치",
      "feels_like" => "체감 {temperature}",
      "humidity" => "습도 {humidity}%",
      "wind" => "바람 {wind} {unit}",
      "forecast_title" => "5일 예보",
      "monday" => "월",
      "tuesday" => "화",
      "wednesday" => "수",
      "thursday" => "목",
      "friday" => "금",
      "saturday" => "토",
      "sunday" => "일",
      "clear_sky" => "맑음",
      "mostly_clear" => "대체로 맑음",
      "partly_cloudy" => "부분적으로 흐림",
      "overcast" => "흐림",
      "fog" => "안개",
      "drizzle" => "이슬비",
      "rain" => "비",
      "snow" => "눈",
      "rain_showers" => "소나기",
      "snow_showers" => "소낙눈",
      "thunderstorm" => "뇌우",
      "weather_unavailable" => "날씨를 사용할 수 없음"
    },
    "ja" => %{
      "selected_location" => "選択した場所",
      "feels_like" => "体感 {temperature}",
      "humidity" => "湿度 {humidity}%",
      "wind" => "風 {wind} {unit}",
      "forecast_title" => "5日間予報",
      "monday" => "月",
      "tuesday" => "火",
      "wednesday" => "水",
      "thursday" => "木",
      "friday" => "金",
      "saturday" => "土",
      "sunday" => "日",
      "clear_sky" => "快晴",
      "mostly_clear" => "ほぼ快晴",
      "partly_cloudy" => "晴れ時々曇り",
      "overcast" => "曇り",
      "fog" => "霧",
      "drizzle" => "霧雨",
      "rain" => "雨",
      "snow" => "雪",
      "rain_showers" => "にわか雨",
      "snow_showers" => "にわか雪",
      "thunderstorm" => "雷雨",
      "weather_unavailable" => "天気を利用できません"
    }
  }

  # Strings for the Thermochrome weather design (headline, labels, compass,
  # UV bands and finer condition text). Merged into the base strings below.
  @thermochrome_translations %{
    "en" => %{
      "headline_storms_until" => "Storms easing by {time}",
      "headline_storms_ongoing" => "Thunderstorms for the next hours",
      "headline_storms_from" => "Storms likely from {time}",
      "headline_rain_until" => "Rain easing by {time}",
      "headline_snow_until" => "Snow easing by {time}",
      "headline_rain_to_snow" => "Rain turning to snow by {time}",
      "headline_snow_to_rain" => "Snow turning to rain by {time}",
      "headline_rain_ongoing" => "Rain for the next hours",
      "headline_snow_ongoing" => "Snow for the next hours",
      "headline_rain_from" => "Rain likely from {time}",
      "headline_snow_from" => "Snow likely from {time}",
      "headline_fog_lifting" => "Fog lifting by {time}",
      "headline_peak_heat" => "Up to {temp} at {time}",
      "headline_bitter_cold" => "Bitter cold, down to {temp}",
      "headline_clearing_by" => "Clearing by {time}",
      "headline_clear_night" => "Clear skies tonight",
      "headline_dry_ahead" => "Dry for the next 12 hours",
      "label_now" => "Now",
      "label_next_hours" => "Next hours",
      "label_week" => "This week",
      "label_feels" => "Feels like",
      "label_rain" => "Rain",
      "label_today" => "Today",
      "label_wind" => "Wind",
      "label_sunrise" => "Sunrise",
      "label_sunset" => "Sunset",
      "label_uv" => "UV",
      "hilo" => "H {high} · L {low}",
      "updated_at" => "Updated {time}",
      "compass_n" => "N",
      "compass_ne" => "NE",
      "compass_e" => "E",
      "compass_se" => "SE",
      "compass_s" => "S",
      "compass_sw" => "SW",
      "compass_w" => "W",
      "compass_nw" => "NW",
      "detail_clear" => "Clear",
      "detail_rime_fog" => "Rime fog",
      "detail_light_drizzle" => "Light drizzle",
      "detail_dense_drizzle" => "Dense drizzle",
      "detail_freezing_drizzle" => "Freezing drizzle",
      "detail_light_rain" => "Light rain",
      "detail_heavy_rain" => "Heavy rain",
      "detail_freezing_rain" => "Freezing rain",
      "detail_light_snow" => "Light snow",
      "detail_heavy_snow" => "Heavy snow",
      "detail_snow_grains" => "Snow grains",
      "detail_violent_showers" => "Violent showers",
      "detail_thunderstorm_hail" => "Thunderstorm with hail"
    },
    "es" => %{
      "headline_storms_until" => "Tormentas hasta {time}",
      "headline_storms_ongoing" => "Tormentas en las próximas horas",
      "headline_storms_from" => "Tormentas probables desde {time}",
      "headline_rain_until" => "Lluvia hasta {time}",
      "headline_snow_until" => "Nieve hasta {time}",
      "headline_rain_to_snow" => "Lluvia que pasa a nieve hacia las {time}",
      "headline_snow_to_rain" => "Nieve que pasa a lluvia hacia las {time}",
      "headline_rain_ongoing" => "Lluvia en las próximas horas",
      "headline_snow_ongoing" => "Nieve en las próximas horas",
      "headline_rain_from" => "Lluvia probable desde {time}",
      "headline_snow_from" => "Nieve probable desde {time}",
      "headline_fog_lifting" => "La niebla se disipa hacia {time}",
      "headline_peak_heat" => "Hasta {temp} hacia {time}",
      "headline_bitter_cold" => "Frío intenso, hasta {temp}",
      "headline_clearing_by" => "Despejando hacia {time}",
      "headline_clear_night" => "Cielo despejado esta noche",
      "headline_dry_ahead" => "Sin lluvia en las próximas 12 horas",
      "label_now" => "Ahora",
      "label_next_hours" => "Próximas horas",
      "label_week" => "Esta semana",
      "label_feels" => "Sensación",
      "label_rain" => "Lluvia",
      "label_today" => "Hoy",
      "label_wind" => "Viento",
      "label_sunrise" => "Amanecer",
      "label_sunset" => "Atardecer",
      "label_uv" => "UV",
      "hilo" => "Máx. {high} · Mín. {low}",
      "updated_at" => "Actualizado {time}",
      "compass_n" => "N",
      "compass_ne" => "NE",
      "compass_e" => "E",
      "compass_se" => "SE",
      "compass_s" => "S",
      "compass_sw" => "SO",
      "compass_w" => "O",
      "compass_nw" => "NO",
      "detail_clear" => "Despejado",
      "detail_rime_fog" => "Niebla helada",
      "detail_light_drizzle" => "Llovizna ligera",
      "detail_dense_drizzle" => "Llovizna intensa",
      "detail_freezing_drizzle" => "Llovizna helada",
      "detail_light_rain" => "Lluvia ligera",
      "detail_heavy_rain" => "Lluvia intensa",
      "detail_freezing_rain" => "Lluvia helada",
      "detail_light_snow" => "Nevada ligera",
      "detail_heavy_snow" => "Nevada intensa",
      "detail_snow_grains" => "Granos de nieve",
      "detail_violent_showers" => "Chubascos fuertes",
      "detail_thunderstorm_hail" => "Tormenta con granizo"
    },
    "sv" => %{
      "headline_storms_until" => "Åskan avtar till {time}",
      "headline_storms_ongoing" => "Åska de närmaste timmarna",
      "headline_storms_from" => "Risk för åska från {time}",
      "headline_rain_until" => "Regnet avtar till {time}",
      "headline_snow_until" => "Snöfallet avtar till {time}",
      "headline_rain_to_snow" => "Regnet övergår i snö till {time}",
      "headline_snow_to_rain" => "Snön övergår i regn till {time}",
      "headline_rain_ongoing" => "Regn de närmaste timmarna",
      "headline_snow_ongoing" => "Snö de närmaste timmarna",
      "headline_rain_from" => "Regn väntas från {time}",
      "headline_snow_from" => "Snö väntas från {time}",
      "headline_fog_lifting" => "Dimman lättar till {time}",
      "headline_peak_heat" => "Upp till {temp} kl. {time}",
      "headline_bitter_cold" => "Sträng kyla, ner till {temp}",
      "headline_clearing_by" => "Uppklarnande till {time}",
      "headline_clear_night" => "Klar himmel i natt",
      "headline_dry_ahead" => "Uppehåll de kommande 12 timmarna",
      "label_now" => "Nu",
      "label_next_hours" => "Kommande timmar",
      "label_week" => "Den här veckan",
      "label_feels" => "Känns som",
      "label_rain" => "Regn",
      "label_today" => "I dag",
      "label_wind" => "Vind",
      "label_sunrise" => "Sol\u00ADuppgång",
      "label_sunset" => "Sol\u00ADnedgång",
      "label_uv" => "UV",
      "hilo" => "Max {high} · Min {low}",
      "updated_at" => "Uppdaterad {time}",
      "compass_n" => "N",
      "compass_ne" => "NO",
      "compass_e" => "O",
      "compass_se" => "SO",
      "compass_s" => "S",
      "compass_sw" => "SV",
      "compass_w" => "V",
      "compass_nw" => "NV",
      "detail_clear" => "Klart",
      "detail_rime_fog" => "Rimfrostdimma",
      "detail_light_drizzle" => "Lätt duggregn",
      "detail_dense_drizzle" => "Tätt duggregn",
      "detail_freezing_drizzle" => "Underkylt duggregn",
      "detail_light_rain" => "Lätt regn",
      "detail_heavy_rain" => "Kraftigt regn",
      "detail_freezing_rain" => "Underkylt regn",
      "detail_light_snow" => "Lätt snöfall",
      "detail_heavy_snow" => "Kraftigt snöfall",
      "detail_snow_grains" => "Snökorn",
      "detail_violent_showers" => "Kraftiga skurar",
      "detail_thunderstorm_hail" => "Åska med hagel"
    },
    "de" => %{
      "headline_storms_until" => "Gewitter lassen bis {time} nach",
      "headline_storms_ongoing" => "Gewitter in den nächsten Stunden",
      "headline_storms_from" => "Gewitter ab {time} wahrscheinlich",
      "headline_rain_until" => "Regen lässt bis {time} nach",
      "headline_snow_until" => "Schneefall lässt bis {time} nach",
      "headline_rain_to_snow" => "Regen geht bis {time} in Schnee über",
      "headline_snow_to_rain" => "Schnee geht bis {time} in Regen über",
      "headline_rain_ongoing" => "Regen in den nächsten Stunden",
      "headline_snow_ongoing" => "Schnee in den nächsten Stunden",
      "headline_rain_from" => "Regen ab {time} wahrscheinlich",
      "headline_snow_from" => "Schnee ab {time} wahrscheinlich",
      "headline_fog_lifting" => "Nebel löst sich bis {time} auf",
      "headline_peak_heat" => "Bis {temp} um {time}",
      "headline_bitter_cold" => "Strenger Frost, bis {temp}",
      "headline_clearing_by" => "Bis {time} klart es auf",
      "headline_clear_night" => "Klare Nacht",
      "headline_dry_ahead" => "Trocken in den nächsten 12 Stunden",
      "label_now" => "Jetzt",
      "label_next_hours" => "Nächste Stunden",
      "label_week" => "Diese Woche",
      "label_feels" => "Gefühlt",
      "label_rain" => "Regen",
      "label_today" => "Heute",
      "label_wind" => "Wind",
      "label_sunrise" => "Sonnen\u00ADaufgang",
      "label_sunset" => "Sonnen\u00ADuntergang",
      "label_uv" => "UV",
      "hilo" => "H {high} · T {low}",
      "updated_at" => "Aktualisiert {time}",
      "compass_n" => "N",
      "compass_ne" => "NO",
      "compass_e" => "O",
      "compass_se" => "SO",
      "compass_s" => "S",
      "compass_sw" => "SW",
      "compass_w" => "W",
      "compass_nw" => "NW",
      "detail_clear" => "Klar",
      "detail_rime_fog" => "Reifnebel",
      "detail_light_drizzle" => "Leichter Nieselregen",
      "detail_dense_drizzle" => "Starker Nieselregen",
      "detail_freezing_drizzle" => "Gefrierender Nieselregen",
      "detail_light_rain" => "Leichter Regen",
      "detail_heavy_rain" => "Starker Regen",
      "detail_freezing_rain" => "Gefrierender Regen",
      "detail_light_snow" => "Leichter Schneefall",
      "detail_heavy_snow" => "Starker Schneefall",
      "detail_snow_grains" => "Schneegriesel",
      "detail_violent_showers" => "Heftige Schauer",
      "detail_thunderstorm_hail" => "Gewitter mit Hagel"
    },
    "fr" => %{
      "headline_storms_until" => "Orages jusqu’à {time}",
      "headline_storms_ongoing" => "Orages dans les prochaines heures",
      "headline_storms_from" => "Orages probables dès {time}",
      "headline_rain_until" => "Pluie jusqu’à {time}",
      "headline_snow_until" => "Neige jusqu’à {time}",
      "headline_rain_to_snow" => "Pluie se changeant en neige vers {time}",
      "headline_snow_to_rain" => "Neige se changeant en pluie vers {time}",
      "headline_rain_ongoing" => "Pluie dans les prochaines heures",
      "headline_snow_ongoing" => "Neige dans les prochaines heures",
      "headline_rain_from" => "Pluie probable dès {time}",
      "headline_snow_from" => "Neige probable dès {time}",
      "headline_fog_lifting" => "Le brouillard se lève vers {time}",
      "headline_peak_heat" => "Jusqu’à {temp} à {time}",
      "headline_bitter_cold" => "Froid glacial, jusqu’à {temp}",
      "headline_clearing_by" => "Éclaircies vers {time}",
      "headline_clear_night" => "Ciel dégagé cette nuit",
      "headline_dry_ahead" => "Temps sec pour les 12 prochaines heures",
      "label_now" => "Maintenant",
      "label_next_hours" => "Prochaines heures",
      "label_week" => "Cette semaine",
      "label_feels" => "Ressenti",
      "label_rain" => "Pluie",
      "label_today" => "Aujourd’hui",
      "label_wind" => "Vent",
      "label_sunrise" => "Lever du soleil",
      "label_sunset" => "Coucher du soleil",
      "label_uv" => "UV",
      "hilo" => "Max {high} · Min {low}",
      "updated_at" => "Mis à jour à {time}",
      "compass_n" => "N",
      "compass_ne" => "NE",
      "compass_e" => "E",
      "compass_se" => "SE",
      "compass_s" => "S",
      "compass_sw" => "SO",
      "compass_w" => "O",
      "compass_nw" => "NO",
      "detail_clear" => "Dégagé",
      "detail_rime_fog" => "Brouillard givrant",
      "detail_light_drizzle" => "Bruine légère",
      "detail_dense_drizzle" => "Bruine dense",
      "detail_freezing_drizzle" => "Bruine verglaçante",
      "detail_light_rain" => "Pluie faible",
      "detail_heavy_rain" => "Forte pluie",
      "detail_freezing_rain" => "Pluie verglaçante",
      "detail_light_snow" => "Neige faible",
      "detail_heavy_snow" => "Forte neige",
      "detail_snow_grains" => "Neige en grains",
      "detail_violent_showers" => "Averses violentes",
      "detail_thunderstorm_hail" => "Orage avec grêle"
    },
    "zh" => %{
      "headline_storms_until" => "雷暴将于{time}前减弱",
      "headline_storms_ongoing" => "未来数小时有雷暴",
      "headline_storms_from" => "{time}起可能有雷暴",
      "headline_rain_until" => "降雨将于{time}前减弱",
      "headline_snow_until" => "降雪将于{time}前减弱",
      "headline_rain_to_snow" => "{time}前雨转雪",
      "headline_snow_to_rain" => "{time}前雪转雨",
      "headline_rain_ongoing" => "未来数小时有雨",
      "headline_snow_ongoing" => "未来数小时有雪",
      "headline_rain_from" => "{time}起可能下雨",
      "headline_snow_from" => "{time}起可能下雪",
      "headline_fog_lifting" => "雾将于{time}前消散",
      "headline_peak_heat" => "{time}最高{temp}",
      "headline_bitter_cold" => "严寒，最低{temp}",
      "headline_clearing_by" => "{time}前转晴",
      "headline_clear_night" => "今夜晴朗",
      "headline_dry_ahead" => "未来12小时无降水",
      "label_now" => "现在",
      "label_next_hours" => "未来几小时",
      "label_week" => "本周",
      "label_feels" => "体感",
      "label_rain" => "降雨",
      "label_today" => "今天",
      "label_wind" => "风",
      "label_sunrise" => "日出",
      "label_sunset" => "日落",
      "label_uv" => "紫外线",
      "hilo" => "高 {high} · 低 {low}",
      "updated_at" => "更新于 {time}",
      "compass_n" => "北",
      "compass_ne" => "东北",
      "compass_e" => "东",
      "compass_se" => "东南",
      "compass_s" => "南",
      "compass_sw" => "西南",
      "compass_w" => "西",
      "compass_nw" => "西北",
      "detail_clear" => "晴",
      "detail_rime_fog" => "冻雾",
      "detail_light_drizzle" => "小毛毛雨",
      "detail_dense_drizzle" => "浓毛毛雨",
      "detail_freezing_drizzle" => "冻毛毛雨",
      "detail_light_rain" => "小雨",
      "detail_heavy_rain" => "大雨",
      "detail_freezing_rain" => "冻雨",
      "detail_light_snow" => "小雪",
      "detail_heavy_snow" => "大雪",
      "detail_snow_grains" => "米雪",
      "detail_violent_showers" => "强阵雨",
      "detail_thunderstorm_hail" => "雷暴伴冰雹"
    },
    "ar" => %{
      "headline_storms_until" => "تهدأ العواصف بحلول {time}",
      "headline_storms_ongoing" => "عواصف رعدية خلال الساعات القادمة",
      "headline_storms_from" => "عواصف محتملة من {time}",
      "headline_rain_until" => "يهدأ المطر بحلول {time}",
      "headline_snow_until" => "يهدأ الثلج بحلول {time}",
      "headline_rain_to_snow" => "يتحول المطر إلى ثلج بحلول {time}",
      "headline_snow_to_rain" => "يتحول الثلج إلى مطر بحلول {time}",
      "headline_rain_ongoing" => "أمطار خلال الساعات القادمة",
      "headline_snow_ongoing" => "ثلوج خلال الساعات القادمة",
      "headline_rain_from" => "مطر محتمل من {time}",
      "headline_snow_from" => "ثلج محتمل من {time}",
      "headline_fog_lifting" => "ينقشع الضباب بحلول {time}",
      "headline_peak_heat" => "حتى {temp} عند {time}",
      "headline_bitter_cold" => "برد قارس، حتى {temp}",
      "headline_clearing_by" => "صحو بحلول {time}",
      "headline_clear_night" => "سماء صافية الليلة",
      "headline_dry_ahead" => "جاف خلال الساعات الـ12 القادمة",
      "label_now" => "الآن",
      "label_next_hours" => "الساعات القادمة",
      "label_week" => "هذا الأسبوع",
      "label_feels" => "الإحساس",
      "label_rain" => "المطر",
      "label_today" => "اليوم",
      "label_wind" => "الرياح",
      "label_sunrise" => "الشروق",
      "label_sunset" => "الغروب",
      "label_uv" => "مؤشر UV",
      "hilo" => "العظمى {high} · الصغرى {low}",
      "updated_at" => "تحديث {time}",
      "compass_n" => "شمال",
      "compass_ne" => "شمال شرق",
      "compass_e" => "شرق",
      "compass_se" => "جنوب شرق",
      "compass_s" => "جنوب",
      "compass_sw" => "جنوب غرب",
      "compass_w" => "غرب",
      "compass_nw" => "شمال غرب",
      "detail_clear" => "صافٍ",
      "detail_rime_fog" => "ضباب متجمد",
      "detail_light_drizzle" => "رذاذ خفيف",
      "detail_dense_drizzle" => "رذاذ كثيف",
      "detail_freezing_drizzle" => "رذاذ متجمد",
      "detail_light_rain" => "مطر خفيف",
      "detail_heavy_rain" => "مطر غزير",
      "detail_freezing_rain" => "مطر متجمد",
      "detail_light_snow" => "ثلج خفيف",
      "detail_heavy_snow" => "ثلج كثيف",
      "detail_snow_grains" => "حبيبات ثلج",
      "detail_violent_showers" => "زخات عنيفة",
      "detail_thunderstorm_hail" => "عاصفة رعدية مع برد"
    },
    "ko" => %{
      "headline_storms_until" => "{time}쯤 뇌우 약화",
      "headline_storms_ongoing" => "앞으로 몇 시간 동안 뇌우",
      "headline_storms_from" => "{time}부터 뇌우 가능성",
      "headline_rain_until" => "{time}쯤 비 그침",
      "headline_snow_until" => "{time}쯤 눈 그침",
      "headline_rain_to_snow" => "{time}쯤 비가 눈으로 바뀜",
      "headline_snow_to_rain" => "{time}쯤 눈이 비로 바뀜",
      "headline_rain_ongoing" => "앞으로 몇 시간 동안 비",
      "headline_snow_ongoing" => "앞으로 몇 시간 동안 눈",
      "headline_rain_from" => "{time}부터 비 가능성",
      "headline_snow_from" => "{time}부터 눈 가능성",
      "headline_fog_lifting" => "{time}쯤 안개 걷힘",
      "headline_peak_heat" => "{time}에 최고 {temp}",
      "headline_bitter_cold" => "강추위, 최저 {temp}",
      "headline_clearing_by" => "{time}쯤 맑아짐",
      "headline_clear_night" => "오늘 밤 맑음",
      "headline_dry_ahead" => "앞으로 12시간 비 없음",
      "label_now" => "지금",
      "label_next_hours" => "앞으로 몇 시간",
      "label_week" => "이번 주",
      "label_feels" => "체감",
      "label_rain" => "강수",
      "label_today" => "오늘",
      "label_wind" => "바람",
      "label_sunrise" => "일출",
      "label_sunset" => "일몰",
      "label_uv" => "자외선",
      "hilo" => "최고 {high} · 최저 {low}",
      "updated_at" => "{time} 업데이트",
      "compass_n" => "북",
      "compass_ne" => "북동",
      "compass_e" => "동",
      "compass_se" => "남동",
      "compass_s" => "남",
      "compass_sw" => "남서",
      "compass_w" => "서",
      "compass_nw" => "북서",
      "detail_clear" => "맑음",
      "detail_rime_fog" => "상고대 안개",
      "detail_light_drizzle" => "약한 이슬비",
      "detail_dense_drizzle" => "강한 이슬비",
      "detail_freezing_drizzle" => "어는 이슬비",
      "detail_light_rain" => "약한 비",
      "detail_heavy_rain" => "강한 비",
      "detail_freezing_rain" => "어는 비",
      "detail_light_snow" => "약한 눈",
      "detail_heavy_snow" => "강한 눈",
      "detail_snow_grains" => "싸락눈",
      "detail_violent_showers" => "강한 소나기",
      "detail_thunderstorm_hail" => "우박을 동반한 뇌우"
    },
    "ja" => %{
      "headline_storms_until" => "{time}頃に雷雨は弱まる見込み",
      "headline_storms_ongoing" => "この先数時間は雷雨",
      "headline_storms_from" => "{time}頃から雷雨の可能性",
      "headline_rain_until" => "{time}頃に雨がやむ見込み",
      "headline_snow_until" => "{time}頃に雪がやむ見込み",
      "headline_rain_to_snow" => "{time}頃に雨が雪に変わる見込み",
      "headline_snow_to_rain" => "{time}頃に雪が雨に変わる見込み",
      "headline_rain_ongoing" => "この先数時間は雨",
      "headline_snow_ongoing" => "この先数時間は雪",
      "headline_rain_from" => "{time}頃から雨の可能性",
      "headline_snow_from" => "{time}頃から雪の可能性",
      "headline_fog_lifting" => "{time}頃に霧が晴れる見込み",
      "headline_peak_heat" => "{time}に最高{temp}",
      "headline_bitter_cold" => "厳しい寒さ、最低{temp}",
      "headline_clearing_by" => "{time}頃から晴れる見込み",
      "headline_clear_night" => "今夜は晴れ",
      "headline_dry_ahead" => "この先12時間は降水なし",
      "label_now" => "現在",
      "label_next_hours" => "この先数時間",
      "label_week" => "今週",
      "label_feels" => "体感",
      "label_rain" => "降水",
      "label_today" => "今日",
      "label_wind" => "風",
      "label_sunrise" => "日の出",
      "label_sunset" => "日の入り",
      "label_uv" => "UV",
      "hilo" => "最高 {high} · 最低 {low}",
      "updated_at" => "{time} 更新",
      "compass_n" => "北",
      "compass_ne" => "北東",
      "compass_e" => "東",
      "compass_se" => "南東",
      "compass_s" => "南",
      "compass_sw" => "南西",
      "compass_w" => "西",
      "compass_nw" => "北西",
      "detail_clear" => "晴れ",
      "detail_rime_fog" => "着氷性の霧",
      "detail_light_drizzle" => "弱い霧雨",
      "detail_dense_drizzle" => "強い霧雨",
      "detail_freezing_drizzle" => "着氷性の霧雨",
      "detail_light_rain" => "弱い雨",
      "detail_heavy_rain" => "強い雨",
      "detail_freezing_rain" => "着氷性の雨",
      "detail_light_snow" => "弱い雪",
      "detail_heavy_snow" => "強い雪",
      "detail_snow_grains" => "霧雪",
      "detail_violent_showers" => "激しいにわか雨",
      "detail_thunderstorm_hail" => "ひょうを伴う雷雨"
    }
  }

  @translations Map.merge(@base_translations, @thermochrome_translations, fn _locale, a, b ->
                  Map.merge(a, b)
                end)

  @label_keys ~w(now next_hours week feels rain today wind sunrise sunset uv)
  @compass ~w(n ne e se s sw w nw)

  # Dawn and dusk: this many minutes either side of sunrise and sunset (about
  # civil twilight), shown as transition art.
  @twilight_minutes 30
  # How far ahead `$at` schedules the day/night changes (refetches replace it
  # every 15 minutes; this covers missed refetches and offline players).
  @timed_horizon_hours 24
  # WMO codes with a finer description than their condition key.
  @detail_keys %{
    0 => "clear",
    48 => "rime_fog",
    51 => "light_drizzle",
    55 => "dense_drizzle",
    56 => "freezing_drizzle",
    57 => "freezing_drizzle",
    61 => "light_rain",
    65 => "heavy_rain",
    66 => "freezing_rain",
    67 => "freezing_rain",
    71 => "light_snow",
    75 => "heavy_snow",
    77 => "snow_grains",
    82 => "violent_showers",
    96 => "thunderstorm_hail",
    99 => "thunderstorm_hail"
  }

  @impl true
  def fetch(credentials, %{"location" => %{"lat" => lat, "lng" => lng}} = options)
      when is_number(lat) and is_number(lng) do
    api_key = api_key(credentials, options)
    endpoint = if api_key, do: @commercial_endpoint, else: @free_endpoint

    query =
      options
      |> query_params()
      |> maybe_put_api_key(api_key)
      |> URI.encode_query()

    headers = [{"Accept", "application/json"}, {"User-Agent", "Castmill/1.0"}]

    case HTTPoison.get("#{endpoint}?#{query}", headers, recv_timeout: @timeout) do
      {:ok, %HTTPoison.Response{status_code: 200, body: body}} ->
        with {:ok, response} <- Jason.decode(body),
             {:ok, data} <- transform(response, options["location"], options) do
          {:ok, data, credentials}
        else
          {:error, %Jason.DecodeError{}} -> {:error, :json_parse_error, credentials}
          {:error, reason} -> {:error, reason, credentials}
        end

      {:ok, %HTTPoison.Response{status_code: status}} ->
        {:error, {:http_error, status}, credentials}

      {:error, %HTTPoison.Error{reason: reason}} ->
        {:error, {:network_error, reason}, credentials}
    end
  end

  def fetch(credentials, _options), do: {:error, :invalid_location, credentials}

  # Reads the optional commercial API key from stored credentials (preferred) or
  # from the widget options, normalizing blank values to `nil`.
  @doc false
  def api_key(credentials, options \\ %{}) do
    raw =
      credential_value(credentials, "apikey") ||
        credential_value(options, "apikey")

    case raw do
      value when is_binary(value) ->
        trimmed = String.trim(value)
        if trimmed == "", do: nil, else: trimmed

      _ ->
        nil
    end
  end

  defp credential_value(map, key) when is_map(map) do
    Map.get(map, key) || Map.get(map, String.to_atom(key))
  end

  defp credential_value(_map, _key), do: nil

  defp maybe_put_api_key(params, nil), do: params
  defp maybe_put_api_key(params, api_key), do: Map.put(params, "apikey", api_key)

  @doc false
  def query_params(%{"location" => %{"lat" => lat, "lng" => lng}} = options) do
    %{
      "latitude" => lat,
      "longitude" => lng,
      "current" =>
        "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code," <>
          "wind_speed_10m,is_day,wind_direction_10m",
      "hourly" =>
        "temperature_2m,weather_code,precipitation_probability,is_day,uv_index," <>
          "apparent_temperature",
      "daily" =>
        "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset," <>
          "precipitation_probability_max",
      "forecast_days" => 7,
      "timezone" => "auto",
      "temperature_unit" => temperature_unit(options),
      "wind_speed_unit" => "kmh"
    }
  end

  @doc false
  def transform(response, location, options \\ %{})

  def transform(
        %{
          "current" => current,
          "current_units" => current_units,
          "daily" =>
            %{
              "time" => dates,
              "weather_code" => codes,
              "temperature_2m_max" => maximums,
              "temperature_2m_min" => minimums
            } = daily,
          "daily_units" => daily_units
        } = response,
        location,
        options
      )
      when is_map(current) and is_map(location) do
    locale = display_locale(options)
    temperature_unit = current_units["temperature_2m"] || "°C"
    wind_unit = current_units["wind_speed_10m"] || "km/h"
    daily_unit = daily_units["temperature_2m_max"] || temperature_unit

    forecast =
      [dates, codes, maximums, minimums]
      |> Enum.zip()
      |> Enum.drop(1)
      |> Enum.take(5)
      |> Enum.map(fn {date, code, maximum, minimum} ->
        condition_key = weather_condition_key(code)

        %{
          "date" => date,
          "day" => format_day(date, locale),
          "weather_code" => code,
          "condition_key" => condition_key,
          "icon" => weather_icon(code),
          "condition" => translate(locale, condition_key),
          "temperature" =>
            "#{format_temperature(maximum)}#{daily_unit} / " <>
              "#{format_temperature(minimum)}#{daily_unit}"
        }
      end)

    code = current["weather_code"]
    condition_key = weather_condition_key(code)
    ctx = context(response, daily, locale, options, temperature_unit)

    # No "Feels like --°C" line without a value.
    feels_like =
      if is_number(ctx.apparent),
        do:
          translate(locale, "feels_like", %{
            "temperature" => "#{format_temperature(ctx.apparent)}#{temperature_unit}"
          })

    base = %{
      "display_locale" => locale,
      "location" =>
        truncate_location(location_name(location) || translate(locale, "selected_location")),
      "temperature" => "#{format_temperature(current["temperature_2m"])}#{temperature_unit}",
      "temperature_value" => current["temperature_2m"],
      "temperature_unit" => temperature_unit,
      "feels_like" => feels_like,
      "feels_like_value" => ctx.apparent,
      "condition" => translate(locale, condition_key),
      "condition_key" => condition_key,
      "weather_code" => code,
      "icon" => weather_icon(code),
      "humidity" =>
        translate(locale, "humidity", %{"humidity" => current["relative_humidity_2m"]}),
      "humidity_value" => current["relative_humidity_2m"],
      "wind" =>
        translate(locale, "wind", %{
          "wind" => format_temperature(current["wind_speed_10m"]),
          "unit" => wind_unit
        }),
      "wind_value" => current["wind_speed_10m"],
      "wind_unit" => wind_unit,
      "forecast_title" => translate(locale, "forecast_title"),
      "forecast" => forecast,
      "last_updated" => System.system_time(:second)
    }

    {:ok, base |> Map.merge(thermochrome(ctx), fn _key, existing, _new -> existing end)}
  rescue
    _ -> {:error, :invalid_response}
  end

  def transform(_response, _location, _options), do: {:error, :invalid_response}

  # --- Thermochrome data (spec §5) -------------------------------------------
  #
  # Every block is computed by its own function returning `{:ok, map} | :skip`
  # and run through `run_block/1`, which drops nil values and turns any crash
  # into an empty map, so partial API data can never wipe the payload.

  defp thermochrome(ctx) do
    data =
      [
        &current_block/1,
        &today_block/1,
        &wind_block/1,
        &wind_direction_block/1,
        &rain_chance_block/1,
        &sun_block/1,
        &phase_block/1,
        &hours_block/1,
        &week_block/1,
        &headline_block/1,
        &labels_block/1
      ]
      |> Enum.reduce(%{}, fn block, acc -> Map.merge(acc, run_block(fn -> block.(ctx) end)) end)

    data = Map.merge(data, run_block(fn -> timed_block(ctx, data) end))

    if length(data["hours"] || []) == 6 and length(data["week"] || []) == 7,
      do: Map.put(data, "v", 2),
      else: data
  end

  defp run_block(fun) do
    case fun.() do
      {:ok, map} -> Map.reject(map, fn {_key, value} -> is_nil(value) end)
      :skip -> %{}
    end
  rescue
    _ -> %{}
  end

  defp context(response, daily, locale, options, temperature_unit) do
    current = response["current"]
    hourly = if is_map(response["hourly"]), do: response["hourly"], else: nil
    fahrenheit = temperature_unit(options) == "fahrenheit" or temperature_unit == "°F"
    is_day = if current["is_day"] in [0, 1], do: current["is_day"]
    now = parse_time(current["time"])
    band = band(to_celsius(current["temperature_2m"], fahrenheit))
    i0 = hour_index(hourly, current["time"])
    events = sun_events(daily)
    zone = {response["timezone"], response["utc_offset_seconds"]}
    schedule = schedule(events, now, zone)
    art = art(is_day, band)

    %{
      locale: locale,
      fahrenheit: fahrenheit,
      twelve_hour: fahrenheit and locale == "en",
      current: current,
      code: current["weather_code"],
      is_day: is_day,
      now: now,
      hourly: hourly,
      daily: daily,
      i0: i0,
      band: band,
      art: art,
      apparent: apparent_temperature(current, hourly, i0),
      events: events,
      phase: phase_at(events, now, is_day),
      zone: zone,
      schedule: schedule,
      # Light art now but deep later (a light ground after sunrise): items
      # also carry `glyph_deep` for `$at` to switch to.
      deep_ahead:
        art == "light" and
          Enum.any?(schedule, fn {_at, day, _phase} -> art(day, band) == "deep" end)
    }
  end

  defp art(is_day, band),
    do: if(is_day != 0 and band in ["freezing", "warm"], do: "deep", else: "light")

  # The 15-minute value, else the current hour's forecast (the newest slot may
  # not have every variable yet).
  defp apparent_temperature(current, hourly, i0) do
    case current["apparent_temperature"] do
      value when is_number(value) -> value
      _ when is_integer(i0) -> hourly_at(hourly, "apparent_temperature", i0)
      _ -> nil
    end
  end

  defp current_block(%{current: current, code: code} = ctx) do
    {:ok,
     %{
       "is_day" => ctx.is_day,
       "band" => ctx.band,
       "art" => ctx.art,
       "intensity" => if(is_integer(code), do: intensity(code)),
       "freezing" => if(is_integer(code), do: bool_int(code in [56, 57, 66, 67])),
       "hail" => if(is_integer(code), do: bool_int(code in [96, 99])),
       "condition_detail" => if(is_integer(code), do: condition_detail(ctx.locale, code)),
       "temp_number" => signed_number(current["temperature_2m"]),
       # The hero draws its own slim minus before the digits: at numeral size
       # the font's U+2212 is as wide and heavy as a digit.
       "temp_digits" => unsigned_number(current["temperature_2m"]),
       "temp_minus" =>
         if(is_number(current["temperature_2m"]),
           do: bool_int(round(current["temperature_2m"]) < 0)
         ),
       "feels" => degrees(ctx.apparent),
       "observed_at" => if(is_binary(current["time"]), do: current["time"])
     }}
  end

  defp today_block(%{daily: daily, locale: locale}) do
    high = degrees(first(daily["temperature_2m_max"]))
    low = degrees(first(daily["temperature_2m_min"]))

    {:ok,
     %{
       "today_high" => high,
       "today_low" => low,
       "hilo" =>
         if(high && low,
           do: translate(locale, "hilo", ltr_params(locale, %{"high" => high, "low" => low}))
         )
     }}
  end

  defp wind_block(%{current: %{"wind_speed_10m" => kmh}, fahrenheit: fahrenheit})
       when is_number(kmh) do
    labels = %{
      "kmh" => "#{round(kmh)} km/h",
      "mph" => "#{round(kmh / 1.609344)} mph",
      "ms" => "#{round(kmh / 3.6)} m/s",
      "kn" => "#{round(kmh / 1.852)} kn"
    }

    auto = if fahrenheit, do: labels["mph"], else: labels["kmh"]
    {:ok, %{"wind_labels" => Map.put(labels, "auto", auto)}}
  end

  defp wind_block(_ctx), do: :skip

  defp wind_direction_block(%{current: %{"wind_direction_10m" => from}, locale: locale})
       when is_number(from) do
    point = Enum.at(@compass, rem(round(from / 45), 8))

    {:ok,
     %{
       "wind_arrow_deg" => rem(round(from) + 180, 360),
       "wind_caption" =>
         translate(locale, "label_wind") <>
           "\n" <> no_break(translate(locale, "compass_" <> point))
     }}
  end

  defp wind_direction_block(_ctx), do: :skip

  defp rain_chance_block(%{hourly: hourly, i0: i0}) when is_integer(i0) do
    if is_list(hourly["precipitation_probability"]) do
      value =
        i0..(i0 + 2)
        |> Enum.map(&pop(hourly_at(hourly, "precipitation_probability", &1)))
        |> Enum.max()

      {:ok, %{"rain_chance" => "#{value}%", "rain_chance_value" => value}}
    else
      :skip
    end
  end

  defp rain_chance_block(_ctx), do: :skip

  defp sun_block(%{now: now, daily: daily, locale: locale} = ctx) do
    {sunrise, sunset} = sun_on(daily, now)
    sun_up = ctx.is_day == 1 and not is_nil(sunrise) and not is_nil(sunset)

    position =
      if sun_up and now, do: sun_position(now, sunrise, sunset), else: %{}

    caption =
      cond do
        is_nil(now) ->
          nil

        ctx.is_day == 0 ->
          case next_sunrise(daily, now) do
            nil -> nil
            time -> {time, translate(locale, "label_sunrise")}
          end

        sunset ->
          {sunset, translate(locale, "label_sunset") <> uv_suffix(ctx)}

        true ->
          nil
      end

    {time, text} = caption || {nil, nil}

    {:ok,
     Map.merge(position, %{
       "sun_up" => sun_up,
       "sun_time" => time && format_time(time, ctx.twelve_hour),
       "sun_caption" => text
     })}
  end

  @doc false
  # Position of the sun dot on `arc.svg` (viewBox 0 0 200 100, centre (100,92),
  # radius 80) as percentages of the arc box.
  def sun_position(now, sunrise, sunset) do
    span = NaiveDateTime.diff(sunset, sunrise)

    fraction =
      if span > 0,
        do: (NaiveDateTime.diff(now, sunrise) / span) |> max(0.0) |> min(1.0),
        else: 0.5

    theta = :math.pi() * (1 - fraction)

    %{
      "sun_x_pct" => Float.round((100 + 80 * :math.cos(theta)) / 2, 1),
      "sun_y_pct" => Float.round(92 - 80 * :math.sin(theta), 1)
    }
  end

  defp next_sunrise(daily, now) do
    (daily["sunrise"] || [])
    |> Enum.zip((daily["sunset"] || []) ++ List.duplicate(nil, 7))
    |> Enum.map(fn {sunrise, sunset} -> if sunrise != sunset, do: parse_time(sunrise) end)
    |> Enum.find(&(&1 && NaiveDateTime.compare(&1, now) == :gt))
  end

  # The sunrise and sunset of `now`'s date (today's without `now`); none in
  # polar day or night, which Open-Meteo may report as null or as equal times.
  defp sun_on(daily, now) do
    index =
      (now && Enum.find_index(daily["time"] || [], &(&1 == Date.to_iso8601(now)))) || 0

    sunrise = parse_time(Enum.at(daily["sunrise"] || [], index))
    sunset = parse_time(Enum.at(daily["sunset"] || [], index))
    if sunrise && sunrise == sunset, do: {nil, nil}, else: {sunrise, sunset}
  end

  defp uv_suffix(ctx) do
    case current_uv(ctx) do
      uv when is_number(uv) and uv >= 3 ->
        # On its own line, kept in one piece ("مؤشر UV 7").
        "\n" <> no_break(translate(ctx.locale, "label_uv")) <> "\u00A0#{round(uv)}"

      _ ->
        ""
    end
  end

  # Tile captions are "label\ndetail" (the template keeps the line break);
  # no-break spaces keep a detail such as "شمال غرب" (north-west) whole.
  defp no_break(text), do: String.replace(text, " ", "\u00A0")

  defp current_uv(%{hourly: hourly, i0: i0}) when is_integer(i0),
    do: hourly_at(hourly, "uv_index", i0)

  defp current_uv(_ctx), do: nil

  defp phase_block(%{phase: phase}), do: {:ok, %{"phase" => phase}}

  # --- Daylight schedule ---------------------------------------------------------
  #
  # The payload describes the 15-minute observation, which can be just before a
  # sunrise or a sunset. `$at` lists what changes at each later dawn, sunrise,
  # day, dusk, sunset and night boundary (the player applies the entry in force
  # by its own clock, see packages/player/src/widgets/template/data/timed.ts),
  # so the screen turns to day at sunrise without a refetch.

  # Sunrises and sunsets of every day with both (none in polar day or night),
  # in local time and in order.
  defp sun_events(%{"sunrise" => sunrises, "sunset" => sunsets})
       when is_list(sunrises) and is_list(sunsets) do
    sunrises
    |> Enum.zip(sunsets)
    |> Enum.flat_map(fn {sunrise, sunset} ->
      sunrise = parse_time(sunrise)
      sunset = parse_time(sunset)

      if sunrise && sunset && NaiveDateTime.compare(sunrise, sunset) == :lt,
        do: [{sunrise, :rise}, {sunset, :set}],
        else: []
    end)
  end

  defp sun_events(_daily), do: []

  # 1 from sunrise to sunset, else 0. Only called with sun events (the schedule
  # has no boundaries without them).
  defp solar_is_day([{_first, kind} | _] = events, time) do
    case events |> Enum.filter(fn {at, _} -> NaiveDateTime.compare(at, time) != :gt end) do
      [] -> if kind == :rise, do: 0, else: 1
      past -> if elem(List.last(past), 1) == :rise, do: 1, else: 0
    end
  end

  defp phase_at(events, time, is_day) do
    window = @twilight_minutes * 60

    kind =
      time &&
        Enum.find_value(events, fn {at, kind} ->
          diff = NaiveDateTime.diff(time, at)
          if diff >= -window and diff < window, do: kind
        end)

    case kind do
      :rise -> "dawn"
      :set -> "dusk"
      _ -> if is_day == 0, do: "night", else: "day"
    end
  end

  # `{local_time, is_day, phase}` at every boundary after the observation,
  # within the horizon; none when local times cannot be placed in time.
  defp schedule([], _now, _zone), do: []
  defp schedule(_events, nil, _zone), do: []

  defp schedule(events, now, zone) do
    window = @twilight_minutes * 60
    horizon = NaiveDateTime.add(now, @timed_horizon_hours * 3600)

    if instant_ms(now, zone) do
      events
      |> Enum.flat_map(fn {at, _} ->
        [NaiveDateTime.add(at, -window), at, NaiveDateTime.add(at, window)]
      end)
      |> Enum.filter(
        &(NaiveDateTime.compare(&1, now) == :gt and NaiveDateTime.compare(&1, horizon) != :gt)
      )
      |> Enum.uniq()
      |> Enum.sort(NaiveDateTime)
      |> Enum.map(fn at ->
        is_day = solar_is_day(events, at)
        {at, is_day, phase_at(events, at, is_day)}
      end)
    else
      []
    end
  end

  # Epoch milliseconds of a local time at the location: by its time zone
  # (Tzdata, so DST changes are right), else by the response's UTC offset.
  defp instant_ms(local, {zone, offset}) do
    zoned =
      if is_binary(zone) and zone != "" do
        try do
          DateTime.from_naive(local, zone)
        rescue
          _ -> :error
        end
      end

    case zoned do
      {:ok, at} -> DateTime.to_unix(at, :millisecond)
      {:ambiguous, at, _later} -> DateTime.to_unix(at, :millisecond)
      {:gap, _before, at} -> DateTime.to_unix(at, :millisecond)
      _ when is_number(offset) -> utc_ms(local) - round(offset) * 1000
      _ -> nil
    end
  end

  defp utc_ms(local),
    do: local |> DateTime.from_naive!("Etc/UTC") |> DateTime.to_unix(:millisecond)

  defp timed_block(%{schedule: [_ | _] = schedule} = ctx, data) do
    snapshot = timed_values(ctx, data)

    entries =
      schedule
      |> Enum.map(fn {at, is_day, phase} ->
        later = %{ctx | now: at, is_day: is_day, phase: phase, art: art(is_day, ctx.band)}

        values =
          later
          |> timed_values(data)
          |> Map.merge(item_glyphs(ctx.art, later.art, data))

        {instant_ms(at, ctx.zone), changes(values, snapshot)}
      end)
      |> Enum.dedup_by(fn {_from, set} -> set end)
      |> Enum.drop_while(fn {_from, set} -> set == %{} end)
      |> Enum.map(fn {from, set} -> %{"from" => from, "set" => set} end)

    if entries == [], do: :skip, else: {:ok, %{"$at" => entries}}
  end

  defp timed_block(_ctx, _data), do: :skip

  # What depends on the time of day, as `$at` paths (relative to `data`).
  defp timed_values(ctx, data) do
    ctx = %{ctx | deep_ahead: false}

    now_glyphs =
      if data["hours"] do
        ctx
        |> hour_glyphs(0, ctx.i0)
        |> Map.new(fn {key, value} -> {"hours[0]." <> key, value} end)
      else
        %{}
      end

    [
      fn ctx -> {:ok, %{"is_day" => ctx.is_day, "phase" => ctx.phase, "art" => ctx.art}} end,
      &sun_block/1,
      &headline_block/1
    ]
    |> Enum.reduce(now_glyphs, fn block, acc ->
      Map.merge(acc, run_block(fn -> block.(ctx) end))
    end)
  end

  # When the art variant changes, the other hours and the days switch to the
  # matching glyph the payload already carries (`{"key": …}` copies it).
  defp item_glyphs(art, art, _data), do: %{}

  defp item_glyphs(_from, to, data) do
    hours = Enum.drop(Enum.with_index(data["hours"] || []), 1)
    days = Enum.with_index(data["week"] || [])

    for {list, items} <- [{"hours", hours}, {"week", days}],
        {item, index} <- items,
        path = "#{list}[#{index}]",
        {key, value} <- item_glyph_refs(to, item, path),
        into: %{},
        do: {key, value}
  end

  defp item_glyph_refs("light", %{"glyph_light" => _}, path),
    do: [{path <> ".glyph", %{"key" => "data.#{path}.glyph_light"}}]

  defp item_glyph_refs("deep", %{"glyph_deep" => _}, path) do
    [
      {path <> ".glyph", %{"key" => "data.#{path}.glyph_deep"}},
      {path <> ".glyph_light", %{"key" => "data.#{path}.glyph"}}
    ]
  end

  defp item_glyph_refs(_art, _item, _path), do: []

  # Entries apply over the payload (they do not stack): every value that
  # differs from it, nil for what it has and the entry does not.
  defp changes(values, snapshot) do
    (Map.keys(values) ++ Map.keys(snapshot))
    |> Enum.uniq()
    |> Enum.reject(&(Map.get(values, &1) == Map.get(snapshot, &1)))
    |> Map.new(&{&1, Map.get(values, &1)})
  end

  defp hours_block(%{hourly: hourly, i0: i0} = ctx) when is_integer(i0) do
    window = hourly["temperature_2m"] |> Enum.slice(i0, 16)
    # "Now" shows the observed temperature, so it matches the hero numeral.
    current = ctx.current["temperature_2m"]

    if length(window) == 16 do
      numbers = Enum.filter([current | window], &is_number/1)
      range = if numbers == [], do: nil, else: Enum.min_max(numbers)

      hours =
        for k <- 0..5 do
          i = i0 + 3 * k

          temperature =
            if k == 0 and is_number(current),
              do: current,
              else: hourly_at(hourly, "temperature_2m", i)

          time = parse_time(hourly_at(hourly, "time", i))

          reject_nils(%{
            "label" =>
              if(k == 0,
                do: translate(ctx.locale, "label_now"),
                else: time && format_time(time, ctx.twelve_hour)
              ),
            "temp" => degrees(temperature) || "—",
            "stem_pct" => stem_pct(temperature, range),
            "pop" => pop(hourly_at(hourly, "precipitation_probability", i)),
            "is_now" => k == 0
          })
          |> Map.merge(hour_glyphs(ctx, k, i))
        end

      {:ok, %{"hours" => hours}}
    else
      :skip
    end
  end

  defp hours_block(_ctx), do: :skip

  # Like the temperature, "Now" takes its condition and day/night from the
  # 15-minute current observation, so it matches the hero (no rain glyph next
  # to a clear hero, no sun after sunset); the forecast hour is a fallback.
  defp hour_glyphs(%{hourly: hourly} = ctx, k, i) do
    code =
      if k == 0 and is_integer(ctx.code),
        do: ctx.code,
        else: hourly_at(hourly, "weather_code", i)

    is_day =
      if k == 0 and ctx.is_day in [0, 1],
        do: ctx.is_day,
        else: hourly_at(hourly, "is_day", i)

    # Clear skies around sunrise and sunset take the dawn and dusk glyphs.
    phase =
      if k == 0,
        do: ctx.phase,
        else: phase_at(ctx.events, parse_time(hourly_at(hourly, "time", i)), is_day)

    glyphs(ctx, code, is_day, phase)
  end

  # Navy glyphs suit the light grounds of the temperature theme, but the
  # template's night and brand themes are always dark, so deep days also carry
  # the light glyph (`theme` is template-only, not part of the discriminator).
  defp glyphs(ctx, code, is_day, phase) do
    name = Glyphs.name(code, is_day, phase)

    variants =
      if ctx.art == "deep",
        do: %{"glyph" => Glyphs.uri(name, "deep"), "glyph_light" => Glyphs.uri(name, "light")},
        else: %{"glyph" => Glyphs.uri(name, "light")}

    if ctx.deep_ahead,
      do: Map.put(variants, "glyph_deep", Glyphs.uri(name, "deep")),
      else: variants
  end

  defp stem_pct(temperature, {low, high}) when is_number(temperature) do
    if high == low, do: 50, else: round(15 + 70 * (temperature - low) / (high - low))
  end

  defp stem_pct(_temperature, _range), do: nil

  defp week_block(%{daily: daily} = ctx) do
    days =
      [
        daily["time"],
        daily["weather_code"],
        daily["temperature_2m_max"],
        daily["temperature_2m_min"],
        daily["precipitation_probability_max"] || []
      ]
      |> Enum.map(&Enum.take(&1, 7))
      |> pad_zip()

    highs = days |> Enum.map(&elem(&1, 2)) |> Enum.filter(&is_number/1)
    lows = days |> Enum.map(&elem(&1, 3)) |> Enum.filter(&is_number/1)
    range = if highs != [] and lows != [], do: {Enum.min(lows), Enum.max(highs)}

    week =
      days
      |> Enum.with_index()
      |> Enum.map(fn {{date, code, high, low, pop}, index} ->
        Map.merge(
          reject_nils(%{
            "date" => date,
            "day" =>
              if(index == 0,
                do: translate(ctx.locale, "label_today"),
                else: format_day(date, ctx.locale)
              ),
            "high" => degrees(high) || "—",
            "low" => degrees(low) || "—",
            "band" => band(to_celsius(high, ctx.fahrenheit)),
            "pop" => if(is_number(pop), do: "#{round(pop)}%"),
            "is_today" => index == 0
          }),
          capsule(high, low, range)
        )
        |> Map.merge(glyphs(ctx, code, 1, nil))
      end)

    if week == [], do: :skip, else: {:ok, %{"week" => week}}
  end

  # Zips lists of possibly different lengths, padding the shorter ones with nil
  # (the first list, the dates, sets the length).
  defp pad_zip([dates | rest]) do
    rest = Enum.map(rest, fn list -> list ++ List.duplicate(nil, length(dates)) end)
    Enum.zip([dates | rest])
  end

  defp capsule(high, low, {week_low, week_high}) when is_number(high) and is_number(low) do
    if week_high > week_low do
      range = week_high - week_low
      span = max(4, round(100 * (high - low) / range))
      low_pct = min(round(100 * (low - week_low) / range), 100 - span)
      %{"low_pct" => max(low_pct, 0), "span_pct" => span}
    else
      %{"low_pct" => 48, "span_pct" => 4}
    end
  end

  defp capsule(_high, _low, _range), do: %{}

  defp labels_block(%{locale: locale, now: now} = ctx) do
    labels =
      Map.new(@label_keys, fn key -> {key, translate(locale, "label_" <> key)} end)

    attribution =
      if now,
        do:
          "Open-Meteo · " <>
            translate(locale, "updated_at", %{"time" => format_time(now, ctx.twelve_hour)}),
        else: "Open-Meteo"

    {:ok, %{"labels" => labels, "attribution" => attribution}}
  end

  # --- Headline (spec §5.3) --------------------------------------------------

  defp headline_block(%{hourly: hourly, i0: i0} = ctx) when is_integer(i0) do
    slots =
      i0..(i0 + 11)
      |> Enum.map(fn i ->
        temperature = hourly_at(hourly, "temperature_2m", i)

        %{
          time: parse_time(hourly_at(hourly, "time", i)),
          code: hourly_at(hourly, "weather_code", i),
          # nil when unknown: missing data is no evidence of rain or of dry.
          pop: known_pop(hourly_at(hourly, "precipitation_probability", i)),
          temperature: temperature,
          celsius: to_celsius(temperature, ctx.fahrenheit),
          is_day: hourly_at(hourly, "is_day", i)
        }
      end)

    # The rules read a missing code as "no rain/storm/fog" (e.g. "Rain easing
    # by …" at an unknown hour), so a headline needs the whole window known.
    complete? = Enum.all?(slots, &(&1.time != nil and is_integer(&1.code)))

    case complete? && headline(ctx, slots) do
      {key, params} ->
        {:ok,
         %{
           "headline" =>
             translate(ctx.locale, "headline_" <> key, ltr_params(ctx.locale, params)),
           "headline_key" => key
         }}

      _ ->
        :skip
    end
  end

  defp headline_block(_ctx), do: :skip

  @doc false
  # Returns `{headline_key, params}` for the first matching rule, or nil.
  def headline(ctx, slots) do
    Enum.find_value(
      [
        &storm_now_rule/2,
        &storm_later_rule/2,
        &precipitation_now_rule/2,
        &precipitation_later_rule/2,
        &fog_rule/2,
        &heat_rule/2,
        &cold_rule/2,
        &clearing_rule/2,
        &clear_night_rule/2,
        &dry_rule/2
      ],
      fn rule -> rule.(ctx, slots) end
    )
  end

  defp storm_now_rule(%{code: code} = ctx, [_now | later]) do
    if storm?(code) do
      case Enum.find(later, &(not storm?(&1.code))) do
        nil -> {"storms_ongoing", %{}}
        slot -> {"storms_until", time_param(slot, ctx)}
      end
    end
  end

  # Future-onset rules skip the current-hour slot: it started before now, and
  # the current observation (checked by the "now" rules) supersedes it, so a
  # storm or rain at 14:00 must not become "from 14:00" when it is clear at 14:15.
  defp storm_later_rule(ctx, [_now | later]) do
    case Enum.find(later, &storm?(&1.code)) do
      nil -> nil
      slot -> {"storms_from", time_param(slot, ctx)}
    end
  end

  # Ends at the first hour whose kind differs: rain turning into snow is not
  # "rain for the next hours", and "rain easing" must not wait for the snow.
  defp precipitation_now_rule(%{code: code} = ctx, [_now | later]) do
    if kind = precipitation_kind(code) do
      case Enum.find(later, &(precipitation_kind(&1.code) != kind)) do
        nil -> {kind <> "_ongoing", %{}}
        slot -> {kind <> transition(precipitation_kind(slot.code)), time_param(slot, ctx)}
      end
    end
  end

  defp transition(nil), do: "_until"
  defp transition(next_kind), do: "_to_" <> next_kind

  defp precipitation_later_rule(%{code: code} = ctx, [_now | later]) do
    if is_nil(precipitation_kind(code)) do
      later
      |> Enum.find(&(is_number(&1.pop) and &1.pop >= 50 and precipitation_kind(&1.code) != nil))
      |> case do
        nil ->
          nil

        slot ->
          snow? =
            precipitation_kind(slot.code) == "snow" or
              (is_number(slot.celsius) and slot.celsius <= 0.5)

          {if(snow?, do: "snow_from", else: "rain_from"), time_param(slot, ctx)}
      end
    end
  end

  defp fog_rule(%{code: code} = ctx, [_now | later]) when code in [45, 48] do
    case Enum.find(later, &(&1.code not in [45, 48])) do
      nil -> nil
      slot -> {"fog_lifting", time_param(slot, ctx)}
    end
  end

  defp fog_rule(_ctx, _slots), do: nil

  # Like the onset rules, the extremes skip the current-hour slot: a peak or
  # low at 14:00 has already passed at 14:15 and must not be announced.
  defp heat_rule(ctx, [_now | later]) do
    case later
         |> Enum.filter(&is_number(&1.celsius))
         |> Enum.max_by(& &1.celsius, fn -> nil end) do
      %{celsius: celsius} = slot when celsius >= 30 ->
        {"peak_heat", Map.put(time_param(slot, ctx), "temp", degrees(slot.temperature))}

      _ ->
        nil
    end
  end

  defp cold_rule(_ctx, [_now | later]) do
    case later
         |> Enum.filter(&is_number(&1.celsius))
         |> Enum.min_by(& &1.celsius, fn -> nil end) do
      %{celsius: celsius} = slot when celsius <= -10 ->
        {"bitter_cold", %{"temp" => degrees(slot.temperature)}}

      _ ->
        nil
    end
  end

  defp clearing_rule(%{code: 3, is_day: is_day} = ctx, [_now | later]) when is_day != 0 do
    case Enum.find(later, &(is_integer(&1.code) and &1.code <= 1 and &1.is_day != 0)) do
      nil -> nil
      slot -> {"clearing_by", time_param(slot, ctx)}
    end
  end

  defp clearing_rule(_ctx, _slots), do: nil

  defp clear_night_rule(%{is_day: 0, code: code}, slots) do
    if Enum.all?([code | Enum.map(slots, & &1.code)], &(is_integer(&1) and &1 <= 1)),
      do: {"clear_night", %{}}
  end

  defp clear_night_rule(_ctx, _slots), do: nil

  # "Dry" is only claimed when now and every slot have a known code without
  # precipitation or storms and a known rain chance under 30% (the Rain tile
  # shows it); otherwise no headline is shown rather than a wrong one.
  defp dry_rule(%{code: code}, slots) do
    dry? = fn code ->
      is_integer(code) and not storm?(code) and is_nil(precipitation_kind(code))
    end

    if dry?.(code) and Enum.all?(slots, &(dry?.(&1.code) and is_number(&1.pop) and &1.pop < 30)),
      do: {"dry_ahead", %{}}
  end

  defp time_param(slot, ctx), do: %{"time" => format_time(slot.time, ctx.twelve_hour)}

  defp storm?(code), do: code in 95..99

  defp precipitation_kind(code) when code in 51..67 or code in 80..82, do: "rain"
  defp precipitation_kind(code) when code in 71..77 or code in 85..86, do: "snow"
  defp precipitation_kind(_code), do: nil

  # --- Thermochrome helpers ----------------------------------------------------

  @doc false
  # Temperature band from °C (spec §2.1).
  def band(celsius) when is_number(celsius) do
    cond do
      celsius <= -10 -> "frigid"
      celsius <= 0 -> "freezing"
      celsius < 10 -> "cold"
      celsius < 18 -> "mild"
      celsius < 26 -> "warm"
      celsius < 34 -> "hot"
      true -> "scorching"
    end
  end

  def band(_celsius), do: nil

  defp to_celsius(value, true) when is_number(value), do: (value - 32) * 5 / 9
  defp to_celsius(value, false) when is_number(value), do: value
  defp to_celsius(_value, _fahrenheit), do: nil

  defp intensity(code) when code in 51..75 do
    case rem(code, 10) do
      1 -> 1
      5 -> 3
      _ -> 2
    end
  end

  defp intensity(code) when code in [80, 85], do: 1
  defp intensity(code) when code in [82, 86, 96, 99], do: 3
  defp intensity(_code), do: 2

  defp condition_detail(locale, code) do
    case Map.get(@detail_keys, code) do
      nil -> translate(locale, weather_condition_key(code))
      key -> translate(locale, "detail_" <> key)
    end
  end

  defp bool_int(true), do: 1
  defp bool_int(false), do: 0

  # Rounded integer with a typographic minus (U+2212), e.g. "18" or "−4".
  defp signed_number(value) when is_number(value) do
    case round(value) do
      number when number < 0 -> "−#{-number}"
      number -> "#{number}"
    end
  end

  defp signed_number(_value), do: nil

  defp unsigned_number(value) when is_number(value), do: "#{abs(round(value))}"
  defp unsigned_number(_value), do: nil

  defp degrees(value) do
    case signed_number(value) do
      nil -> nil
      number -> number <> "°"
    end
  end

  defp pop(value) when is_number(value), do: round(value)
  defp pop(_value), do: 0

  defp known_pop(value) when is_number(value), do: round(value)
  defp known_pop(_value), do: nil

  defp first([value | _rest]), do: value
  defp first(_value), do: nil

  defp hourly_at(hourly, key, index) when is_map(hourly) do
    case hourly[key] do
      list when is_list(list) -> Enum.at(list, index)
      _ -> nil
    end
  end

  defp hourly_at(_hourly, _key, _index), do: nil

  # Index of the hourly slot for the current hour (`current.time` truncated to
  # `:00`), or nil when it cannot be found.
  defp hour_index(%{"time" => times}, time) when is_list(times) and is_binary(time) do
    Enum.find_index(times, &(&1 == String.slice(time, 0, 13) <> ":00"))
  end

  defp hour_index(_hourly, _time), do: nil

  defp parse_time(value) when is_binary(value) do
    value = if String.length(value) == 16, do: value <> ":00", else: value

    case NaiveDateTime.from_iso8601(value) do
      {:ok, time} -> time
      _ -> nil
    end
  end

  defp parse_time(_value), do: nil

  # `HH:mm`, or `3 PM` / `4:12 PM` for English with Fahrenheit (spec §5.2).
  defp format_time(%NaiveDateTime{hour: hour, minute: minute}, true) do
    suffix = if hour < 12, do: "AM", else: "PM"
    hour = if rem(hour, 12) == 0, do: 12, else: rem(hour, 12)
    if minute == 0, do: "#{hour} #{suffix}", else: "#{hour}:#{pad(minute)} #{suffix}"
  end

  defp format_time(%NaiveDateTime{hour: hour, minute: minute}, _twelve_hour),
    do: "#{pad(hour)}:#{pad(minute)}"

  defp pad(number), do: number |> Integer.to_string() |> String.pad_leading(2, "0")

  defp reject_nils(map), do: Map.reject(map, fn {_key, value} -> is_nil(value) end)

  # The city reads best on a screen; a full geocoded address ("Mungia, Biscay,
  # Autonomous Community of the Basque Country, 48100, Spain") is the fallback.
  defp location_name(location) do
    Enum.find_value(["city", "address"], fn key ->
      case location[key] do
        value when is_binary(value) ->
          if String.trim(value) != "", do: String.trim(value)

        _ ->
          nil
      end
    end)
  end

  defp truncate_location(location) when is_binary(location) do
    if String.length(location) > 40,
      do: (location |> String.slice(0, 39) |> String.trim_trailing()) <> "…",
      else: location
  end

  defp truncate_location(location), do: location

  defp temperature_unit(%{"fahrenheit" => value}) when value in [true, "true"],
    do: "fahrenheit"

  defp temperature_unit(_options), do: "celsius"

  defp display_locale(options) do
    options
    |> credential_value("display_locale")
    |> normalize_locale()
  end

  defp normalize_locale(locale) when is_binary(locale) do
    locale = locale |> String.split(["-", "_"]) |> List.first()
    if Map.has_key?(@translations, locale), do: locale, else: "en"
  end

  defp normalize_locale(_locale), do: "en"

  defp format_day(date, locale) do
    case Date.from_iso8601(date) do
      {:ok, parsed} ->
        day_key = Enum.at(@day_keys, Date.day_of_week(parsed) - 1)
        translate(locale, day_key)

      _ ->
        date
    end
  end

  defp format_temperature(value) when is_number(value),
    do: :erlang.float_to_binary(value / 1, decimals: 0)

  defp format_temperature(_value), do: "--"

  # In right-to-left locales a lone "34°" inside Arabic text renders as
  # "°34" (the degree sign takes the paragraph direction). Left-to-right
  # marks on both sides keep each temperature in reading order; they are
  # plain characters, so every player (Chrome 38 included) honours them.
  @lrm "\u200E"
  @rtl_locales ~w(ar)
  defp ltr_params(locale, params) when locale in @rtl_locales do
    Map.new(params, fn
      {name, value} when is_binary(value) ->
        if String.contains?(value, "°"),
          do: {name, @lrm <> value <> @lrm},
          else: {name, value}

      pair ->
        pair
    end)
  end

  defp ltr_params(_locale, params), do: params

  defp translate(locale, key, params \\ %{}) do
    template =
      @translations
      |> Map.get(locale, @translations["en"])
      |> Map.get(key, @translations["en"][key] || key)

    Enum.reduce(params, template, fn {name, value}, acc ->
      String.replace(acc, "{#{name}}", to_string(value))
    end)
  end

  defp weather_condition_key(code) when code == 0, do: "clear_sky"
  defp weather_condition_key(code) when code == 1, do: "mostly_clear"
  defp weather_condition_key(code) when code == 2, do: "partly_cloudy"
  defp weather_condition_key(code) when code == 3, do: "overcast"
  defp weather_condition_key(code) when code in [45, 48], do: "fog"
  defp weather_condition_key(code) when code in 51..57, do: "drizzle"
  defp weather_condition_key(code) when code in 61..67, do: "rain"
  defp weather_condition_key(code) when code in 71..77, do: "snow"
  defp weather_condition_key(code) when code in 80..82, do: "rain_showers"
  defp weather_condition_key(code) when code in 85..86, do: "snow_showers"
  defp weather_condition_key(code) when code in 95..99, do: "thunderstorm"
  defp weather_condition_key(_code), do: "weather_unavailable"

  defp weather_icon(code) when code == 0, do: "☀️"
  defp weather_icon(code) when code in 1..2, do: "🌤️"
  defp weather_icon(code) when code == 3, do: "☁️"
  defp weather_icon(code) when code in [45, 48], do: "🌫️"
  defp weather_icon(code) when code in 51..67, do: "🌧️"
  defp weather_icon(code) when code in 71..77, do: "❄️"
  defp weather_icon(code) when code in 80..82, do: "🌦️"
  defp weather_icon(code) when code in 85..86, do: "🌨️"
  defp weather_icon(code) when code in 95..99, do: "⛈️"
  defp weather_icon(_code), do: "🌡️"
end
