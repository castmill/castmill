package com.castmill.andromote.agent.update;

import org.json.JSONObject;

/**
 * A self-update, persisted as {@code <state>/update/update.json} so that an agent restarted (or
 * replaced by the new version) knows what happened. Pure, unit tested.
 */
public final class UpdateRecord {
  public static final String DOWNLOADING = "downloading";
  public static final String VERIFYING = "verifying";
  public static final String PREFLIGHT = "preflight";
  public static final String INSTALLING = "installing";
  public static final String PROBATION = "probation";
  public static final String SUCCEEDED = "succeeded";
  public static final String FAILED = "failed";
  public static final String ROLLED_BACK = "rolled_back";

  public String id;
  public String version;
  public String manifestUrl;
  /** The manifest's versionCode, once known. */
  public int versionCode;
  public String fromVersion;
  public int fromVersionCode;
  public String state;
  public String error;
  /** Whether the server has received the final state. */
  public boolean reported;

  public boolean isFinal() {
    return SUCCEEDED.equals(state) || FAILED.equals(state) || ROLLED_BACK.equals(state);
  }

  /** Whether the install has started (the guard script owns the outcome from then on). */
  public boolean installStarted() {
    return INSTALLING.equals(state) || PROBATION.equals(state);
  }

  public void finish(String finalState, String reason) {
    state = finalState;
    error = reason;
    reported = false;
  }

  /** The {@code update_status} poll metadata. */
  public JSONObject statusJson() {
    JSONObject o = new JSONObject();
    try {
      o.put("id", id);
      o.put("state", state);
      o.put("error", error != null ? error : JSONObject.NULL);
    } catch (Exception ignored) {
      // cannot happen
    }
    return o;
  }

  public String toJson() {
    JSONObject o = new JSONObject();
    try {
      o.put("id", id);
      o.put("version", version);
      o.put("manifest_url", manifestUrl);
      o.put("version_code", versionCode);
      o.put("from_version", fromVersion);
      o.put("from_version_code", fromVersionCode);
      o.put("state", state);
      o.put("error", error != null ? error : JSONObject.NULL);
      o.put("reported", reported);
    } catch (Exception ignored) {
      // cannot happen
    }
    return o.toString();
  }

  /** Parses a saved record; null when missing or invalid. */
  public static UpdateRecord parse(String json) {
    if (json == null) return null;
    try {
      JSONObject o = new JSONObject(json);
      UpdateRecord r = new UpdateRecord();
      r.id = o.optString("id", "");
      r.version = o.optString("version", "");
      r.manifestUrl = o.optString("manifest_url", "");
      r.versionCode = o.optInt("version_code", 0);
      r.fromVersion = o.optString("from_version", "");
      r.fromVersionCode = o.optInt("from_version_code", 0);
      r.state = o.optString("state", "");
      r.error = o.isNull("error") ? null : o.optString("error", null);
      r.reported = o.optBoolean("reported", false);
      return r.id.length() > 0 && r.state.length() > 0 ? r : null;
    } catch (Exception e) {
      return null;
    }
  }
}
