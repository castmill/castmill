package com.castmill.andromote.agent;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Minimal parsers for Android's text XML files (shared_prefs, settings_ssaid.xml). Binary XML
 * (ABX, Android 12+) is detected and rejected.
 */
public final class PrefsXml {
  private PrefsXml() {}

  private static final Pattern STRING =
      Pattern.compile("<string\\s+name=\"([^\"]*)\"\\s*(?:/>|>(.*?)</string>)", Pattern.DOTALL);
  private static final Pattern VALUE =
      Pattern.compile("<(int|long|boolean|float)\\s+name=\"([^\"]*)\"\\s+value=\"([^\"]*)\"\\s*/>");
  private static final Pattern SETTING = Pattern.compile("<setting\\s([^>]*?)/?>", Pattern.DOTALL);
  private static final Pattern ATTR = Pattern.compile("([A-Za-z_:][\\w:.-]*)\\s*=\\s*\"([^\"]*)\"");

  public static boolean isBinaryXml(byte[] data) {
    return data != null && data.length >= 3 && data[0] == 'A' && data[1] == 'B' && data[2] == 'X';
  }

  /** Parses {@code <map>} shared preferences into name -> value (strings decoded). */
  public static Map<String, String> parseSharedPrefs(String xml) {
    Map<String, String> out = new HashMap<String, String>();
    if (xml == null) return out;
    Matcher m = STRING.matcher(xml);
    while (m.find()) {
      String body = m.group(2);
      out.put(decode(m.group(1)), body == null ? "" : decode(body));
    }
    Matcher v = VALUE.matcher(xml);
    while (v.find()) out.put(decode(v.group(2)), decode(v.group(3)));
    return out;
  }

  /** Returns attribute maps of every {@code <setting>} element. */
  public static List<Map<String, String>> parseSettings(String xml) {
    List<Map<String, String>> out = new ArrayList<Map<String, String>>();
    if (xml == null) return out;
    Matcher m = SETTING.matcher(xml);
    while (m.find()) {
      Map<String, String> attrs = new HashMap<String, String>();
      Matcher a = ATTR.matcher(m.group(1));
      while (a.find()) attrs.put(a.group(1), decode(a.group(2)));
      out.add(attrs);
    }
    return out;
  }

  /** SSAID (per-app ANDROID_ID) of {@code pkg} from settings_ssaid.xml, or null. */
  public static String ssaidFor(String xml, String pkg) {
    for (Map<String, String> s : parseSettings(xml)) {
      if (pkg.equals(s.get("package"))) {
        String value = s.get("value");
        if (value != null && value.length() > 0) return value;
      }
    }
    return null;
  }

  static String decode(String s) {
    if (s.indexOf('&') < 0) return s;
    StringBuilder sb = new StringBuilder(s.length());
    int i = 0;
    while (i < s.length()) {
      char c = s.charAt(i);
      if (c == '&') {
        int semi = s.indexOf(';', i);
        if (semi > i) {
          String ent = s.substring(i + 1, semi);
          String rep = entity(ent);
          if (rep != null) {
            sb.append(rep);
            i = semi + 1;
            continue;
          }
        }
      }
      sb.append(c);
      i++;
    }
    return sb.toString();
  }

  private static String entity(String e) {
    if ("amp".equals(e)) return "&";
    if ("lt".equals(e)) return "<";
    if ("gt".equals(e)) return ">";
    if ("quot".equals(e)) return "\"";
    if ("apos".equals(e)) return "'";
    try {
      if (e.startsWith("#x") || e.startsWith("#X")) {
        return new String(Character.toChars(Integer.parseInt(e.substring(2), 16)));
      }
      if (e.startsWith("#")) return new String(Character.toChars(Integer.parseInt(e.substring(1))));
    } catch (RuntimeException ignored) {
      return null;
    }
    return null;
  }
}
