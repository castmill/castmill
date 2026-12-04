package com.castmill.andromote.agent;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;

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

  /** Result of {@code pm path <pkg>}: {@code ran} is false when pm could not be executed. */
  static final class Lookup {
    final boolean ran;
    final String path;

    Lookup(boolean ran, String path) {
      this.ran = ran;
      this.path = path;
    }
  }

  static Lookup installedPath(String pkg) {
    Process proc = null;
    try {
      proc = Runtime.getRuntime().exec(new String[] {"pm", "path", pkg});
      proc.getOutputStream().close();
      StringBuilder out = new StringBuilder();
      BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream(), "UTF-8"));
      try {
        String line;
        while ((line = r.readLine()) != null) out.append(line).append('\n');
      } finally {
        r.close();
      }
      proc.waitFor();
      String text = out.toString();
      // pm prints an "Error:"/exception when the package manager service is not reachable.
      boolean ran = text.indexOf("Exception") < 0 && text.indexOf("Error") < 0;
      return new Lookup(ran, parsePmPath(text));
    } catch (Throwable t) {
      return new Lookup(false, null);
    } finally {
      if (proc != null) proc.destroy();
    }
  }
}
