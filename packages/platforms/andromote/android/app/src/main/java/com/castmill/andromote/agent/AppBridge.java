package com.castmill.andromote.agent;

import android.os.Build;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import java.util.ArrayList;
import java.util.List;

/** Talks to the Andromote app process through {@code am} (the agent has no Context). */
public final class AppBridge {
  private static final long AM_TIMEOUT_MS = 15_000;
  private static final long WATCH_EVERY_MS = 30_000;

  private AppBridge() {}

  /** am broadcast arguments for the session state (pure, unit tested). */
  public static List<String> sessionStateCommand(boolean active, int sdkInt) {
    List<String> cmd = new ArrayList<String>();
    cmd.add("am");
    cmd.add("broadcast");
    if (sdkInt >= 17) {
      cmd.add("--user");
      cmd.add("0");
    }
    cmd.add("-a");
    cmd.add(Constants.ACTION_SESSION_STATE);
    cmd.add("-n");
    cmd.add(Constants.SESSION_RECEIVER);
    cmd.add("--ez");
    cmd.add(Constants.EXTRA_ACTIVE);
    cmd.add(active ? "true" : "false");
    return cmd;
  }

  /** am command that (re)starts the app's service (pure, unit tested). */
  public static List<String> startServiceCommand(int sdkInt) {
    List<String> cmd = new ArrayList<String>();
    cmd.add("am");
    cmd.add(sdkInt >= 26 ? "start-foreground-service" : "startservice");
    if (sdkInt >= 17) {
      cmd.add("--user");
      cmd.add("0");
    }
    cmd.add("-n");
    cmd.add(Constants.SERVICE_COMPONENT);
    return cmd;
  }

  public static void broadcastSessionState(final boolean active) {
    Thread t =
        new Thread("andromote-am") {
          @Override
          public void run() {
            List<String> c = sessionStateCommand(active, Build.VERSION.SDK_INT);
            ProcessRunner.Result r = ProcessRunner.exec(c.toArray(new String[0]), AM_TIMEOUT_MS);
            if (!r.ok()) AgentLog.w("session state broadcast failed: exit " + r.exitCode);
          }
        };
    t.setDaemon(true);
    t.start();
  }

  /** True if any process command line starts with the app package (main or :sub processes). */
  public static boolean appProcessRunning() {
    File[] procs = new File("/proc").listFiles();
    if (procs == null) return true; // cannot tell: don't restart
    for (File p : procs) {
      String name = p.getName();
      if (name.length() == 0 || !Character.isDigit(name.charAt(0))) continue;
      String cmdline = FileModes.readText(new File(p, "cmdline"), 4096);
      if (cmdline != null && isAppCmdline(cmdline)) return true;
    }
    return false;
  }

  static boolean isAppCmdline(String cmdline) {
    int nul = cmdline.indexOf('\0');
    String argv0 = nul >= 0 ? cmdline.substring(0, nul) : cmdline;
    return argv0.equals(Constants.PACKAGE) || argv0.startsWith(Constants.PACKAGE + ":");
  }

  /** Restarts the app's service whenever its process disappears (only with a known app uid). */
  public static void startWatchdog() {
    Thread t =
        new Thread("andromote-app-watchdog") {
          @Override
          public void run() {
            while (true) {
              StatusServer.sleepQuietly(WATCH_EVERY_MS);
              try {
                if (!appProcessRunning()) {
                  AgentLog.i("app process gone, restarting service");
                  List<String> c = startServiceCommand(Build.VERSION.SDK_INT);
                  ProcessRunner.exec(c.toArray(new String[0]), AM_TIMEOUT_MS);
                }
              } catch (Throwable e) {
                AgentLog.w("app watchdog failed", e);
              }
            }
          }
        };
    t.setDaemon(true);
    t.start();
  }

  /** One-time battery/overlay exemptions (API 23+); idempotent, so run on every agent start. */
  public static void applyExemptions() {
    if (Build.VERSION.SDK_INT < 23) return;
    ProcessRunner.exec(new String[] {"dumpsys", "deviceidle", "whitelist", "+" + Constants.PACKAGE}, AM_TIMEOUT_MS);
    ProcessRunner.exec(
        new String[] {"appops", "set", Constants.PACKAGE, "SYSTEM_ALERT_WINDOW", "allow"}, AM_TIMEOUT_MS);
  }
}
