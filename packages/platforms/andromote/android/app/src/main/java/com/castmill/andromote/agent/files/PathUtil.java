package com.castmill.andromote.agent.files;

import java.util.ArrayList;
import java.util.List;

/** Validation and normalization of absolute paths received from the viewer. */
public final class PathUtil {
  private PathUtil() {}

  public static final int MAX_PATH = 4096;

  /**
   * Returns the normalized absolute path ({@code .} and {@code ..} resolved, duplicate slashes
   * removed, no trailing slash) or null if the path is not a valid absolute path.
   */
  public static String normalize(String path) {
    if (path == null || path.length() == 0 || path.length() > MAX_PATH) return null;
    if (path.charAt(0) != '/' || path.indexOf('\0') >= 0) return null;
    List<String> parts = new ArrayList<String>();
    for (String seg : path.split("/")) {
      if (seg.length() == 0 || ".".equals(seg)) continue;
      if ("..".equals(seg)) {
        if (!parts.isEmpty()) parts.remove(parts.size() - 1);
        continue;
      }
      parts.add(seg);
    }
    if (parts.isEmpty()) return "/";
    StringBuilder sb = new StringBuilder();
    for (String p : parts) sb.append('/').append(p);
    return sb.toString();
  }

  public static boolean isRoot(String normalized) {
    return "/".equals(normalized);
  }

  /** Name of a direct child entry must not contain separators. */
  public static boolean isValidName(String name) {
    return name != null
        && name.length() > 0
        && name.indexOf('/') < 0
        && name.indexOf('\0') < 0
        && !".".equals(name)
        && !"..".equals(name);
  }
}
