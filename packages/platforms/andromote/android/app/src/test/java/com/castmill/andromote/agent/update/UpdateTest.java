package com.castmill.andromote.agent.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.castmill.andromote.AgentLauncher;
import com.castmill.andromote.agent.Args;
import com.castmill.andromote.agent.net.PollResult;
import org.json.JSONObject;
import org.junit.Test;

public class UpdateTest {
  private static final String SHA = "ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";
  private static final String MANIFEST_URL = "https://update.castmill.net/android/andromote/1.3.0/manifest.json";

  private static String manifest(String url) throws Exception {
    return new JSONObject()
        .put("version", "1.3.0")
        .put("versionCode", 10300)
        .put("file", "andromote-1.3.0.apk")
        .put("url", url)
        .put("sha256", SHA.toUpperCase())
        .put("size", 1234)
        .toString();
  }

  @Test
  public void parsesManifestAndResolvesTheApkNextToIt() throws Exception {
    UpdateManifest m = UpdateManifest.parse(manifest("andromote-1.3.0.apk"), MANIFEST_URL, false);
    assertEquals("1.3.0", m.version);
    assertEquals(10300, m.versionCode);
    assertEquals(SHA, m.sha256);
    assertEquals(1234, m.size);
    assertEquals("https://update.castmill.net/android/andromote/1.3.0/andromote-1.3.0.apk", m.apkUrl);
  }

  @Test
  public void rejectsUnsafeOrIncompleteManifests() throws Exception {
    assertRejected(manifest("https://evil.example.com/a.apk"), MANIFEST_URL, "not served by the update host");
    assertRejected(manifest("a.apk"), "http://update.castmill.net/m.json", "must use https");
    assertRejected("{\"version\":\"1.3.0\",\"versionCode\":10300,\"url\":\"a.apk\",\"size\":1}", MANIFEST_URL, "sha256");
    assertRejected(
        new JSONObject(manifest("a.apk")).put("size", UpdateManifest.MAX_APK_BYTES + 1).toString(),
        MANIFEST_URL,
        "size");
    assertRejected("not json", MANIFEST_URL, "invalid manifest");
    // Debug builds may use a local http server.
    assertEquals(
        "http://10.0.2.2:8080/a.apk",
        UpdateManifest.parse(manifest("a.apk"), "http://10.0.2.2:8080/m.json", true).apkUrl);
  }

  private static void assertRejected(String json, String url, String reason) {
    try {
      UpdateManifest.parse(json, url, false);
      fail("accepted " + json);
    } catch (IllegalArgumentException e) {
      assertTrue(e.getMessage(), e.getMessage().contains(reason));
    }
  }

  @Test
  public void recordRoundTripsAndReportsItsStatus() throws Exception {
    UpdateRecord r = record(UpdateRecord.INSTALLING);
    UpdateRecord back = UpdateRecord.parse(r.toJson());
    assertEquals("u1", back.id);
    assertEquals(10300, back.versionCode);
    assertEquals(UpdateRecord.INSTALLING, back.state);
    assertTrue(back.installStarted());
    assertFalse(back.isFinal());
    back.finish(UpdateRecord.FAILED, "boom");
    JSONObject s = back.statusJson();
    assertEquals("u1", s.getString("id"));
    assertEquals("failed", s.getString("state"));
    assertEquals("boom", s.getString("error"));
    assertNull(UpdateRecord.parse("{}"));
    assertNull(UpdateRecord.parse("garbage"));
  }

  private static UpdateRecord record(String state) {
    UpdateRecord r = new UpdateRecord();
    r.id = "u1";
    r.version = "1.3.0";
    r.manifestUrl = MANIFEST_URL;
    r.versionCode = 10300;
    r.fromVersion = "1.2.0";
    r.fromVersionCode = 10200;
    r.state = state;
    return r;
  }

  @Test
  public void newVersionGoesOnProbationUnlessTheGuardRollsBack() {
    UpdateRecord r = record(UpdateRecord.INSTALLING);
    assertEquals(UpdateFlow.Action.PROBATION, UpdateFlow.resume(r, 10300, "installed", null, true).action);
    // Rebooted during probation: the guard is gone, the new agent still confirms itself.
    assertEquals(UpdateFlow.Action.PROBATION, UpdateFlow.resume(r, 10300, "installed", null, false).action);
    assertEquals(UpdateFlow.Action.WAIT, UpdateFlow.resume(r, 10300, "rolling_back", null, true).action);
    UpdateFlow.Decision d = UpdateFlow.resume(r, 10300, "rolled_back", null, false);
    assertEquals(UpdateFlow.Action.FINISH, d.action);
    assertEquals(UpdateRecord.FAILED, d.state);
  }

