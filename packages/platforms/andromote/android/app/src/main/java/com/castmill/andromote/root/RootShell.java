package com.castmill.andromote.root;

import java.io.File;

/**
 * Privileged command execution for the app process, following the Castmill player's strategy
 * (SuRoot, then AdbRoot over loopback) but hardened: every command has a timeout, output is
 * drained in threads and processes are always destroyed.
 */
public final class RootShell {

  public enum Mode {
    SU("su"),
    ADB("adb"),
    NONE("none");

    public final String wire;

    Mode(String wire) {
      this.wire = wire;
    }
  }

  static final String[] SEARCH_PATHS = {
    "/sbin/", "/system/bin/", "/system/xbin/", "/su/bin/", "/system/sbin/", "/vendor/bin/",
    "/data/local/xbin/", "/data/local/bin/", "/system/sd/xbin/", "/system/bin/failsafe/",
    "/data/local/", "/debug_ramdisk/", "/magisk/.core/bin/"
  };

  private final Mode mode;
  private final String binary;
  private final int uid;
  private volatile String[] adbArgv;
  private String detail = "";

  private RootShell(Mode mode, String binary, int uid) {
    this.mode = mode;
    this.binary = binary;
    this.uid = uid;
    this.adbArgv = binary != null ? new String[] {binary, "shell"} : null;
  }

  public Mode mode() {
    return mode;
  }

  /** Why detection chose this mode (binaries tried and a summary of their output). */
  public String detail() {
    return detail;
  }

  /** uid of the privileged shell (0 for su, 0 or 2000 for adb). */
  public int uid() {
    return uid;
  }

  public static String findBinary(String name) {
    for (String dir : SEARCH_PATHS) {
      File f = new File(dir + name);
      if (f.exists()) return f.getAbsolutePath();
    }
    String path = System.getenv("PATH");
    if (path != null) {
      for (String dir : path.split(":")) {
        if (dir.length() == 0) continue;
        File f = new File(dir, name);
        if (f.exists()) return f.getAbsolutePath();
      }
    }
    return null;
  }

  /** Detects the available privileged shell. Never throws. */
  public static RootShell detect() {
    StringBuilder detail = new StringBuilder();
    String su = findBinary("su");
    if (su != null) {
      ProcessRunner.Result r = ProcessRunner.shell(new String[] {su}, "id", 15_000);
      if (r.stdout.contains("uid=0")) return withDetail(new RootShell(Mode.SU, su, 0), "su=" + su);
      detail.append("su=").append(su).append(' ').append(summarize(r)).append("; ");
    } else {
      detail.append("su=missing; ");
    }
    String adb = findBinary("adb");
    if (adb != null) {
      RootShell candidate = new RootShell(Mode.ADB, adb, -1);
      ProcessRunner.Result r = candidate.run("id", 15_000);
      int uid = parseUid(r.stdout);
      if (uid >= 0) return withDetail(new RootShell(Mode.ADB, adb, uid), detail + "adb=" + adb);
      detail.append("adb=").append(adb).append(' ').append(summarize(r));
    } else {
      detail.append("adb=missing");
    }
    return withDetail(new RootShell(Mode.NONE, null, -1), detail.toString());
  }

  private static RootShell withDetail(RootShell shell, String detail) {
    shell.detail = detail;
    return shell;
  }

  /** One-line summary of a failed probe; command output here never contains secrets. */
  static String summarize(ProcessRunner.Result r) {
    String text = (r + ": " + r.stdout + " " + r.stderr).replaceAll("\\s+", " ").trim();
    if (text.endsWith(":")) text = text.substring(0, text.length() - 1);
    if (text.length() > 240) text = text.substring(0, 240) + "…";
    return "(" + text + ")";
  }

  static int parseUid(String idOutput) {
    if (idOutput == null) return -1;
    int idx = idOutput.indexOf("uid=");
    if (idx < 0) return -1;
    int start = idx + 4;
    int end = start;
    while (end < idOutput.length() && Character.isDigit(idOutput.charAt(end))) end++;
    if (end == start) return -1;
    try {
      return Integer.parseInt(idOutput.substring(start, end));
    } catch (NumberFormatException e) {
      return -1;
    }
  }

  /** Runs a shell script with the privileged shell. */
  public ProcessRunner.Result run(String script, long timeoutMs) {
    if (mode == Mode.SU) return ProcessRunner.shell(new String[] {binary}, script, timeoutMs);
    if (mode != Mode.ADB && adbArgv == null) {
      return new ProcessRunner.Result(-1, "", "", false, "no root");
    }
    ProcessRunner.Result r = ProcessRunner.shell(adbArgv, script, timeoutMs);
    String combined = r.stdout + "\n" + r.stderr;
    if (needsConnect(combined)) {
      // An earlier adb connection was present; reconnect over loopback and retry.
      ProcessRunner.exec(new String[] {binary, "connect", "localhost"}, 10_000);
      String[] retry = {binary, "-s", "localhost:5555", "shell"};
      r = ProcessRunner.shell(retry, script, timeoutMs);
      if (!needsConnect(r.stdout + "\n" + r.stderr)) adbArgv = retry;
    }
    if ((r.stdout + r.stderr).contains("device offline")) {
      // The adb server keeps an offline transport forever (for example one created while another
      // client held adbd's only TCP slot), so restart it once and retry over loopback.
      ProcessRunner.exec(new String[] {binary, "kill-server"}, 10_000);
      ProcessRunner.exec(new String[] {binary, "connect", "localhost:5555"}, 15_000);
      String[] retry = {binary, "-s", "localhost:5555", "shell"};
      r = ProcessRunner.shell(retry, script, timeoutMs);
      if (!(r.stdout + r.stderr).contains("device offline")) {
        adbArgv = retry;
        return r;
      }
      // Still offline: another adb client (e.g. a host over network adb) is connected.
      return new ProcessRunner.Result(-1, r.stdout, r.stderr, false, "adb device offline");
    }
    return r;
  }

  /**
   * Stops the app's adb server so that adbd's only TCP slot is free for other clients (support
   * staff over network adb, the player). {@code adb disconnect} is not enough: the server also
   * auto-detects localhost:5555 as an emulator transport and keeps reconnecting it. The next {@link
   * #run} starts a new server.
   */
  public void release() {
    if (mode != Mode.ADB || binary == null) return;
    ProcessRunner.exec(new String[] {binary, "kill-server"}, 10_000);
    adbArgv = new String[] {binary, "shell"};
  }

  /** Like {@link #release()} for a server left by an earlier app process. Never throws. */
  public static void stopAdbServer() {
    String adb = findBinary("adb");
    if (adb != null) ProcessRunner.exec(new String[] {adb, "kill-server"}, 10_000);
  }

  static boolean needsConnect(String output) {
    return output.contains("device not found")
        || output.contains("no devices")
        || output.contains("more than one device")
        || output.contains("device '") && output.contains("not found");
  }

  /** Single-quotes a value for /system/bin/sh. */
  public static String quote(String value) {
    return "'" + value.replace("'", "'\\''") + "'";
  }
}
