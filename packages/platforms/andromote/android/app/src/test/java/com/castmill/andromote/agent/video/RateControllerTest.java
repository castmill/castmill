package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class RateControllerTest {
  @Test
  public void halvesOnCongestionAtMostOncePerSecondDownToTheMinimum() {
    RateController r = new RateController(2_000_000);
    assertTrue(r.congestion(0));
    assertEquals(1_000_000, r.bitrate());
    assertFalse(r.congestion(500));
    assertEquals(1_000_000, r.bitrate());
    long t = 1_000;
    while (r.congestion(t)) t += 1_000;
    assertEquals(RateController.MIN_BITRATE, r.bitrate());
  }

  @Test
  public void growsBackSlowlyOnlyAfterTheLinkWasClear() {
    RateController r = new RateController(1_000_000);
    r.congestion(0);
    assertFalse(r.tick(4_000));
    assertTrue(r.tick(5_000));
    assertEquals(625_001, r.bitrate());
    assertFalse(r.tick(6_000));
    long t = 7_000;
    while (r.tick(t)) t += 2_000;
    assertEquals(1_000_000, r.bitrate());
  }

  @Test
  public void targetChangesApplyImmediatelyUnlessRecentlyCongested() {
    RateController r = new RateController(1_000_000);
    r.setTarget(4_000_000, 0);
    assertEquals(4_000_000, r.bitrate());
    r.congestion(10_000);
    r.setTarget(8_000_000, 11_000);
    assertEquals(2_000_000, r.bitrate());
    r.setTarget(500_000, 12_000);
    assertEquals(500_000, r.bitrate());
  }

  @Test
  public void jpegQualityAndFrameRateFollowTheLevel() {
    RateController r = new RateController(1_000_000);
    assertEquals(RateController.MAX_JPEG_QUALITY, r.jpegQuality());
    assertEquals(100, r.jpegIntervalMs(10));
    r.congestion(0);
    r.congestion(1_000);
    r.congestion(2_000);
    r.congestion(3_000);
    assertEquals(RateController.MIN_BITRATE, r.bitrate());
    assertTrue(r.jpegQuality() < 30);
    assertEquals(1_000, r.jpegIntervalMs(10));
  }
}
