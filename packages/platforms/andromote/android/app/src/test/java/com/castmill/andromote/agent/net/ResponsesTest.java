package com.castmill.andromote.agent.net;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ResponsesTest {
  @Test
  public void enrollActive() {
    EnrollResult r = EnrollResult.fromResponse(200, "{\"status\":\"active\",\"device_id\":\"d1\",\"token\":\"t\"}");
    assertEquals(EnrollResult.Status.ACTIVE, r.status);
    assertEquals("d1", r.deviceId);
    assertEquals("t", r.token);
    assertEquals(0, r.retryDelayMs(new Backoff(1000, 60000)));
    assertEquals("active", r.wire());
  }

  @Test
  public void enrollActiveWithoutTokenIsError() {
    assertEquals(EnrollResult.Status.ERROR, EnrollResult.fromResponse(200, "{\"status\":\"active\"}").status);
  }

  @Test
  public void enrollStatusesAndDelays() {
    Backoff b = new Backoff(1000, 60000);
    EnrollResult pending = EnrollResult.fromResponse(202, "{\"status\":\"pending\",\"device_id\":\"d\"}");
    assertEquals(EnrollResult.Status.PENDING, pending.status);
    assertEquals(30_000, pending.retryDelayMs(b));
    EnrollResult unknown = EnrollResult.fromResponse(404, "{\"status\":\"unknown_device\"}");
    assertEquals(EnrollResult.Status.UNKNOWN_DEVICE, unknown.status);
    assertEquals(60_000, unknown.retryDelayMs(b));
    EnrollResult revoked = EnrollResult.fromResponse(403, "");
    assertEquals(EnrollResult.Status.REVOKED, revoked.status);
    assertEquals("revoked", revoked.wire());
  }

  @Test
  public void enrollErrorsUseBackoff() {
    Backoff b = new Backoff(1000, 60000);
    EnrollResult r = EnrollResult.fromResponse(500, "<html>");
    assertEquals(EnrollResult.Status.ERROR, r.status);
    assertEquals(1000, r.retryDelayMs(b));
    assertEquals(2000, r.retryDelayMs(b));
    assertEquals(EnrollResult.Status.ERROR, EnrollResult.fromResponse(429, "{}").status);
  }

  @Test
  public void backoffCapsAndResets() {
    Backoff b = new Backoff(1000, 60000);
    long last = 0;
    for (int i = 0; i < 30; i++) last = b.next();
    assertEquals(60000, last);
    b.reset();
    assertEquals(1000, b.next());
  }

  @Test
  public void pollIdleAndInterval() {
    PollResult r = PollResult.fromResponse(200, "{\"session\":null,\"poll_interval\":1}");
    assertEquals(PollResult.Kind.IDLE, r.kind);
    assertEquals(1000, r.pollIntervalMs);
    assertEquals(60_000, PollResult.fromResponse(200, "{\"poll_interval\":999}").pollIntervalMs);
  }

  @Test
  public void pollSession() {
    PollResult r =
        PollResult.fromResponse(
            200,
            "{\"session\":{\"id\":\"s\",\"token\":\"tok\",\"relay_path\":\"/andromote/relay/websocket\","
                + "\"video\":{\"codec\":\"jpeg\",\"max_size\":720,\"bitrate\":500000,\"fps\":10}}}");
    assertEquals(PollResult.Kind.SESSION, r.kind);
    assertEquals("s", r.session.id);
    assertEquals("tok", r.session.token);
    assertEquals("jpeg", r.session.codec);
    assertEquals(720, r.session.maxSize);
    assertEquals(500000, r.session.bitrate);
    assertEquals(10, r.session.fps);
  }

  @Test
  public void pollSessionDefaults() {
    PollResult r = PollResult.fromResponse(200, "{\"session\":{\"id\":\"s\",\"token\":\"t\"}}");
    assertEquals("/andromote/relay/websocket", r.session.relayPath);
    assertEquals("h264", r.session.codec);
    assertEquals(1280, r.session.maxSize);
  }

  @Test
  public void pollErrors() {
    assertEquals(PollResult.Kind.UNAUTHORIZED, PollResult.fromResponse(401, "").kind);
    assertEquals(PollResult.Kind.ERROR, PollResult.fromResponse(502, "").kind);
    assertEquals(PollResult.Kind.ERROR, PollResult.fromResponse(200, "nope").kind);
    assertEquals(PollResult.Kind.ERROR, PollResult.fromResponse(200, "{\"session\":{\"id\":\"s\"}}").kind);
    assertNull(PollResult.fromResponse(401, "").session);
  }

  @Test
  public void relayUrls() {
    assertEquals(
        "wss://api.castmill.io/andromote/relay/websocket?token=a%2Bb%3D",
        Urls.relayUrl("https://api.castmill.io/", "/andromote/relay/websocket", "a+b="));
    assertEquals(
        "ws://10.0.2.2:4000/andromote/relay/websocket?token=x",
        Urls.relayUrl("http://10.0.2.2:4000", "/andromote/relay/websocket", "x"));
    assertEquals("HTTPS://h", Urls.normalizeBase(" HTTPS://h// "));
    assertNull(Urls.normalizeBase("ftp://h"));
    assertNull(Urls.normalizeBase("https://"));
    assertNull(Urls.normalizeBase(null));
    assertNull(Urls.normalizeBase("http://h", false));
    assertEquals("http://h", Urls.normalizeBase("http://h", true));
    assertEquals("https://h", Urls.normalizeBase("https://h", false));
  }
}
