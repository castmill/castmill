package com.castmill.andromote.agent;

import android.os.Build;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Disables the old standalone watchdog apps once the player keep-alive has worked for a while, and
 * re-enables the ones it disabled when the keep-alive stops working or Andromote is uninstalled.
 * Disabling (not uninstalling) keeps this reversible; a disabled watchdog cannot be started by the
 * players, which try to launch it on every start.
 */
final class WatchdogRetirer {
  static final long HEALTHY_MS = 10 * 60_000L;
  static final long CHECK_EVERY_MS = 30 * 60_000L;
  private static final long PM_TIMEOUT_MS = 30_000;

  private final File file;
  private final Set<String> disabledByUs = new LinkedHashSet<String>();
  private Set<String> enabled;
  private long healthySince = -1;
  private long unhealthySince = -1;
  private long lastCheckAt = Long.MIN_VALUE / 2;
  /** Disabling is tried once per healthy period, then with the periodic check. */
  private boolean triedThisPeriod;

  WatchdogRetirer(File stateDir) {
    this.file = new File(stateDir, Constants.WATCHDOGS_FILE);
    String text = FileModes.readText(file, 64 * 1024);
    if (text != null) {
      try {
        JSONArray a = new JSONObject(text).optJSONArray("disabled");
        for (int i = 0; a != null && i < a.length(); i++) disabledByUs.add(a.getString(i));
      } catch (Throwable t) {
        AgentLog.w("invalid " + Constants.WATCHDOGS_FILE);
      }
    }
  }

  /** Called on every keep-alive tick with whether the keep-alive works. */
  synchronized void tick(long now, boolean healthy) {
    if (healthy) {
      unhealthySince = -1;
      if (healthySince < 0) healthySince = now;
    } else {
      healthySince = -1;
      triedThisPeriod = false;
      if (unhealthySince < 0) unhealthySince = now;
    }
    boolean retire = healthy && now - healthySince >= HEALTHY_MS;
    if (now - lastCheckAt >= CHECK_EVERY_MS || (retire && !triedThisPeriod)) {
      lastCheckAt = now;
      if (retire) triedThisPeriod = true;
      refresh(retire);
    }
    if (!healthy && !disabledByUs.isEmpty() && now - unhealthySince >= HEALTHY_MS) {
      restoreAll("player keep-alive unavailable");
    }
  }

  private void refresh(boolean retire) {
    ProcessRunner.Result r =
        ProcessRunner.exec(new String[] {"pm", "list", "packages", "-e"}, PM_TIMEOUT_MS);
    if (!r.ok()) return;
    enabled = parsePackages(r.stdout);
    if (!retire) return;
    for (String pkg : Constants.WATCHDOG_PACKAGES) {
      if (!enabled.contains(pkg)) continue;
      ProcessRunner.Result d =
          ProcessRunner.exec(
              disableCommand(pkg, android.os.Process.myUid(), Build.VERSION.SDK_INT), PM_TIMEOUT_MS);
      if (d.stdout.contains("new state: disabled")) {
        AgentLog.i("disabled old watchdog " + pkg);
        enabled.remove(pkg);
        disabledByUs.add(pkg);
        save();
      } else {
        AgentLog.w("cannot disable watchdog " + pkg + ": " + d + " " + d.stdout.trim() + d.stderr.trim());
      }
    }
  }

  /** Re-enables every watchdog this agent disabled. */
  synchronized void restoreAll(String reason) {
    for (String pkg : new ArrayList<String>(disabledByUs)) {
      ProcessRunner.Result r = ProcessRunner.exec(new String[] {"pm", "enable", pkg}, PM_TIMEOUT_MS);
      // A package that was uninstalled meanwhile cannot be restored.
      boolean gone = r.stderr.contains("Unknown package") || r.stdout.contains("Unknown package");
      if (r.stdout.contains("new state: enabled") || gone) {
        AgentLog.i((gone ? "forgot uninstalled watchdog " : "re-enabled old watchdog ") + pkg + " (" + reason + ")");
        disabledByUs.remove(pkg);
        if (enabled != null && !gone) enabled.add(pkg);
      } else {
        AgentLog.w("cannot re-enable watchdog " + pkg + ": " + r);
      }
    }
    save();
  }

  /** pm arguments that disable a package; the shell user may only use disable-user. */
  static String[] disableCommand(String pkg, int uid, int sdkInt) {
    if (uid == 0) return new String[] {"pm", "disable", pkg};
    if (sdkInt >= 17) return new String[] {"pm", "disable-user", "--user", "0", pkg};
    return new String[] {"pm", "disable-user", pkg};
  }

  static Set<String> parsePackages(String out) {
    Set<String> s = new HashSet<String>();
    if (out == null) return s;
    for (String line : out.split("\n")) {
      line = line.trim();
      if (line.startsWith("package:")) s.add(line.substring("package:".length()).trim());
    }
    return s;
  }

  /** Per watchdog: active, disabled_by_andromote, or absent (not installed or disabled by others). */
  synchronized JSONObject statusJson() {
    JSONObject o = new JSONObject();
    try {
      for (String pkg : Constants.WATCHDOG_PACKAGES) {
        if (disabledByUs.contains(pkg)) o.put(pkg, "disabled_by_andromote");
        else if (enabled == null) o.put(pkg, "unknown");
        else o.put(pkg, enabled.contains(pkg) ? "active" : "absent");
      }
    } catch (Exception ignored) {
      // cannot happen
    }
    return o;
  }

  private void save() {
    JSONObject o = new JSONObject();
    try {
      o.put("disabled", new JSONArray(disabledByUs));
    } catch (Exception ignored) {
      // cannot happen
    }
    if (!FileModes.writePrivate(file, o.toString())) AgentLog.w("cannot persist " + Constants.WATCHDOGS_FILE);
  }
}
