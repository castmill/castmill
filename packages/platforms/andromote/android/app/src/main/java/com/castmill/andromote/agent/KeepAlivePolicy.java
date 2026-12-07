package com.castmill.andromote.agent;

/**
 * Decides whether the player must be launched or brought to the front (pure, unit tested).
 *
 * <p>Times are {@code SystemClock.elapsedRealtime()} values, so they are the uptime of the current
 * boot and unaffected by wall clock changes. Quit signals (user quit, legacy Wi-Fi picker) only
 * count once the player has been seen running in this boot ("armed"): they survive reboots, and
 * the player must start again after one. A quit known to be from this boot (Capacitor marker with
 * the current kernel boot id) counts immediately.
 */
final class KeepAlivePolicy {
  static final long BOOT_GRACE_MS = 90_000;
  static final long FRONT_GRACE_MS = 60_000;
  static final long SESSION_GRACE_MS = 120_000;
  static final long STABLE_MS = 600_000;
  static final long[] LAUNCH_BACKOFF_MS = {60_000, 120_000, 300_000};

  enum Action {
    NONE,
    LAUNCH,
    FRONT
  }

  enum Quit {
    /** No quit signal: keep the player alive. */
    NO,
    /** The user quit the player (or, legacy, opened its Wi-Fi picker). */
    YES,
    /** The user quit the player in the current boot. */
    YES_THIS_BOOT,
    /** The quit signal cannot be read. */
    UNKNOWN
  }

  static final class Observation {
    long now;
    /** Null when no player is installed. */
    PlayerTarget target;
    boolean running;
    /** Null when the foreground app cannot be determined. */
    Boolean foreground;
    Quit quit = Quit.NO;
    boolean sessionActive;
  }

  static final class Decision {
    final Action action;
    /** Short state for status.json. */
    final String state;

    Decision(Action action, String state) {
      this.action = action;
      this.state = state;
    }
  }

  boolean armed;
  int launches;
  private long lastLaunchAt = Long.MIN_VALUE / 2;
  private long lastFrontAt = Long.MIN_VALUE / 2;
  private long lastSessionAt = Long.MIN_VALUE / 2;
  private long runningSince = -1;
  private long backgroundSince = -1;
  private String lastTarget;

  Decision decide(Observation o) {
    if (o.sessionActive) lastSessionAt = o.now;
    if (o.target == null) {
      lastTarget = null;
      runningSince = -1;
      backgroundSince = -1;
      return new Decision(Action.NONE, "no_player");
    }
    if (!o.target.pkg.equals(lastTarget)) {
      lastTarget = o.target.pkg;
      launches = 0;
      runningSince = -1;
      backgroundSince = -1;
    }
    if (o.running) {
      armed = true;
      if (runningSince < 0) runningSince = o.now;
      if (o.now - runningSince >= STABLE_MS) launches = 0;
    } else {
      runningSince = -1;
    }
    if (o.running && Boolean.FALSE.equals(o.foreground)) {
      if (backgroundSince < 0) backgroundSince = o.now;
    } else {
      backgroundSince = -1;
    }

    if (o.quit == Quit.YES_THIS_BOOT || (armed && o.quit == Quit.YES)) return new Decision(Action.NONE, "user_quit");
    if (armed && o.quit == Quit.UNKNOWN) return new Decision(Action.NONE, "quit_state_unknown");
    if (o.now < BOOT_GRACE_MS) return new Decision(Action.NONE, "boot_grace");
    if (o.now - lastSessionAt < SESSION_GRACE_MS) return new Decision(Action.NONE, "session");

    if (!o.running) {
      if (launches > 0) {
        long wait = LAUNCH_BACKOFF_MS[Math.min(launches, LAUNCH_BACKOFF_MS.length) - 1];
        if (o.now - lastLaunchAt < wait) return new Decision(Action.NONE, "backoff");
      }
      launches++;
      lastLaunchAt = o.now;
      return new Decision(Action.LAUNCH, "launching");
    }
    if (o.foreground == null) return new Decision(Action.NONE, "foreground_unknown");
    if (o.foreground) return new Decision(Action.NONE, "active");
    if (o.now - backgroundSince < FRONT_GRACE_MS || o.now - lastFrontAt < FRONT_GRACE_MS) {
      return new Decision(Action.NONE, "background");
    }
    lastFrontAt = o.now;
    return new Decision(Action.FRONT, "bringing_to_front");
  }
}
