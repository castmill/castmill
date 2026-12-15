package com.castmill.andromote.agent;

import java.io.File;

/** Scans {@code /proc} for processes by command line (argv0). */
final class Procs {
  interface Argv0Filter {
    boolean matches(String argv0);
  }

  private Procs() {}

  /** True if a process's argv0 matches; also true when /proc cannot be listed (cannot tell). */
  static boolean any(Argv0Filter filter) {
    File[] procs = new File("/proc").listFiles();
    if (procs == null) return true;
    for (File p : procs) {
      String name = p.getName();
      if (name.length() == 0 || !Character.isDigit(name.charAt(0))) continue;
      String cmdline = FileModes.readText(new File(p, "cmdline"), 4096);
      if (cmdline != null && filter.matches(argv0(cmdline))) return true;
    }
    return false;
  }

  /** True if the main process of {@code pkg} runs (not its {@code :sub} processes). */
  static boolean mainProcessRunning(final String pkg) {
    return any(
        new Argv0Filter() {
          @Override
          public boolean matches(String argv0) {
            return argv0.equals(pkg);
          }
        });
  }

  static String argv0(String cmdline) {
    int nul = cmdline.indexOf('\0');
    return nul >= 0 ? cmdline.substring(0, nul) : cmdline;
  }
}
