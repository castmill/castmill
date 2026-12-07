package com.castmill.andromote.agent.net;

import org.json.JSONObject;

/** Interpretation of a {@code POST /andromote/enroll} response (pure, unit tested). */
public final class EnrollResult {
  public enum Status {
    ACTIVE,
    PENDING,
    UNKNOWN_DEVICE,
    REVOKED,
    ERROR
  }

  public static final long PENDING_RETRY_MS = 30_000;
  public static final long UNKNOWN_RETRY_MS = 60_000;
  public static final long REVOKED_RETRY_MS = 10 * 60_000;

  public final Status status;
  public final String deviceId;
  public final String token;
  public final String message;

  EnrollResult(Status status, String deviceId, String token, String message) {
    this.status = status;
    this.deviceId = deviceId;
    this.token = token;
    this.message = message;
  }

  public static EnrollResult error(String message) {
    return new EnrollResult(Status.ERROR, null, null, message);
  }

  public static EnrollResult fromResponse(int code, String body) {
    JSONObject json = null;
    try {
      if (body != null && body.trim().length() > 0) json = new JSONObject(body);
    } catch (Throwable ignored) {
      // non-JSON body (proxy error page)
    }
    String status = json != null ? json.optString("status", "") : "";
    String deviceId = json != null ? emptyToNull(json.optString("device_id", "")) : null;
    if (code == 200 && "active".equals(status)) {
      String token = json.optString("token", "");
      if (token.length() == 0) return error("active without token");
      return new EnrollResult(Status.ACTIVE, deviceId, token, null);
    }
    if (code == 202 || "pending".equals(status)) {
      return new EnrollResult(Status.PENDING, deviceId, null, null);
    }
    if (code == 404 || "unknown_device".equals(status)) {
      return new EnrollResult(Status.UNKNOWN_DEVICE, null, null, null);
    }
    if (code == 403 || "revoked".equals(status)) {
      return new EnrollResult(Status.REVOKED, null, null, null);
    }
    return error("http " + code);
  }

  /** Delay before the next enroll attempt; {@code backoff} is used for errors. */
  public long retryDelayMs(Backoff backoff) {
    switch (status) {
      case PENDING:
        return PENDING_RETRY_MS;
      case UNKNOWN_DEVICE:
        return UNKNOWN_RETRY_MS;
      case REVOKED:
        return REVOKED_RETRY_MS;
      case ACTIVE:
        return 0;
      default:
        return backoff.next();
    }
  }

  /** Value reported as {@code enrollment} in status.json. */
  public String wire() {
    switch (status) {
      case ACTIVE:
        return "active";
      case PENDING:
        return "pending";
      case UNKNOWN_DEVICE:
        return "unknown_device";
      case REVOKED:
        return "revoked";
      default:
        return "error";
    }
  }

  private static String emptyToNull(String s) {
    return s == null || s.length() == 0 ? null : s;
  }
}
