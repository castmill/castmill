package com.castmill.andromote.agent;

import java.util.Iterator;
import org.json.JSONObject;

/**
 * Keeps poll requests small: installation metadata (versions, capabilities, screen) is only sent
 * when it changed, after a failed poll, or every {@link #REFRESH_MS} as a safety net. The server
 * only updates the fields that are present.
 */
final class PollMetadata {
  static final long REFRESH_MS = 30 * 60_000L;

  private String lastSent;
  private long lastSentAt;

  /** Adds {@code metadata} to {@code body} if it should be sent; returns true if it was. */
  synchronized boolean addTo(JSONObject body, JSONObject metadata, long now) throws Exception {
    String json = metadata.toString();
    if (json.equals(lastSent) && now - lastSentAt < REFRESH_MS) return false;
    for (Iterator<String> it = metadata.keys(); it.hasNext(); ) {
      String key = it.next();
      body.put(key, metadata.get(key));
    }
    lastSent = json;
    lastSentAt = now;
    return true;
  }

  /** The last poll may not have reached the server: send everything again. */
  synchronized void reset() {
    lastSent = null;
  }
}