  @Test
  public void oldVersionReportsTheGuardsOutcome() {
    UpdateRecord r = record(UpdateRecord.INSTALLING);
    UpdateFlow.Decision d = UpdateFlow.resume(r, 10200, "rolled_back", null, false);
    assertEquals(UpdateRecord.ROLLED_BACK, d.state);
    assertNull(d.error);
    d = UpdateFlow.resume(r, 10200, "pinned", null, false);
    assertEquals(UpdateRecord.ROLLED_BACK, d.state);
    assertTrue(d.error.contains("backup"));
    d = UpdateFlow.resume(r, 10200, "install_failed", "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: x]", false);
    assertEquals(UpdateRecord.FAILED, d.state);
    assertEquals("install: signed with another key", d.error);
    assertEquals(UpdateFlow.Action.WAIT, UpdateFlow.resume(r, 10200, "installing", null, true).action);
    assertEquals("interrupted", UpdateFlow.resume(r, 10200, "installing", null, false).error);
    // Restarted before the install started.
    assertEquals("interrupted", UpdateFlow.resume(record(UpdateRecord.PREFLIGHT), 10200, null, null, false).error);
    assertEquals(UpdateFlow.Action.NONE, UpdateFlow.resume(record(UpdateRecord.SUCCEEDED), 10300, null, null, false).action);
    assertEquals(UpdateFlow.Action.NONE, UpdateFlow.resume(null, 10300, null, null, false).action);
  }

  @Test
  public void summarizesInstallErrors() {
    assertEquals("install: not enough storage", UpdateFlow.installError("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]"));
    assertEquals("install: Failure [INSTALL_FAILED_X]", UpdateFlow.installError("\tpkg: /x\nFailure [INSTALL_FAILED_X]"));
    assertEquals("install failed", UpdateFlow.installError(""));
  }

  @Test
  public void checksThePreflightResult() {
    String ok = "noise\nCM_PREFLIGHT {\"package\":\"com.castmill.andromote\",\"version_code\":10300,\"ok\":true}\n";
    assertNull(UpdateFlow.preflightError(0, ok, 10300));
    assertTrue(UpdateFlow.preflightError(0, ok, 10400).contains("does not match"));
    assertTrue(UpdateFlow.preflightError(1, ok, 10300).contains("exit 1"));
    assertTrue(UpdateFlow.preflightError(134, "Aborted", 10300).contains("no result"));
    String bad =
        "CM_PREFLIGHT {\"package\":\"com.castmill.andromote\",\"version_code\":10300,\"ok\":false,"
            + "\"error\":\"server ping returned 401\"}";
    assertEquals("preflight: server ping returned 401", UpdateFlow.preflightError(1, bad, 10300));
    String other = "CM_PREFLIGHT {\"package\":\"com.other\",\"version_code\":10300,\"ok\":true}";
    assertTrue(UpdateFlow.preflightError(0, other, 10300).contains("not an Andromote"));
  }

  @Test
  public void pollResponsesCarryTheRequestedUpdate() {
    PollResult p =
        PollResult.fromResponse(
            200,
            "{\"session\":null,\"poll_interval\":1,\"update\":{\"id\":\"u1\",\"version\":\"1.3.0\","
                + "\"manifest_url\":\"" + MANIFEST_URL + "\"}}");
    assertEquals(PollResult.Kind.IDLE, p.kind);
    assertEquals("u1", p.update.id);
    assertEquals("1.3.0", p.update.version);
    assertEquals(MANIFEST_URL, p.update.manifestUrl);
    assertNull(PollResult.fromResponse(200, "{\"session\":null}").update);
    assertNull(PollResult.fromResponse(200, "{\"update\":{\"id\":\"u1\"}}").update);
  }

  @Test
  public void preflightIsACommandLineMode() {
    Args a = Args.parse(new String[] {"--preflight", "--state-dir", "/data/x"});
    assertTrue(a.preflight);
    assertEquals("/data/x", a.stateDir);
    assertFalse(Args.parse(new String[] {"--state-dir", "/data/x"}).preflight);
  }

  @Test
  public void rollbackLaunchReadsTheApkPathAtLaunch() {
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.apkPath = "/data/app/x/base.apk";
    p.stateDir = "/data/s";
    p.hardwareId = "hw";
    p.appUid = 10050;
    p.rootMode = "su";
    String script = UpdateScripts.rollbackLaunchScript(p, "/data/s/update");
    assertTrue(script, script.contains("export CLASSPATH=\"$(cat '/data/s/update/rollback.path')\""));
    assertFalse(script.contains("base.apk"));
    assertTrue(script.contains("--app-uid 10050"));
  }
}
