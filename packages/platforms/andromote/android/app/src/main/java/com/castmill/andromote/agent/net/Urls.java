package com.castmill.andromote.agent.net;

import java.net.URLEncoder;

/** URL helpers (pure, unit tested). */
public final class Urls {
  private Urls() {}

  /** Trims whitespace and trailing slashes; null unless http(s). */
  public static String normalizeBase(String url) {
    return normalizeBase(url, true);
  }

  /** Like {@link #normalizeBase(String)}, but null for {@code http://} unless {@code allowHttp}. */
  public static String normalizeBase(String url, boolean allowHttp) {
    if (url == null) return null;
    String u = url.trim();
    while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
    String lower = u.toLowerCase(java.util.Locale.US);
    boolean http = lower.startsWith("http://");
    if (!lower.startsWith("https://") && !(http && allowHttp)) return null;
    if (u.indexOf("://") + 3 >= u.length()) return null;
    return u;
  }

  /** {@code ws(s)://host/<relayPath>?token=<token>} for an http(s) base URL. */
  public static String relayUrl(String base, String relayPath, String token) {
    String b = normalizeBase(base);
    if (b == null) throw new IllegalArgumentException("invalid base url");
    String ws = b.regionMatches(true, 0, "https://", 0, 8) ? "wss://" + b.substring(8) : "ws://" + b.substring(7);
    try {
      String sep = relayPath.indexOf('?') >= 0 ? "&" : "?";
      return ws + relayPath + sep + "token=" + URLEncoder.encode(token, "UTF-8");
    } catch (java.io.UnsupportedEncodingException e) {
      throw new IllegalStateException(e);
    }
  }
}
