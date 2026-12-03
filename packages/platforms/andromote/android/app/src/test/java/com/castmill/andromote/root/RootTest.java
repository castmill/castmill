package com.castmill.andromote.root;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.castmill.andromote.AgentLauncher;
import org.junit.Test;

public class RootTest {
  @Test
  public void parsesUid() {
    assertEquals(0, RootShell.parseUid("uid=0(root) gid=0(root) context=u:r:su:s0"));
    assertEquals(2000, RootShell.parseUid("uid=2000(shell) gid=2000(shell)"));
    assertEquals(-1, RootShell.parseUid("permission denied"));
    assertEquals(-1, RootShell.parseUid(null));
  }

  @Test
  public void detectsAdbReconnect() {
    assertTrue(RootShell.needsConnect("error: device not found"));
    assertTrue(RootShell.needsConnect("error: more than one device/emulator"));
    assertTrue(RootShell.needsConnect("error: device 'localhost:5555' not found"));
    assertFalse(RootShell.needsConnect("uid=2000(shell)"));
  }

  @Test
  public void quotesForSh() {
    assertEquals("'a b'", RootShell.quote("a b"));
    assertEquals("'it'\\''s'", RootShell.quote("it's"));
  }

  @Test
  public void sentinelParsing() {
    assertEquals(Integer.valueOf(3), ProcessRunner.parseSentinel("out\n__CM_DONE__3\n"));
    assertNull(ProcessRunner.parseSentinel("echo __CM_DONE__$?\n")); // adb pty echo
    assertNull(ProcessRunner.parseSentinel("__CM_DONE__12")); // no newline yet
    assertEquals("out\n", ProcessRunner.stripSentinel("out\n__CM_DONE__0\n"));
  }

  @Test
  public void shellWithSentinelReportsExitCode() {
    ProcessRunner.Result r = ProcessRunner.shell(new String[] {"sh"}, "echo hello\nfalse", 10_000);
    assertEquals(1, r.exitCode);
    assertEquals("hello\n", r.stdout);
    assertFalse(r.timedOut);
  }

  @Test
  public void execTimesOutAndDestroys() {
    long t0 = System.currentTimeMillis();
    ProcessRunner.Result r = ProcessRunner.exec(new String[] {"sleep", "30"}, 500);
    assertTrue(r.timedOut);
    assertFalse(r.ok());
    assertTrue(System.currentTimeMillis() - t0 < 5000);
  }

  @Test
  public void summarizeCollapsesAndTruncatesOutput() {
    ProcessRunner.Result offline =
        new ProcessRunner.Result(-1, "", "error: device offline\n", false, "adb device offline");
    assertEquals(
        "(exit=-1 error=adb device offline: error: device offline)", RootShell.summarize(offline));
    StringBuilder longOut = new StringBuilder();
    for (int i = 0; i < 50; i++) longOut.append("abcdef ");
    String s = RootShell.summarize(new ProcessRunner.Result(1, longOut.toString(), "", false, null));
    assertTrue(s.length() < 260);
    assertTrue(s.contains("…"));
  }

  @Test
  public void missingBinaryIsAnError() {
    ProcessRunner.Result r = ProcessRunner.exec(new String[] {"/nonexistent/binary"}, 1000);
    assertFalse(r.ok());
    assertTrue(r.error != null);
  }

  @Test
  public void launchScripts() {
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.apkPath = "/data/app/com.castmill.andromote-1/base.apk";
    p.stateDir = "/data/data/com.castmill.andromote/files/agent";
    p.hardwareId = "abc'd";
    p.appUid = 10169;
    p.rootMode = "su";
    p.baseUrl = "https://api.castmill.io";
    String launch = AgentLauncher.launchScript(p);
    assertTrue(launch.contains("echo $$ 2>/dev/null > \"$f\""));
    // Joins init's mount namespace (Android 11 app data isolation) before starting the agent.
    int ns = launch.indexOf("exec nsenter -t 1 -m /system/bin/sh \"$0\"");
    assertTrue(ns > 0);
    assertTrue(launch.contains("nsenter -t 1 -m true 2>/dev/null; then"));
    assertTrue(ns < launch.indexOf("exec app_process"));
    assertTrue(launch.contains("export CLASSPATH='/data/app/com.castmill.andromote-1/base.apk'"));
    assertTrue(launch.contains("exec app_process /system/bin com.castmill.andromote.agent.Main --hardware-id 'abc'\\''d'"
        + " --state-dir '/data/data/com.castmill.andromote/files/agent' --app-uid 10169 --root-mode 'su'"
        + " --base-url 'https://api.castmill.io' >> '/data/data/com.castmill.andromote/files/agent/agent.out' 2>&1"));
    String start = AgentLauncher.startScript(p, 1234);
    assertTrue(start.contains("<<'CM_ANDROMOTE_EOF'\n" + launch + "CM_ANDROMOTE_EOF\n"));
    assertTrue(start.contains("*andromote*) kill -9 1234"));
    assertTrue(start.trim().endsWith("&"));
    assertFalse(AgentLauncher.startScript(p, 0).contains("kill"));
  }
}
