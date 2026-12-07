package com.castmill.andromote.agent;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class KeepAlivePolicyTest {
  private static final long T0 = KeepAlivePolicy.BOOT_GRACE_MS;

  private final KeepAlivePolicy policy = new KeepAlivePolicy();

  private KeepAlivePolicy.Decision tick(
      long now, PlayerTarget target, boolean running, Boolean foreground, KeepAlivePolicy.Quit quit) {
    KeepAlivePolicy.Observation o = new KeepAlivePolicy.Observation();
    o.now = now;
    o.target = target;
    o.running = running;
    o.foreground = foreground;
    o.quit = quit;
    return policy.decide(o);
  }

  private KeepAlivePolicy.Decision dead(long now) {
    return tick(now, PlayerTarget.LEGACY, false, null, KeepAlivePolicy.Quit.NO);
  }

  private KeepAlivePolicy.Decision front(long now) {
    return tick(now, PlayerTarget.LEGACY, true, true, KeepAlivePolicy.Quit.NO);
  }

  private static void assertDecision(
      KeepAlivePolicy.Action action, String state, KeepAlivePolicy.Decision d) {
    assertEquals(action, d.action);
    assertEquals(state, d.state);
  }

  @Test
  public void waitsForBootGraceThenLaunches() {
    assertDecision(KeepAlivePolicy.Action.NONE, "boot_grace", dead(T0 - 1));
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(T0));
  }

  @Test
  public void noTargetDoesNothing() {
    assertDecision(
        KeepAlivePolicy.Action.NONE,
        "no_player",
        tick(T0, null, false, null, KeepAlivePolicy.Quit.NO));
  }

  @Test
  public void backsOffRepeatedLaunchesAndResetsAfterStableRun() {
    long t = T0;
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(t));
    assertDecision(KeepAlivePolicy.Action.NONE, "backoff", dead(t + 59_000));
    t += 60_000;
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(t));
    assertDecision(KeepAlivePolicy.Action.NONE, "backoff", dead(t + 119_000));
    t += 120_000;
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(t));
    assertDecision(KeepAlivePolicy.Action.NONE, "backoff", dead(t + 299_000));
    t += 300_000;
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(t));
    assertDecision(KeepAlivePolicy.Action.NONE, "backoff", dead(t + 299_000));

    t += 300_000;
    front(t);
    front(t + KeepAlivePolicy.STABLE_MS);
    assertEquals(0, policy.launches);
    assertDecision(
        KeepAlivePolicy.Action.LAUNCH, "launching", dead(t + KeepAlivePolicy.STABLE_MS + 1));
  }

  @Test
  public void bringsBackgroundPlayerToFrontAfterGrace() {
    front(T0);
    KeepAlivePolicy.Decision d = tick(T0 + 1, PlayerTarget.LEGACY, true, false, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.NONE, "background", d);
    d = tick(T0 + 60_000, PlayerTarget.LEGACY, true, false, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.NONE, "background", d);
    d = tick(T0 + 60_001, PlayerTarget.LEGACY, true, false, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.FRONT, "bringing_to_front", d);
    // Not repeated while the previous attempt may still be taking effect.
    d = tick(T0 + 90_000, PlayerTarget.LEGACY, true, false, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.NONE, "background", d);
  }

  @Test
  public void unknownForegroundDoesNothing() {
    KeepAlivePolicy.Decision d = tick(T0, PlayerTarget.LEGACY, true, null, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.NONE, "foreground_unknown", d);
  }

  @Test
  public void userQuitIsHonouredOnlyOnceArmed() {
    // After a reboot the old quit signal must not keep the player down.
    KeepAlivePolicy.Decision d = tick(T0, PlayerTarget.LEGACY, false, null, KeepAlivePolicy.Quit.YES);
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", d);
    front(T0 + 10_000);
    d = tick(T0 + 20_000, PlayerTarget.LEGACY, false, null, KeepAlivePolicy.Quit.YES);
    assertDecision(KeepAlivePolicy.Action.NONE, "user_quit", d);
    d = tick(T0 + 900_000, PlayerTarget.LEGACY, true, false, KeepAlivePolicy.Quit.YES);
    assertDecision(KeepAlivePolicy.Action.NONE, "user_quit", d);
    // The user started it again.
    assertDecision(KeepAlivePolicy.Action.NONE, "active", front(T0 + 930_000));
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", dead(T0 + 960_000));
  }

  @Test
  public void quitFromThisBootIsHonouredBeforeThePlayerWasSeen() {
    KeepAlivePolicy.Decision d =
        tick(T0, PlayerTarget.CAPACITOR, false, null, KeepAlivePolicy.Quit.YES_THIS_BOOT);
    assertDecision(KeepAlivePolicy.Action.NONE, "user_quit", d);
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching",
        tick(T0 + 30_000, PlayerTarget.CAPACITOR, false, null, KeepAlivePolicy.Quit.NO));
  }

  @Test
  public void unreadableQuitSignalStopsManagementOnceArmed() {
    KeepAlivePolicy.Decision d =
        tick(T0, PlayerTarget.CAPACITOR, false, null, KeepAlivePolicy.Quit.UNKNOWN);
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", d);
    tick(T0 + 1, PlayerTarget.CAPACITOR, true, true, KeepAlivePolicy.Quit.UNKNOWN);
    d = tick(T0 + 300_000, PlayerTarget.CAPACITOR, false, null, KeepAlivePolicy.Quit.UNKNOWN);
    assertDecision(KeepAlivePolicy.Action.NONE, "quit_state_unknown", d);
  }

  @Test
  public void pausesDuringAndAfterRemoteSession() {
    KeepAlivePolicy.Observation o = new KeepAlivePolicy.Observation();
    o.now = T0;
    o.target = PlayerTarget.LEGACY;
    o.sessionActive = true;
    assertDecision(KeepAlivePolicy.Action.NONE, "session", policy.decide(o));
    assertDecision(
        KeepAlivePolicy.Action.NONE, "session", dead(T0 + KeepAlivePolicy.SESSION_GRACE_MS - 1));
    assertDecision(
        KeepAlivePolicy.Action.LAUNCH, "launching", dead(T0 + KeepAlivePolicy.SESSION_GRACE_MS));
  }

  @Test
  public void targetChangeResetsBackoff() {
    dead(T0);
    assertDecision(KeepAlivePolicy.Action.NONE, "backoff", dead(T0 + 1000));
    KeepAlivePolicy.Decision d =
        tick(T0 + 2000, PlayerTarget.CAPACITOR, false, null, KeepAlivePolicy.Quit.NO);
    assertDecision(KeepAlivePolicy.Action.LAUNCH, "launching", d);
  }
}
