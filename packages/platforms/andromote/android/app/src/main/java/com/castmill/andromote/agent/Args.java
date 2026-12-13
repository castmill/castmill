package com.castmill.andromote.agent;

/** Command line of the agent (parsed by hand; app_process passes plain argv). */
public final class Args {
  public String hardwareId;
  public String stateDir;
  public int appUid = -1;
  public String rootMode;
  public String baseUrl;
  public String selftestDir;
  /** Test-run of a downloaded update (see {@link Preflight}); a permanent contract. */
  public boolean preflight;

  public static Args parse(String[] argv) {
    Args a = new Args();
    for (int i = 0; i < argv.length; i++) {
      String k = argv[i];
      String v = i + 1 < argv.length ? argv[i + 1] : null;
      if ("--hardware-id".equals(k)) {
        a.hardwareId = v;
        i++;
      } else if ("--state-dir".equals(k)) {
        a.stateDir = v;
        i++;
      } else if ("--app-uid".equals(k)) {
        try {
          a.appUid = v != null ? Integer.parseInt(v) : -1;
        } catch (NumberFormatException e) {
          a.appUid = -1;
        }
        i++;
      } else if ("--root-mode".equals(k)) {
        a.rootMode = v;
        i++;
      } else if ("--base-url".equals(k)) {
        a.baseUrl = v;
        i++;
      } else if ("--preflight".equals(k)) {
        a.preflight = true;
      } else if ("--selftest".equals(k)) {
        a.selftestDir = v;
        i++;
      }
    }
    if (a.hardwareId != null && a.hardwareId.trim().length() == 0) a.hardwareId = null;
    if (a.baseUrl != null && a.baseUrl.trim().length() == 0) a.baseUrl = null;
    return a;
  }
}
