package com.castmill.andromote.agent;

import com.castmill.andromote.agent.net.Urls;

/** Server URL and device identity resolution (pure, unit tested). */
public final class Config {
  private Config() {}

  /**
   * Server URL order: provisioning file (persisted once read), the player's BASE_URL, the
   * {@code --base-url} argument, then the build-time default.
   */
  public static String resolveBaseUrl(String provisioned, String player, String arg, String buildDefault) {
    String[] candidates = {provisioned, player, arg, buildDefault};
    for (String c : candidates) {
      String n = Urls.normalizeBase(c);
      if (n != null) return n;
    }
    return null;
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
