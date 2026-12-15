package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class EncoderHealthTest {
  @Test
  public void retriesUntilTooManyFailuresInTheWindow() {
    EncoderHealth h = new EncoderHealth();
    assertTrue(h.failure(1_000));
    assertTrue(h.failure(2_000));
    assertFalse(h.failure(3_000));

    // Failures older than the window are forgotten.
    h = new EncoderHealth();
    assertTrue(h.failure(0));
    assertTrue(h.failure(EncoderHealth.WINDOW_MS - 1));
    assertTrue(h.failure(EncoderHealth.WINDOW_MS + 10));
    assertFalse(h.failure(EncoderHealth.WINDOW_MS + 20));
  }

  @Test
  public void blamesFailuresShortlyAfterAParameterChange() {
    assertTrue(EncoderHealth.blameParams(10_000, 9_800));
    assertTrue(EncoderHealth.blameParams(10_000, 10_000 - EncoderHealth.PARAMS_BLAME_MS));
    assertFalse(EncoderHealth.blameParams(10_000, 10_000 - EncoderHealth.PARAMS_BLAME_MS - 1));
    assertFalse(EncoderHealth.blameParams(10_000, 0));
  }

  @Test
  public void restartsForSignificantBitrateChangesOnlyAfterAMinimumAge() {
    int c = 2_000_000;
    assertFalse(EncoderHealth.restartForBitrate(c, c, 60_000));
    assertFalse(EncoderHealth.restartForBitrate(c, 1_800_000, 60_000));
    assertFalse(EncoderHealth.restartForBitrate(c, 1_000_000, EncoderHealth.MIN_RESTART_DOWN_MS - 1));
    assertTrue(EncoderHealth.restartForBitrate(c, 1_000_000, EncoderHealth.MIN_RESTART_DOWN_MS));
    assertFalse(EncoderHealth.restartForBitrate(c, 3_000_000, EncoderHealth.MIN_RESTART_UP_MS - 1));
    assertTrue(EncoderHealth.restartForBitrate(c, 3_000_000, EncoderHealth.MIN_RESTART_UP_MS));
  }
}
