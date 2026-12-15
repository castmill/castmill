package com.castmill.andromote.agent.update;

import java.net.URI;
import java.util.Locale;
import org.json.JSONObject;

/**
 * An update manifest ({@code android/andromote/<version>/manifest.json}, written by
 * build-players.yml): {@code {version, versionCode, url, sha256, size}} where {@code url} is
 * relative to the manifest. Pure, unit tested.
 */
public final class UpdateManifest {
  public static final int MAX_MANIFEST_BYTES = 64 * 1024;
  public static final long MAX_APK_BYTES = 64L * 1024 * 1024;

  public final String version;
  public final int versionCode;
  public final String apkUrl;
  public final String sha256;
  public final long size;

  UpdateManifest(String version, int versionCode, String apkUrl, String sha256, long size) {
    this.version = version;
    this.versionCode = versionCode;
    this.apkUrl = apkUrl;
    this.sha256 = sha256;
    this.size = size;
  }

  /**
   * Parses and validates a manifest. The APK must be served from the manifest's origin over
   * https ({@code allowHttp} is for debug builds only).
   *
   * @throws IllegalArgumentException with a short reason when the manifest is not usable
   */
  public static UpdateManifest parse(String json, String manifestUrl, boolean allowHttp) {
    JSONObject o;
    try {
      o = new JSONObject(json);
    } catch (Exception e) {
      throw new IllegalArgumentException("invalid manifest");
    }
    String version = o.optString("version", "");
    int code = o.optInt("versionCode", 0);
    String sha = o.optString("sha256", "").toLowerCase(Locale.US);
    long size = o.optLong("size", 0);
    String url = o.optString("url", o.optString("file", ""));
    if (version.length() == 0 || code <= 0) throw new IllegalArgumentException("manifest has no version");
    if (!sha.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("manifest has no sha256");
    if (size <= 0 || size > MAX_APK_BYTES) throw new IllegalArgumentException("manifest has an invalid size");
    return new UpdateManifest(version, code, resolve(manifestUrl, url, allowHttp), sha, size);
  }

  /** Resolves the APK url against the manifest url; both must share scheme, host and port. */
  static String resolve(String manifestUrl, String url, boolean allowHttp) {
    if (url.length() == 0) throw new IllegalArgumentException("manifest has no url");
    URI base;
    URI apk;
    try {
      base = new URI(manifestUrl);
      apk = base.resolve(url);
    } catch (Exception e) {
      throw new IllegalArgumentException("invalid update url");
    }
    if (!allowedScheme(base.getScheme(), allowHttp) || base.getHost() == null) {
      throw new IllegalArgumentException("update url must use https");
    }
    if (!base.getScheme().equalsIgnoreCase(String.valueOf(apk.getScheme()))
        || !base.getHost().equalsIgnoreCase(String.valueOf(apk.getHost()))
        || base.getPort() != apk.getPort()) {
      throw new IllegalArgumentException("update is not served by the update host");
    }
    return apk.toString();
  }

  static boolean allowedScheme(String scheme, boolean allowHttp) {
    return "https".equalsIgnoreCase(scheme) || (allowHttp && "http".equalsIgnoreCase(scheme));
  }
}
