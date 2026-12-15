package com.castmill.andromote.agent;

import com.castmill.andromote.root.ProcessRunner;
import java.io.File;

/**
 * Detects that the APK the agent was started from has been replaced (app update) or removed, so
 * the long-lived root agent can restart itself on the new code. The app service cannot always do
 * this: in adb root mode it has no root while a host adb connection is up.
 */
final class ApkWatcher {
  private final String path;
  private final long mtime;
  private final long size;

  ApkWatcher(String path, long mtime, long size) {
    this.path = path;
    this.mtime = mtime;
    this.size = size;
  }

  /** Snapshot of the agent's own CLASSPATH APK, or null when it is unknown. */
  static ApkWatcher current() {
    String cp = System.getenv("CLASSPATH");
    if (cp == null || cp.length() == 0) return null;
    File f = new File(cp);
    if (!f.isFile()) return null;
    return new ApkWatcher(cp, f.lastModified(), f.length());
  }

  String path() {
    return path;
  }

  boolean changed() {
    File f = new File(path);
    return !f.isFile() || f.lastModified() != mtime || f.length() != size;
  }

  /**
   * The installed base APK from {@code pm path} output. Split APKs list several lines; the base
   * APK is preferred. Returns null when the package is not listed.
   */
  static String parsePmPath(String output) {
    if (output == null) return null;
    String first = null;
    for (String line : output.split("\n")) {
      line = line.trim();
      if (!line.startsWith("package:")) continue;
      String p = line.substring("package:".length()).trim();
      if (p.length() == 0) continue;
      if (p.endsWith("/base.apk")) return p;
      if (first == null) first = p;
    }
    return first;
  }

  /**
   * Result of {@code pm path <pkg>}: {@code ran} is false when pm failed or timed out, {@code
   * missing} is true only when pm ran cleanly and did not list the package.
   */
  static final class Lookup {
    final boolean ran;
    final String path;
    final boolean missing;

    Lookup(boolean ran, String path, boolean missing) {
      this.ran = ran;
      this.path = path;
      this.missing = missing;
    }
  }

  static final long PM_TIMEOUT_MS = 15_000;

  static Lookup installedPath(String pkg) {
    ProcessRunner.Result r = ProcessRunner.exec(new String[] {"pm", "path", pkg}, PM_TIMEOUT_MS);
    return interpret(r);
  }

  /** Classifies a {@code pm path} result; only a clean, empty answer counts as missing. */
  static Lookup interpret(ProcessRunner.Result r) {
    if (r == null || r.timedOut || r.error != null) return new Lookup(false, null, false);
    String out = r.stdout == null ? "" : r.stdout;
    String err = r.stderr == null ? "" : r.stderr.trim();
    // pm prints an "Error:"/exception when the package manager service is not reachable.
    if (out.indexOf("Exception") >= 0 || out.indexOf("Error") >= 0) return new Lookup(false, null, false);
    String path = parsePmPath(out);
    if (path != null) return new Lookup(true, path, false);
    // Newer pm exits 1 with no output for an unknown package; anything on stderr is a failure.
    boolean clean = err.length() == 0 && (r.exitCode == 0 || r.exitCode == 1);
    return new Lookup(clean, null, clean);
  }
}
