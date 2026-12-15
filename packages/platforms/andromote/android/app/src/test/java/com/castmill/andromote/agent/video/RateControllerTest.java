package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class RateControllerTest {
  @Test
  public void halvesOnCongestionAtMostOncePerSecondDownToTheMinimum() {
    RateController r = new RateController(1_000_000);
    assertTrue(r.congestion(0));
    assertEquals(500_000, r.bitrate());
    assertFalse(r.congestion(500));
    assertEquals(500_000, r.bitrate());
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
    r.congestion(0);
    r.setTarget(4_000_000, 10_000);
    assertEquals(4_000_000, r.bitrate());
    r.congestion(20_000);
    r.setTarget(8_000_000, 21_000);
    assertEquals(2_000_000, r.bitrate());
    r.setTarget(500_000, 22_000);
    assertEquals(500_000, r.bitrate());
  }

  @Test
  public void startsLowAndDoublesEverySecondUntilTheFirstCongestion() {
    RateController r = new RateController(4_000_000);
    assertEquals(RateController.START_BITRATE, r.bitrate());
    long t = 50_000; // a real clock: the first interval starts at the first tick
    assertFalse(r.tick(t));
    assertFalse(r.tick(t + 500));
    assertTrue(r.tick(t + 1_000));
    assertEquals(2_000_000, r.bitrate());
    assertFalse(r.tick(t + 1_500));
    assertTrue(r.tick(t + 2_000));
    assertEquals(4_000_000, r.bitrate());
    assertFalse(r.tick(t + 3_000));
    // A higher target is reached by doubling too.
    r.setTarget(8_000_000, t + 3_000);
    assertEquals(4_000_000, r.bitrate());
    assertTrue(r.tick(t + 4_000));
    assertEquals(8_000_000, r.bitrate());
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
