package com.castmill.andromote.agent;

import com.castmill.andromote.agent.net.Urls;

/** Server URL and device identity resolution (pure, unit tested). */
public final class Config {
  private Config() {}

  /**
   * Server URL order: provisioning file (persisted once read), the player's BASE_URL, the
   * {@code --base-url} argument, then the build-time default. Blank and malformed values are
   * skipped. An {@code http://} URL (allowed only when {@code allowHttp}, i.e. debug builds) stops
   * the search with null: that server was chosen explicitly, so the agent must not enroll with
   * another deployment instead.
   */
  public static String resolveBaseUrl(
      String provisioned, String player, String arg, String buildDefault, boolean allowHttp) {
    String[] candidates = {provisioned, player, arg, buildDefault};
    for (String c : candidates) {
      String n = Urls.normalizeBase(c, allowHttp);
      if (n != null) return n;
      if (Urls.normalizeBase(c, true) != null) return null;
    }
    return null;
  }

  /**
   * Whether two server URLs belong to the same deployment: same host and port (default ports and
   * the scheme are ignored, as older players may use http for the same server).
   */
  public static boolean sameServer(String a, String b) {
    String[] x = hostPort(a);
    String[] y = hostPort(b);
    return x != null && y != null && x[0].equals(y[0]) && x[1].equals(y[1]);
  }

  private static String[] hostPort(String url) {
    String n = Urls.normalizeBase(url, true);
    if (n == null) return null;
    try {
      java.net.URI u = new java.net.URI(n);
      String host = u.getHost();
      if (host == null || host.length() == 0) return null;
      int port = u.getPort();
      if (port == 80 || port == 443) port = -1;
      return new String[] {host.toLowerCase(java.util.Locale.US), String.valueOf(port)};
    } catch (Exception e) {
      return null;
    }
  }

  /** The server URL ({@code url}) from the legacy wrapper's {@code assets/config.json}. */
  public static String legacyServerUrl(String configJson) {
    if (configJson == null) return null;
    try {
      String url = new org.json.JSONObject(configJson).optString("url", "").trim();
      return url.length() == 0 ? null : url;
    } catch (Exception e) {
      return null;
    }
  }

  private static final int S_IFMT = 0170000;
  private static final int S_IFREG = 0100000;
  private static final int SHELL_UID = 2000;

  /**
   * Whether the provisioning file may be trusted, given its {@code {st_uid, st_mode}} from lstat:
   * a regular file (not a symlink) owned by root or shell and writable only by its owner.
   */
  public static boolean isTrustedProvisioningFile(int[] stat) {
    if (stat == null || stat.length < 2) return false;
    int uid = stat[0];
    int mode = stat[1];
    if (uid != 0 && uid != SHELL_UID) return false;
    if ((mode & S_IFMT) != S_IFREG) return false;
    return (mode & 0022) == 0;
  }

  /** Result of {@link #resolveHardwareId}. */
  public static final class Identity {
    public final String hardwareId;
    public final String source;

    Identity(String hardwareId, String source) {
      this.hardwareId = hardwareId;
      this.source = source;
    }
  }

  /**
   * Uses the app's ANDROID_ID unless, on API 26+, the player's SSAID differs (different signing
   * key): then the player's value wins so hardware_id matches the player's registration.
   */
  public static Identity resolveHardwareId(String appAndroidId, String playerSsaid, int sdkInt) {
    boolean scoped = sdkInt >= 26;
    if (scoped && playerSsaid != null && playerSsaid.length() > 0 && !playerSsaid.equals(appAndroidId)) {
      return new Identity(playerSsaid, "ssaid_player");
    }
    if (appAndroidId != null && appAndroidId.length() > 0) return new Identity(appAndroidId, "android_id");
    if (playerSsaid != null && playerSsaid.length() > 0) return new Identity(playerSsaid, "ssaid_player");
    return null;
  }
}
