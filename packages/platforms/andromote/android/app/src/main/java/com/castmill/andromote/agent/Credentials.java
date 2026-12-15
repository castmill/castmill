package com.castmill.andromote.agent;

import org.json.JSONObject;

/** The Castmill player's stored device credentials. */
public final class Credentials {
  public final String deviceId;
  public final String token;

  Credentials(String deviceId, String token) {
    this.deviceId = deviceId;
    this.token = token;
  }

  /** Parses {@code {"device":{"id","token"}}} (also accepts a flat {@code {"id","token"}}). */
  public static Credentials parse(String json) {
    if (json == null || json.trim().length() == 0) return null;
    try {
      JSONObject o = new JSONObject(json);
      JSONObject d = o.optJSONObject("device");
      if (d == null) d = o;
      String id = d.optString("id", "");
      String token = d.optString("token", "");
      if (id.length() == 0 || token.length() == 0) return null;
      return new Credentials(id, token);
    } catch (Throwable t) {
      return null;
    }
  }
}
