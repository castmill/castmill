package com.castmill.andromote.agent.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import com.castmill.andromote.common.Constants;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.TimeUnit;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** Runs the real guard script with /bin/sh against a fake {@code pm}. */
public class GuardScriptTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  private File dir;
  private File bin;
  private File proc;
  private File pmLog;

  @Before
  public void setUp() throws Exception {
    assumeTrue(new File("/bin/sh").canExecute());
    dir = tmp.newFolder("update");
    bin = tmp.newFolder("bin");
    proc = tmp.newFolder("proc");
    pmLog = new File(tmp.getRoot(), "pm.log");
    write(new File(dir, UpdateScripts.NEW_APK), "NEW");
    write(new File(dir, UpdateScripts.ROLLBACK_APK), "OLD");
    write(new File(dir, UpdateScripts.ROLLBACK_LAUNCH), "echo launched > \"$(dirname \"$0\")/launched\"\n");
  }

  /**
   * A fake pm. {@code installs} answers each install in turn ("ok", "gone" (fails and removes
   * the app), "hang" (never returns) or a failure text); the installed APK content is kept in
   * {@code pm.installed}.
   */
  private void fakePm(String... installs) throws Exception {
    StringBuilder answers = new StringBuilder();
    for (String a : installs) answers.append(a).append('\n');
    write(new File(tmp.getRoot(), "pm.answers"), answers.toString());
    String root = tmp.getRoot().getAbsolutePath();
    write(
        new File(bin, "pm"),
        "#!/bin/sh\n"
            + "R='" + root + "'\n"
            + "echo \"$*\" >> \"$R/pm.log\"\n"
            + "case \"$1\" in\n"
            + "  install)\n"
            + "    for a; do f=\"$a\"; done\n"
            + "    a=$(head -n 1 \"$R/pm.answers\"); tail -n +2 \"$R/pm.answers\" > \"$R/pm.a2\";"
            + " mv \"$R/pm.a2\" \"$R/pm.answers\"\n"
            + "    if [ \"$a\" = ok ]; then cat \"$f\" > \"$R/pm.installed\"; echo Success;"
            + " elif [ \"$a\" = hang ]; then exec sleep 30;"
            + " elif [ \"$a\" = gone ]; then rm -f \"$R/pm.installed\"; echo 'Failure [GONE]';"
            + " else echo \"$a\"; fi ;;\n"
            + "  path) [ -f \"$R/pm.installed\" ] && echo \"package:/data/app/x/base.apk\" ;;\n"
            + "  uninstall) rm -f \"$R/pm.installed\"; echo Success ;;\n"
            + "esac\n");
    new File(bin, "pm").setExecutable(true);
  }

  private String run(int probationSeconds) throws Exception {
    return run(probationSeconds, 20);
  }

  private String run(int probationSeconds, int installSeconds) throws Exception {
    File script = new File(dir, UpdateScripts.GUARD_SCRIPT);
    String stage = new File(tmp.getRoot(), "staged.apk").getAbsolutePath();
    write(
        script,
        UpdateScripts.guardScript(
            dir.getAbsolutePath(), probationSeconds, installSeconds, stage, proc.getAbsolutePath()));
    ProcessBuilder pb = new ProcessBuilder("/bin/sh", script.getAbsolutePath());
    pb.environment().put("PATH", bin.getAbsolutePath() + ":/usr/bin:/bin");
    pb.redirectErrorStream(true);
    Process p = pb.start();
    assertTrue("guard timed out", p.waitFor(30, TimeUnit.SECONDS));
    return read(new File(dir, UpdateScripts.GUARD_STATE));
  }

  @Test
  public void reportsAFailedInstallWithoutTouchingTheApp() throws Exception {
    fakePm("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]");
    assertEquals(UpdateScripts.G_INSTALL_FAILED, run(4));
    assertEquals("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]", read(new File(dir, UpdateScripts.GUARD_ERROR)));
    assertEquals(1, Files.readAllLines(pmLog.toPath()).size());
  }

  @Test
  public void stopsWhenTheNewAgentConfirms() throws Exception {
    fakePm("ok");
    write(new File(dir, UpdateScripts.OK_FILE), "");
    assertEquals(UpdateScripts.G_OK, run(4));
    assertEquals("NEW", read(new File(tmp.getRoot(), "pm.installed")));
    assertFalse(new File(dir, UpdateScripts.ROLLBACK_PATH).exists());
  }

  @Test
  public void rollsBackWithADowngradeAndRelaunchesTheOldAgent() throws Exception {
    fakePm("ok", "ok");
    Process agent = fakeAgent();
    assertEquals(UpdateScripts.G_ROLLED_BACK, run(2));
    assertEquals("OLD", read(new File(tmp.getRoot(), "pm.installed")));
    assertTrue(read(pmLog).contains("install -r -d "));
    assertEquals("/data/app/x/base.apk", read(new File(dir, UpdateScripts.ROLLBACK_PATH)));
    assertTrue("agent still running", agent.waitFor(5, TimeUnit.SECONDS));
    assertLaunched();
  }

  @Test
  public void pinsTheBackupWhenDowngradesAreRefused() throws Exception {
    fakePm("ok", "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]");
    assertEquals(UpdateScripts.G_PINNED, run(2));
    assertEquals("NEW", read(new File(tmp.getRoot(), "pm.installed")));
    assertFalse(read(pmLog).contains("uninstall"));
    assertEquals(
        new File(dir, UpdateScripts.ROLLBACK_APK).getAbsolutePath(),
        read(new File(dir, UpdateScripts.ROLLBACK_PATH)));
    assertLaunched();
  }

  @Test
  public void reinstallsTheNewVersionIfTheAppWentMissing() throws Exception {
    fakePm("ok", "gone", "ok");
    assertEquals(UpdateScripts.G_PINNED, run(2));
    assertEquals("NEW", read(new File(tmp.getRoot(), "pm.installed")));
    assertLaunched();
  }

  @Test
  public void reportsAHungInstallAsFailed() throws Exception {
    fakePm("hang");
    assertEquals(UpdateScripts.G_INSTALL_FAILED, run(2, 2));
    assertEquals("pm install timed out after 2s", read(new File(dir, UpdateScripts.GUARD_ERROR)));
  }

  @Test
  public void relaunchesFromTheBackupWhenTheRollbackInstallHangs() throws Exception {
    fakePm("ok", "hang");
    assertEquals(UpdateScripts.G_PINNED, run(2, 2));
    assertEquals(
        new File(dir, UpdateScripts.ROLLBACK_APK).getAbsolutePath(),
        read(new File(dir, UpdateScripts.ROLLBACK_PATH)));
    assertLaunched();
  }

  /** A process listed in the fake /proc with an agent command line. */
  private Process fakeAgent() throws Exception {
    Process p = new ProcessBuilder("/bin/sh", "-c", "echo $$; exec sleep 60").start();
    String pid =
        new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8)).readLine();
    File d = new File(proc, pid);
    assertTrue(d.mkdir());
    write(new File(d, "cmdline"), "app_process /system/bin " + Constants.AGENT_MAIN + " --state-dir x");
    return p;
  }

  private void assertLaunched() throws Exception {
    File launched = new File(dir, "launched");
    for (int i = 0; i < 50 && !launched.exists(); i++) Thread.sleep(100);
    assertTrue("rollback launch script did not run", launched.exists());
  }

  private static void write(File f, String s) throws Exception {
    Files.write(f.toPath(), s.getBytes(StandardCharsets.UTF_8));
  }

  private static String read(File f) throws Exception {
    return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).trim();
  }
}
