package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class AutoQualityTest {
  /** Feeds {@code bitrate} every 100 ms from {@code from} until a level change or {@code to}. */
  private static AutoQuality.Level run(AutoQuality a, long from, long to, int bitrate) {
    for (long t = from; t <= to; t += 100) {
      AutoQuality.Level l = a.update(t, bitrate);
      if (l != null) return l;
    }
    return null;
  }

  @Test
  public void startsAtMedium() {
    assertEquals("medium", new AutoQuality().level().name);
  }

  @Test
  public void dropsStraightToTheLevelTheBitrateFitsAfterSustainedCongestion() {
    AutoQuality a = new AutoQuality();
    assertNull(run(a, 0, AutoQuality.DOWN_AFTER_MS - 100, 100_000));
    assertEquals("veryLow", a.update(AutoQuality.DOWN_AFTER_MS, 100_000).name);
  }

  @Test
  public void aBriefDipDoesNotChangeTheLevel() {
    AutoQuality a = new AutoQuality();
    assertNull(run(a, 0, 3_000, 300_000));
    assertNull(run(a, 3_100, 3_200, 1_000_000));
    assertNull(run(a, 3_300, 6_000, 300_000));
    assertEquals("medium", a.level().name);
  }

  @Test
  public void stepsUpOneLevelAfterStayingAtTheCeiling() {
    AutoQuality a = new AutoQuality(1);
    assertNull(run(a, 0, 5_000, 900_000));
    assertNull(run(a, 5_100, 5_100 + AutoQuality.UP_DELAY_MS - 200, 1_000_000));
    assertEquals("medium", run(a, 5_100 + AutoQuality.UP_DELAY_MS - 100, 30_000, 1_000_000).name);
  }

  @Test
  public void neverGoesAboveHigh() {
    AutoQuality a = new AutoQuality(3);
    assertNull(run(a, 0, 300_000, 4_000_000));
  }

  /** Time at which {@code a} changes level while fed {@code bitrate} from {@code from}. */
  private static long changeAt(AutoQuality a, long from, int bitrate) {
    for (long t = from; t <= from + 600_000; t += 100) if (a.update(t, bitrate) != null) return t;
    throw new AssertionError("no level change");
  }

  @Test
  public void failedUpgradesBackOffExponentially() {
    AutoQuality a = new AutoQuality(0);
    long t = 0;
    long delay = AutoQuality.UP_DELAY_MS;
    for (int i = 0; i < 5; i++) {
      long up = changeAt(a, t, 250_000);
      assertEquals(delay, up - t);
      assertEquals("low", a.level().name);
      t = changeAt(a, up + 100, 100_000) + 100;
      assertEquals("veryLow", a.level().name);
      delay = Math.min(AutoQuality.MAX_UP_DELAY_MS, delay * 2);
    }
    assertEquals(AutoQuality.MAX_UP_DELAY_MS, delay);
  }

  @Test
  public void upgradeDelayResetsOnceAnUpgradeHeld() {
    AutoQuality a = new AutoQuality(0);
    long up = changeAt(a, 0, 250_000);
    long t = changeAt(a, up + 100, 100_000) + 100; // failed probe: delay doubles
    up = changeAt(a, t, 250_000);
    assertEquals(2 * AutoQuality.UP_DELAY_MS, up - t);
    // Holds for longer than the probe window, then drops: not a failed probe.
    assertNull(run(a, up + 100, up + AutoQuality.PROBE_WINDOW_MS + 100, 600_000));
    t = changeAt(a, up + AutoQuality.PROBE_WINDOW_MS + 200, 100_000) + 100;
    assertEquals(AutoQuality.UP_DELAY_MS, changeAt(a, t, 250_000) - t);
  }

  @Test
  public void videoSettingsCarryTheAutoFlag() throws Exception {
    VideoSettings s = VideoSettings.defaults().merge(new JSONObject("{\"auto\":true}"));
    assertTrue(s.auto);
    VideoSettings low = s.withLevel(AutoQuality.LEVELS[1]);
    assertEquals(720, low.maxSize);
    assertEquals(15, low.fps);
    assertEquals(1_000_000, low.bitrate);
    assertTrue(low.auto);
    assertEquals(false, s.merge(new JSONObject("{\"auto\":false}")).auto);
    assertEquals(true, s.merge(new JSONObject("{\"max_size\":720}")).auto);
  }

  @Test
  public void setCeilingKeepsTheCurrentBitrate() {
    RateController r = new RateController(250_000);
    r.setCeiling(1_000_000);
    assertEquals(250_000, r.bitrate());
    r.setCeiling(200_000);
    assertEquals(200_000, r.bitrate());
  }
}
