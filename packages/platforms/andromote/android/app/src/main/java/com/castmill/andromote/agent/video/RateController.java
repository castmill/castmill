package com.castmill.andromote.agent.video;

/**
 * AIMD rate control for slow links. A session starts at no more than {@link #START_BITRATE} and
 * doubles every second until the first congestion (so the first key frame is not huge on a slow
 * link). Congestion halves the bitrate (at most once per second); afterwards it grows by 25 % every
 * 2 s once the link has been clear for 5 s, up to the requested target. JPEG quality and frame
 * rate follow the same level.
 */
public final class RateController {
  public static final int MIN_BITRATE = 100_000;
  static final int START_BITRATE = 1_000_000;
  static final long SLOW_START_INTERVAL_MS = 1_000;
  static final long DECREASE_INTERVAL_MS = 1_000;
  static final long CLEAR_BEFORE_INCREASE_MS = 5_000;
  static final long INCREASE_INTERVAL_MS = 2_000;
  static final int MIN_JPEG_QUALITY = 25;
  static final int MAX_JPEG_QUALITY = 60;

  private int target;
  private int current;
  private long lastCongestion;
  private long lastDecrease;
  private long lastIncrease;
  private boolean congestedOnce;
  private boolean ticked;

  public RateController(int target) {
    this.target = Math.max(MIN_BITRATE, target);
    this.current = Math.min(this.target, START_BITRATE);
  }

  /** New requested bitrate; applied immediately unless the link was recently congested. */
  public synchronized void setTarget(int bitrate, long now) {
    target = Math.max(MIN_BITRATE, bitrate);
    // In slow start a higher target is reached by doubling.
    current = recentlyCongested(now) || !congestedOnce ? Math.min(current, target) : target;
  }

  /**
   * New ceiling that keeps the current bitrate (clamped down), so it is approached gradually. Used
   * when automatic quality changes level.
   */
  public synchronized void setCeiling(int bitrate) {
    target = Math.max(MIN_BITRATE, bitrate);
    current = Math.min(current, target);
  }

  /** Records congestion; returns true if the bitrate was lowered. */
  public synchronized boolean congestion(long now) {
    boolean first = !congestedOnce;
    congestedOnce = true;
    lastCongestion = now;
    if (current <= MIN_BITRATE || (!first && now - lastDecrease < DECREASE_INTERVAL_MS)) {
      return false;
    }
    current = Math.max(MIN_BITRATE, current / 2);
    lastDecrease = now;
    lastIncrease = now;
    return true;
  }

  /** Call while the link is clear; returns true if the bitrate was raised. */
  public synchronized boolean tick(long now) {
    if (!congestedOnce) {
      if (!ticked) {
        // The first interval starts at the first tick, not at time 0.
        ticked = true;
        lastIncrease = now;
      }
      if (current >= target || now - lastIncrease < SLOW_START_INTERVAL_MS) return false;
      current = (int) Math.min(target, current * 2L);
      lastIncrease = now;
      return true;
    }
    if (current >= target || recentlyCongested(now) || now - lastIncrease < INCREASE_INTERVAL_MS) {
      return false;
    }
    current = (int) Math.min(target, current * 5L / 4 + 1);
    lastIncrease = now;
    return true;
  }

  public synchronized int bitrate() {
    return current;
  }

  /** Current bitrate as a fraction of the target, in (0, 1]. */
  public synchronized double level() {
    return (double) current / target;
  }

  public int jpegQuality() {
    return MIN_JPEG_QUALITY + (int) Math.round((MAX_JPEG_QUALITY - MIN_JPEG_QUALITY) * level());
  }

  /** Frame interval for JPEG capture, at least 1 fps. */
  public long jpegIntervalMs(int fps) {
    double scaled = Math.max(1.0, fps * level());
    return Math.round(1000.0 / scaled);
  }

  private boolean recentlyCongested(long now) {
    return congestedOnce && now - lastCongestion < CLEAR_BEFORE_INCREASE_MS;
  }
}
