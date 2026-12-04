package com.castmill.andromote.agent.video;

/**
 * Automatic quality: picks resolution, frame rate and bitrate ceiling from the bitrate the AIMD
 * {@link RateController} settles on, i.e. from what the link actually carries.
 *
 * <p>A level is lowered (straight to the level the bitrate fits) once the bitrate stayed below the
 * level's floor for {@link #DOWN_AFTER_MS}. A level is raised by one once the bitrate stayed at the
 * level's ceiling for the upgrade delay. An upgrade followed by a downgrade within {@link
 * #PROBE_WINDOW_MS} doubles the delay (up to {@link #MAX_UP_DELAY_MS}), so a link that cannot carry
 * the next level is not probed over and over. Each change restarts the encoder (new key frame).
 */
public final class AutoQuality {
  public static final class Level {
    public final String name;
    public final int maxSize;
    public final int fps;
    /** Bitrate ceiling while at this level. */
    public final int bitrate;
    /** Below this bitrate the level is too expensive for the link. */
    final int floor;

    Level(String name, int maxSize, int fps, int bitrate, int floor) {
      this.name = name;
      this.maxSize = maxSize;
      this.fps = fps;
      this.bitrate = bitrate;
      this.floor = floor;
    }
  }

  /** Same parameters as the dashboard's manual presets. Floors leave room for hysteresis. */
  static final Level[] LEVELS = {
    new Level("veryLow", 480, 8, 250_000, 0),
    new Level("low", 720, 15, 1_000_000, 200_000),
    new Level("medium", 1280, 24, 2_000_000, 500_000),
    new Level("high", 1920, 30, 4_000_000, 1_200_000),
  };

  static final int START_LEVEL = 2;
  static final long DOWN_AFTER_MS = 4_000;
  static final long UP_DELAY_MS = 10_000;
  static final long MAX_UP_DELAY_MS = 120_000;
  static final long PROBE_WINDOW_MS = 30_000;

  private int index;
  private long belowSince = -1;
  private long atCeilingSince = -1;
  private long upDelay = UP_DELAY_MS;
  private long lastUpgrade = -1;

  public AutoQuality() {
    this(START_LEVEL);
  }

  AutoQuality(int startIndex) {
    index = startIndex;
  }

  public synchronized Level level() {
    return LEVELS[index];
  }

  /**
   * Feeds the current bitrate; returns the new level if it changed, else null. Call regularly
   * (every encoder loop iteration is fine).
   */
  public synchronized Level update(long now, int bitrate) {
    Level cur = LEVELS[index];
    if (lastUpgrade >= 0 && now - lastUpgrade >= PROBE_WINDOW_MS) {
      // The last upgrade held: future upgrades may be tried quickly again.
      upDelay = UP_DELAY_MS;
      lastUpgrade = -1;
    }
    if (bitrate < cur.floor) {
      atCeilingSince = -1;
      if (belowSince < 0) belowSince = now;
      if (now - belowSince < DOWN_AFTER_MS) return null;
      int next = index - 1;
      while (next > 0 && bitrate < LEVELS[next].floor) next--;
      if (lastUpgrade >= 0) upDelay = Math.min(MAX_UP_DELAY_MS, upDelay * 2);
      lastUpgrade = -1;
      return change(next);
    }
    belowSince = -1;
    if (index == LEVELS.length - 1 || bitrate < cur.bitrate) {
      atCeilingSince = -1;
      return null;
    }
    if (atCeilingSince < 0) atCeilingSince = now;
    if (now - atCeilingSince < upDelay) return null;
    lastUpgrade = now;
    return change(index + 1);
  }

  private Level change(int next) {
    index = next;
    belowSince = -1;
    atCeilingSince = -1;
    return LEVELS[index];
  }
}
