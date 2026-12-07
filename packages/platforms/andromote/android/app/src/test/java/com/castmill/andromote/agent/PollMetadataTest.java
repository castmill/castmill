package com.castmill.andromote.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class PollMetadataTest {
  private static JSONObject meta(String version) throws Exception {
    return new JSONObject().put("app_version", version).put("root_mode", "su");
  }

  @Test
  public void sendsMetadataOnlyWhenChangedStaleOrAfterAFailure() throws Exception {
    PollMetadata p = new PollMetadata();
    JSONObject body = new JSONObject();
    assertTrue(p.addTo(body, meta("1"), 0));
    assertEquals("1", body.getString("app_version"));

    body = new JSONObject();
    assertFalse(p.addTo(body, meta("1"), 60_000));
    assertFalse(body.has("app_version"));

    assertTrue(p.addTo(new JSONObject(), meta("2"), 120_000));
    assertTrue(p.addTo(new JSONObject(), meta("2"), 120_000 + PollMetadata.REFRESH_MS));

    p.reset();
    assertTrue(p.addTo(new JSONObject(), meta("2"), 120_001 + PollMetadata.REFRESH_MS));
  }
}
