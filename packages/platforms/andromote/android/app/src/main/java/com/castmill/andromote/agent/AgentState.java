package com.castmill.andromote.agent;

import org.json.JSONObject;

/** Shared, mutable agent status (exposed via status.json and the abstract socket). */
public final class AgentState {
  public volatile String enrollment = "starting";
  public volatile boolean online;
  public volatile String sessionId;
  public volatile boolean viewerConnected;
  public volatile String lastError;
  public volatile String rootMode;
  public volatile String idSource;
  public volatile String hardwareId;
  public volatile String baseUrl;
  public volatile String deviceId;
  public volatile String appVersion;
  /** Player keep-alive status (PlayerKeeper); null until its first tick. */
  public volatile JSONObject playerKeepAlive;
  public final long startedAt = System.currentTimeMillis();

  /** Never contains tokens, secrets or credentials. */
  public synchronized JSONObject toJson(int pid, int uid, int sdkInt, String agentVersion) {
    JSONObject o = new JSONObject();
    try {
      o.put("updated_at", System.currentTimeMillis());
      o.put("started_at", startedAt);
      o.put("pid", pid);
      o.put("uid", uid);
      o.put("enrollment", enrollment);
      o.put("online", online);
      o.put("session_id", sessionId != null ? sessionId : JSONObject.NULL);
      o.put("viewer_connected", viewerConnected);
      o.put("last_error", lastError != null ? lastError : JSONObject.NULL);
      o.put("root_mode", rootMode);
      o.put("id_source", idSource);
      o.put("hardware_id", hardwareId);
      o.put("device_id", deviceId != null ? deviceId : JSONObject.NULL);
      o.put("base_url", baseUrl);
      o.put("agent_version", agentVersion);
      o.put("app_version", appVersion);
      o.put("sdk_int", sdkInt);
      o.put("player_keepalive", playerKeepAlive != null ? playerKeepAlive : JSONObject.NULL);
    } catch (Exception ignored) {
      // cannot happen for these values
    }
    return o;
  }
}
