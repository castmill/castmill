package com.castmill.andromote.agent.net;

import org.json.JSONObject;

/** Interpretation of a {@code POST /andromote/poll} response (pure, unit tested). */
public final class PollResult {
  public enum Kind {
    IDLE,
    SESSION,
    UNAUTHORIZED,
    ERROR
  }

  public final Kind kind;
  public final SessionInfo session;
  public final long pollIntervalMs;
  public final String message;

  PollResult(Kind kind, SessionInfo session, long pollIntervalMs, String message) {
    this.kind = kind;
    this.session = session;
    this.pollIntervalMs = pollIntervalMs;
    this.message = message;
  }

  public static PollResult error(String message) {
    return new PollResult(Kind.ERROR, null, 0, message);
  }

  public static PollResult fromResponse(int code, String body) {
    if (code == 401) return new PollResult(Kind.UNAUTHORIZED, null, 0, null);
    if (code != 200) return error("http " + code);
    try {
      JSONObject json = new JSONObject(body);
      long interval = Math.max(0, Math.min(60, json.optLong("poll_interval", 1))) * 1000L;
      JSONObject s = json.optJSONObject("session");
      if (s == null) return new PollResult(Kind.IDLE, null, interval, null);
      SessionInfo info = SessionInfo.parse(s);
      if (info == null) return error("invalid session");
      return new PollResult(Kind.SESSION, info, interval, null);
    } catch (Throwable t) {
      return error("invalid response");
    }
  }

  /** A session offered by the server. */
  public static final class SessionInfo {
    public final String id;
    public final String token;
    public final String relayPath;
    public final String codec;
    public final int maxSize;
    public final int bitrate;
    public final int fps;

    SessionInfo(String id, String token, String relayPath, String codec, int maxSize, int bitrate, int fps) {
      this.id = id;
      this.token = token;
      this.relayPath = relayPath;
      this.codec = codec;
      this.maxSize = maxSize;
      this.bitrate = bitrate;
      this.fps = fps;
    }

    static SessionInfo parse(JSONObject s) {
      String id = s.optString("id", "");
      String token = s.optString("token", "");
      if (id.length() == 0 || token.length() == 0) return null;
      String path = s.optString("relay_path", "/andromote/relay/websocket");
      if (!path.startsWith("/")) path = "/" + path;
      JSONObject v = s.optJSONObject("video");
      if (v == null) v = new JSONObject();
      return new SessionInfo(
          id,
          token,
          path,
          "jpeg".equals(v.optString("codec")) ? "jpeg" : "h264",
          v.optInt("max_size", 1280),
          v.optInt("bitrate", 2_000_000),
          v.optInt("fps", 24));
    }
  }
}
