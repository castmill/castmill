package com.castmill.andromote.agent;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Method;
import java.util.List;
import java.util.Set;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class PlayerKeepAliveTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  private static void write(File f, String text) throws Exception {
    f.getParentFile().mkdirs();
    FileOutputStream out = new FileOutputStream(f);
    try {
      out.write(text.getBytes("UTF-8"));
    } finally {
      out.close();
    }
  }

  @Test
  public void prefersCapacitorPlayer() {
    assertSame(PlayerTarget.CAPACITOR, PlayerTarget.select(true, true));
    assertSame(PlayerTarget.LEGACY, PlayerTarget.select(false, true));
    assertNull(PlayerTarget.select(false, false));
  }

  @Test
  public void launchCommandStartsLikeLauncherWithoutForceStop() {
    String[] cmd = PlayerTarget.CAPACITOR.launchCommand(22);
    assertEquals("--user", cmd[2]);
    assertEquals("com.castmill.android.app/.MainActivity", cmd[cmd.length - 1]);
    for (String a : cmd) assertTrue(!a.equals("-S"));
    assertEquals("start", PlayerTarget.LEGACY.launchCommand(16)[1]);
    assertEquals("-a", PlayerTarget.LEGACY.launchCommand(16)[2]);
  }

  @Test
  public void capacitorQuitMarker() throws Exception {
    String[] roots = {tmp.getRoot().getPath() + "/missing", tmp.getRoot().getPath()};
    assertEquals(KeepAlivePolicy.Quit.UNKNOWN, QuitSignals.capacitor(roots, "b1"));
    File files = new File(tmp.getRoot(), "Android/data/com.castmill.android.app/files");
    assertTrue(files.mkdirs());
    assertEquals(KeepAlivePolicy.Quit.NO, QuitSignals.capacitor(roots, "b1"));
    File marker = new File(files, "castmill-user-quit.json");
    write(marker, "{\"user_quit\":true}");
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.capacitor(roots, "b1"));
    write(marker, "{\"user_quit\":true,\"boot_id\":\"b0\"}");
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.capacitor(roots, "b1"));
    write(marker, "{\"user_quit\":true,\"boot_id\":\"b1\"}");
    assertEquals(KeepAlivePolicy.Quit.YES_THIS_BOOT, QuitSignals.capacitor(roots, "b1"));
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.capacitor(roots, null));
    write(marker, "not json");
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.capacitor(roots, "b1"));
  }

  @Test
  public void legacyQuitSignals() throws Exception {
    String[] roots = {tmp.getRoot().getPath()};
    File prefs = new File(tmp.getRoot(), "prefs.xml");
    assertEquals(KeepAlivePolicy.Quit.UNKNOWN, QuitSignals.legacy(prefs.getPath(), roots));

    write(prefs, "<map><string name=\"QUIT\">NO</string></map>");
    assertEquals(KeepAlivePolicy.Quit.NO, QuitSignals.legacy(prefs.getPath(), roots));
    write(prefs, "<map><string name=\"QUIT\">YES</string></map>");
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.legacy(prefs.getPath(), roots));

    // Without readable prefs (shell user) the stop flag decides.
    assertTrue(prefs.delete());
    File castmill = new File(tmp.getRoot(), "castmill");
    assertTrue(castmill.mkdirs());
    assertEquals(KeepAlivePolicy.Quit.NO, QuitSignals.legacy(prefs.getPath(), roots));
    write(new File(castmill, "_castmill_stop.flag"), "");
    assertEquals(KeepAlivePolicy.Quit.YES, QuitSignals.legacy(prefs.getPath(), roots));
  }

  @Test
  public void parsesResumedActivityFromDumpsys() {
    assertEquals(
        "com.optimalbits",
        ForegroundApp.parseDumpsys(
            "  mFocusedActivity: ActivityRecord{2b1f u0 com.optimalbits/.CastmillPlayer t12}\n"
                + "  mResumedActivity: ActivityRecord{2b1f u0 com.optimalbits/.CastmillPlayer t12}"));
    assertEquals(
        "com.castmill.android.app",
        ForegroundApp.parseDumpsys(
            "    ResumedActivity: ActivityRecord{9a1 u0 com.castmill.android.app/.MainActivity t5}"));
    assertEquals(
        "com.android.settings",
        ForegroundApp.parseDumpsys(
            "  topResumedActivity=ActivityRecord{77 u0 com.android.settings/.Settings t9}"));
    assertNull(ForegroundApp.parseDumpsys("nothing resumed"));
    assertNull(ForegroundApp.parseDumpsys(null));
  }

  @SuppressWarnings("unused")
  static class TasksApi19 {
    public List<?> getTasks(int max, int flags, Object receiver) {
      return null;
    }

    public List<?> getTasks(int max, int flags) {
      return null;
    }

    public List<?> getTasks(String nope) {
      return null;
    }
  }

  @Test
  public void picksShortestGetTasksOverload() {
    Method m = ForegroundApp.findGetTasks(TasksApi19.class);
    assertNotNull(m);
    assertEquals(2, m.getParameterTypes().length);
    assertNull(ForegroundApp.findGetTasks(Object.class));
  }

  @Test
  public void argv0StopsAtNul() {
    assertEquals("com.optimalbits", Procs.argv0("com.optimalbits\0\0"));
    assertEquals("com.optimalbits:hyper", Procs.argv0("com.optimalbits:hyper"));
  }

  @Test
  public void parsesEnabledPackagesAndBuildsDisableCommand() {
    Set<String> s =
        WatchdogRetirer.parsePackages("package:com.optimalbits\r\npackage:com.optimalbits.watchdog\nnoise\n");
    assertEquals(2, s.size());
    assertTrue(s.contains("com.optimalbits.watchdog"));
    assertArrayEquals(
        new String[] {"pm", "disable", "x"}, WatchdogRetirer.disableCommand("x", 0, 22));
    assertArrayEquals(
        new String[] {"pm", "disable-user", "--user", "0", "x"},
        WatchdogRetirer.disableCommand("x", 2000, 30));
    assertArrayEquals(
        new String[] {"pm", "disable-user", "x"}, WatchdogRetirer.disableCommand("x", 2000, 16));
  }
}
