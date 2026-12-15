package com.castmill.andromote.agent;

import android.os.Build;
import android.os.SystemClock;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import org.json.JSONObject;

/**
 * Keeps the Castmill player running and in front (Capacitor player preferred over the legacy
 * wrapper), unless the user quit it in this boot. Runs every 30 s in the agent, which survives
 * app kills and can start activities from the background as root or shell.
 */
final class PlayerKeeper {
  static final long TICK_MS = 30_000;
  private static final long TARGET_CHECK_MS = 5 * 60_000L;
  private static final long AM_TIMEOUT_MS = 20_000;
  private static final long PM_TIMEOUT_MS = 30_000;
  private static final String BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

  private static volatile PlayerKeeper instance;

  private final AgentState state;
  private final File file;
  private final KeepAlivePolicy policy = new KeepAlivePolicy();
  private final WatchdogRetirer watchdogs;
  private final String bootId;
  private PlayerTarget target;
  private long targetCheckedAt = Long.MIN_VALUE / 2;
  private boolean savedArmed;
  private String lastState;
  private String lastAction;
  private long lastActionAt;
  private int launches;

  private PlayerKeeper(AgentState state, File stateDir) {
    this.state = state;
    this.file = new File(stateDir, Constants.KEEPALIVE_FILE);
    this.watchdogs = new WatchdogRetirer(stateDir);
    String id = FileModes.readText(new File(BOOT_ID_FILE), 256);
    this.bootId = id == null ? null : id.trim();
  }

  static void start(AgentState state, File stateDir) {
    final PlayerKeeper k = new PlayerKeeper(state, stateDir);
    instance = k;
    Thread t =
        new Thread("andromote-player-keeper") {
          @Override
          public void run() {
            k.loadArmed();
            while (true) {
              try {
                k.tick();
              } catch (Throwable e) {
                AgentLog.w("player keep-alive failed", e);
              }
              StatusServer.sleepQuietly(TICK_MS);
            }
          }
        };
    t.setDaemon(true);
    t.start();
  }

  /** Andromote is being uninstalled: hand keep-alive back to the old watchdogs. */
  static void onUninstall() {
    PlayerKeeper k = instance;
    if (k != null) k.watchdogs.restoreAll("andromote uninstalled");
  }

  private void tick() {
    long now = SystemClock.elapsedRealtime();
    if (now - targetCheckedAt >= TARGET_CHECK_MS) refreshTarget(now);
    KeepAlivePolicy.Observation o = new KeepAlivePolicy.Observation();
    o.now = now;
    o.target = target;
    o.sessionActive = state.sessionId != null;
    if (target != null) {
      o.running = Procs.mainProcessRunning(target.pkg);
      if (o.running) {
        String top = ForegroundApp.topPackage();
        o.foreground = top == null ? null : Boolean.valueOf(top.equals(target.pkg));
      }
      o.quit = QuitSignals.read(target, bootId);
    }
    KeepAlivePolicy.Decision d = policy.decide(o);
    if (policy.armed != savedArmed) saveArmed();
    if (d.action != KeepAlivePolicy.Action.NONE) act(d.action);
    if (!d.state.equals(lastState)) {
      AgentLog.i("player keep-alive: " + d.state + (target != null ? " (" + target.pkg + ")" : ""));
      lastState = d.state;
    }
    boolean healthy =
        target != null && o.quit != KeepAlivePolicy.Quit.UNKNOWN && (!o.running || o.foreground != null);
    watchdogs.tick(now, healthy);
    publish(d, o);
  }

  private void refreshTarget(long now) {
    // Enabled packages only: a disabled player cannot be launched.
    ProcessRunner.Result r =
        ProcessRunner.exec(new String[] {"pm", "list", "packages", "-e"}, PM_TIMEOUT_MS);
    if (!r.ok() || r.stdout.contains("Exception")) return; // pm unavailable: keep the last target
    targetCheckedAt = now;
    java.util.Set<String> pkgs = WatchdogRetirer.parsePackages(r.stdout);
    PlayerTarget t =
        PlayerTarget.select(pkgs.contains(PlayerTarget.CAPACITOR.pkg), pkgs.contains(PlayerTarget.LEGACY.pkg));
    if (t != target) AgentLog.i("player keep-alive target: " + (t == null ? "none" : t.pkg));
    target = t;
  }

  private void act(KeepAlivePolicy.Action action) {
    boolean launch = action == KeepAlivePolicy.Action.LAUNCH;
    ProcessRunner.Result r = ProcessRunner.exec(target.launchCommand(Build.VERSION.SDK_INT), AM_TIMEOUT_MS);
    boolean ok = r.ok() && !r.stdout.contains("Error") && !r.stderr.contains("Error");
    lastAction = (launch ? "launch" : "front") + (ok ? "" : "_failed");
    lastActionAt = System.currentTimeMillis();
    if (launch) launches++;
    if (ok) {
      AgentLog.i((launch ? "player not running, launched " : "player in background, brought to front ") + target.pkg);
    } else {
      AgentLog.w("player " + lastAction + ": " + r + " " + r.stdout.trim() + " " + r.stderr.trim());
      targetCheckedAt = Long.MIN_VALUE / 2; // uninstalled or disabled? re-check next tick
    }
  }

  private void publish(KeepAlivePolicy.Decision d, KeepAlivePolicy.Observation o) {
    JSONObject j = new JSONObject();
    try {
      j.put("target", target != null ? target.pkg : JSONObject.NULL);
      j.put("state", d.state);
      j.put("running", o.running);
      j.put("foreground", o.foreground != null ? o.foreground : JSONObject.NULL);
      j.put("quit", o.quit.name().toLowerCase(java.util.Locale.ROOT));
      j.put("armed", policy.armed);
      j.put("launches", launches);
      j.put("last_action", lastAction != null ? lastAction : JSONObject.NULL);
      j.put("last_action_at", lastActionAt > 0 ? lastActionAt : JSONObject.NULL);
      j.put("watchdogs", watchdogs.statusJson());
    } catch (Exception ignored) {
      // cannot happen
    }
    state.playerKeepAlive = j;
  }

  /** "Armed" survives agent restarts within the same boot (kernel boot id). */
  private void loadArmed() {
    String text = FileModes.readText(file, 4096);
    if (text == null || bootId == null) return;
    try {
      JSONObject o = new JSONObject(text);
      if (bootId.equals(o.optString("boot_id")) && o.optBoolean("armed")) {
        policy.armed = true;
        savedArmed = true;
      }
    } catch (Throwable t) {
      AgentLog.w("invalid " + Constants.KEEPALIVE_FILE);
    }
  }

  private void saveArmed() {
    savedArmed = policy.armed;
    if (bootId == null) return;
    JSONObject o = new JSONObject();
    try {
      o.put("boot_id", bootId);
      o.put("armed", policy.armed);
    } catch (Exception ignored) {
      // cannot happen
    }
    if (!FileModes.writePrivate(file, o.toString())) AgentLog.w("cannot persist " + Constants.KEEPALIVE_FILE);
  }
}
