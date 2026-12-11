package com.castmill.andromote.agent.update;

import com.castmill.andromote.AgentLauncher;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.AgentLog;
import com.castmill.andromote.agent.AgentState;
import com.castmill.andromote.agent.FileModes;
import com.castmill.andromote.agent.net.ApiClient;
import com.castmill.andromote.agent.net.PollResult;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import com.castmill.andromote.root.RootShell;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import org.json.JSONObject;

/**
 * Remote self-update of Andromote (see agents/systems/ANDROMOTE.md, "Self-update").
 *
 * <p>The running (old) agent downloads and verifies the APK, test-runs it ({@code --preflight}),
 * backs up its own APK and hands over to {@link UpdateScripts#guardScript the guard}, which
 * installs the update. The new agent then has to prove that it works (probation) before the guard
 * stops waiting; otherwise the guard reinstalls the old APK. Progress is reported in poll
 * metadata ({@code update_status}). Never runs while a remote session is open.
 */
public final class Updater {
  /** How long the new agent has to prove that it works before the guard rolls back. */
  static final int PROBATION_SECONDS = 300;
  /** Minimum uptime of the new agent before it confirms the update. */
  static final long PROBATION_MIN_UPTIME_MS = 20_000;
  static final long PREFLIGHT_TIMEOUT_MS = 180_000;
  static final long INSTALL_TIMEOUT_MS = 10 * 60_000L;
  /**
   * Download, verification and preflight together; below the server's 30 min timeout for an
   * update without progress, so the server never gives up on an update that may still install.
   */
  static final long PREPARE_TIMEOUT_MS = 20 * 60_000L;

  /** What the updater needs from the agent. */
  public interface Host {
    AgentLauncher.Params launchParams();

    /** The APK this agent runs from (its CLASSPATH), or null. */
    String currentApkPath();

    /** Restarts the agent from the installed APK; normally does not return. */
    void restartFromInstalled();

    /** Whether the app's service is running (or not needed). */
    boolean appRunning();
  }

  private final AgentState state;
  private final ApiClient api;
  private final File dir;
  private final Host host;
  private final long startedAt = System.currentTimeMillis();

  private UpdateRecord record;
  private boolean working;
  private boolean waiting;
  private boolean probation;
  private boolean okWritten;
  private boolean pollConfirmed;
  private JSONObject busyReport;

  public Updater(AgentState state, ApiClient api, File stateDir, Host host) {
    this.state = state;
    this.api = api;
    this.dir = new File(stateDir, UpdateScripts.DIR);
    this.host = host;
  }

  // ---------------------------------------------------------------- agent hooks

  /** Called once at start: resumes or concludes an update left by the previous agent. */
  public synchronized void onStart() {
    record = UpdateRecord.parse(FileModes.readText(file(UpdateScripts.RECORD_FILE), 64 * 1024));
    if (record != null) resume();
  }

  /** Called between polls. */
  public synchronized void tick() {
    if (record == null) return;
    if (waiting) resume();
    if (probation) probationTick();
  }

  /** The {@code update_status} to send with the next poll, or null. */
  public synchronized JSONObject status() {
    if (busyReport != null) return busyReport;
    if (record == null || (record.isFinal() && record.reported)) return null;
    return record.statusJson();
  }

  /** The long-poll wait: short while the new agent is on probation. */
  public synchronized int pollWait(int normal) {
    return probation ? 5 : normal;
  }

  /** A poll succeeded; {@code sent} is the status it carried (null if none). */
  public synchronized void onPollOk(JSONObject sent) {
    pollConfirmed = true;
    if (sent == null) return;
    if (sent == busyReport) {
      busyReport = null;
      return;
    }
    if (record != null && record.isFinal() && record.id.equals(sent.optString("id"))
        && record.state.equals(sent.optString("state"))) {
      record.reported = true;
      save();
    }
  }

  /** The server asks for an update (idle poll responses only). */
  public synchronized void offer(PollResult.UpdateOffer offer) {
    if (record != null && record.id.equals(offer.id)) {
      // The server has not seen the outcome yet.
      if (record.isFinal() && record.reported) {
        record.reported = false;
        save();
      }
      return;
    }
    if (busy()) {
      busyReport = new JSONObject();
      put(busyReport, "id", offer.id);
      put(busyReport, "state", UpdateRecord.FAILED);
      put(busyReport, "error", "another update is in progress");
      return;
    }
    record = new UpdateRecord();
    record.id = offer.id;
    record.version = offer.version;
    record.manifestUrl = offer.manifestUrl;
    record.fromVersion = BuildConfig.VERSION_NAME;
    record.fromVersionCode = BuildConfig.VERSION_CODE;
    if (state.sessionId != null) {
      record.finish(UpdateRecord.FAILED, "a remote session is open");
      save();
      return;
    }
    record.state = UpdateRecord.DOWNLOADING;
    save();
    working = true;
    AgentLog.i("update " + record.id + " to " + record.version + " requested");
    Thread t =
        new Thread("andromote-updater") {
          @Override
          public void run() {
            work();
          }
        };
    t.setDaemon(true);
    t.start();
  }

  private boolean busy() {
    return working || waiting || probation || (record != null && !record.isFinal());
  }

  // ---------------------------------------------------------------- old agent: prepare and install

  private void work() {
    UpdateRecord r;
    synchronized (this) {
      r = record;
    }
    long deadline = System.nanoTime() / 1_000_000L + PREPARE_TIMEOUT_MS;
    try {
      String text = api.fetchText(r.manifestUrl, UpdateManifest.MAX_MANIFEST_BYTES, remaining(deadline));
      UpdateManifest m;
      try {
        m = UpdateManifest.parse(text, r.manifestUrl, BuildConfig.DEBUG);
      } catch (IllegalArgumentException e) {
        throw new Failure(e.getMessage());
      }
      if (!m.version.equals(r.version)) throw new Failure("manifest is for version " + m.version);
      if (m.versionCode <= BuildConfig.VERSION_CODE) throw new Failure("already up to date");
      synchronized (this) {
        r.versionCode = m.versionCode;
        save();
      }
      prepareDir();
      File apk = file(UpdateScripts.NEW_APK);
      String sha = api.download(m.apkUrl, apk, UpdateManifest.MAX_APK_BYTES, remaining(deadline));
      FileModes.chmod(apk, 0600);

      setState(r, UpdateRecord.VERIFYING);
      if (apk.length() != m.size) throw new Failure("download size does not match the manifest");
      if (!sha.equals(m.sha256)) throw new Failure("download checksum does not match the manifest");
      // The preflight runs the downloaded code as root: only run code signed like this app.
      String current = host.currentApkPath();
      if (current == null) throw new Failure("installed apk not found");
      String signer = ApkSigners.mismatch(new File(current), apk);
      if (signer != null) throw new Failure(signer);

      setState(r, UpdateRecord.PREFLIGHT);
      String error = preflight(apk, m.versionCode, remaining(deadline));
      if (error != null) throw new Failure(error);

      backup();
      AgentLauncher.Params params = host.launchParams();
      writeScript(UpdateScripts.GUARD_SCRIPT, UpdateScripts.guardScript(dir.getAbsolutePath(), PROBATION_SECONDS));
      writeScript(UpdateScripts.ROLLBACK_LAUNCH, UpdateScripts.rollbackLaunchScript(params, dir.getAbsolutePath()));
      synchronized (this) {
        if (state.sessionId != null) throw new Failure("a remote session is open");
        remaining(deadline);
        r.state = UpdateRecord.INSTALLING;
        // A new agent that found an older state would treat the update as interrupted and
        // delete the backup the guard still needs: never start the guard without it.
        if (!save()) throw new Failure("cannot persist the update state");
      }
      AgentLog.i("update " + r.id + ": installing " + m.version);
      Runtime.getRuntime()
          .exec(new String[] {"/system/bin/sh", "-c", UpdateScripts.startGuardCommand(dir.getAbsolutePath())});
      awaitInstall(r);
    } catch (Failure f) {
      fail(r, f.getMessage());
    } catch (Throwable t) {
      AgentLog.e("update failed", t);
      fail(r, t.getClass().getSimpleName() + (t.getMessage() != null ? ": " + t.getMessage() : ""));
    } finally {
      synchronized (this) {
        working = false;
      }
    }
  }

  /** Waits for the guard to install the update, then restarts into it. */
  private void awaitInstall(UpdateRecord r) throws Failure {
    long deadline = System.currentTimeMillis() + INSTALL_TIMEOUT_MS;
    while (System.currentTimeMillis() < deadline) {
      String g = guardState();
      if (UpdateScripts.G_INSTALL_FAILED.equals(g)) {
        throw new Failure(UpdateFlow.installError(read(UpdateScripts.GUARD_ERROR)));
      }
      if (UpdateScripts.G_INSTALLED.equals(g) || UpdateScripts.G_OK.equals(g)) {
        AgentLog.i("update " + r.id + " installed, restarting");
        host.restartFromInstalled();
        // The restart did not happen: the app's service or the APK watcher will do it.
        synchronized (this) {
          waiting = true;
        }
        return;
      }
      sleep(2_000);
    }
    // The guard is slow or gone: decide like after a restart.
    synchronized (this) {
      waiting = true;
    }
  }

  /** Time left before {@code deadline} (monotonic ms); fails the update when it has passed. */
  private static long remaining(long deadline) throws Failure {
    long left = deadline - System.nanoTime() / 1_000_000L;
    if (left <= 0) throw new Failure("preparing the update took too long");
    return left;
  }

  private String preflight(File apk, int versionCode, long timeoutMs) {
    String cmd =
        "cd / && CLASSPATH=" + RootShell.quote(apk.getAbsolutePath())
            + " exec app_process /system/bin " + Constants.AGENT_MAIN
            + " --preflight --state-dir " + RootShell.quote(dir.getParentFile().getAbsolutePath());
    ProcessRunner.Result res = ProcessRunner.exec(
            new String[] {"/system/bin/sh", "-c", cmd}, Math.min(PREFLIGHT_TIMEOUT_MS, timeoutMs));
    if (res.timedOut) return "preflight: timed out";
    String error = UpdateFlow.preflightError(res.exitCode, res.stdout, versionCode);
    if (error != null) AgentLog.w("update preflight failed: " + res);
    return error;
  }

  /** Copies the APK this agent runs from, for the guard's rollback. */
  private void backup() throws Exception {
    String current = host.currentApkPath();
    if (current == null || !new File(current).isFile()) throw new Failure("installed apk not found");
    File dest = file(UpdateScripts.ROLLBACK_APK);
    File src = new File(current);
    // Already running from the backup copy (an earlier rollback could not reinstall).
    if (src.getCanonicalPath().equals(dest.getCanonicalPath())) return;
    copy(src, dest);
    if (dest.length() != src.length()) throw new Failure("cannot back up the installed apk");
  }

  private void prepareDir() throws Failure {
    if (!dir.isDirectory() && !dir.mkdirs()) throw new Failure("cannot create the update directory");
    FileModes.chmod(dir, 0700);
    String[] stale = {
      UpdateScripts.NEW_APK, UpdateScripts.OK_FILE, UpdateScripts.GUARD_STATE, UpdateScripts.GUARD_ERROR,
      UpdateScripts.GUARD_PID, UpdateScripts.GUARD_LOG, UpdateScripts.ROLLBACK_PATH, UpdateScripts.PM_OUT
    };
    for (String name : stale) file(name).delete();
  }

  private void writeScript(String name, String text) throws Failure {
    File f = file(name);
    if (!FileModes.writePrivate(f, text) || !FileModes.chmod(f, 0700)) {
      throw new Failure("cannot write " + name);
    }
  }

  private synchronized void setState(UpdateRecord r, String s) {
    r.state = s;
    save();
  }

  private synchronized void fail(UpdateRecord r, String reason) {
    AgentLog.w("update " + r.id + " failed: " + reason);
    r.finish(UpdateRecord.FAILED, reason);
    save();
    cleanup();
  }

  // ---------------------------------------------------------------- after a restart

  private void resume() {
    UpdateFlow.Decision d =
        UpdateFlow.resume(record, BuildConfig.VERSION_CODE, guardState(), read(UpdateScripts.GUARD_ERROR), guardAlive());
    waiting = d.action == UpdateFlow.Action.WAIT;
    switch (d.action) {
      case PROBATION:
        if (!probation) {
          AgentLog.i("update " + record.id + ": new version started, on probation");
          probation = true;
          okWritten = false;
          record.state = UpdateRecord.PROBATION;
          save();
        }
        break;
      case FINISH:
        AgentLog.i("update " + record.id + " ended: " + d.state + (d.error != null ? " (" + d.error + ")" : ""));
        probation = false;
        record.finish(d.state, d.error);
        save();
        cleanup();
        break;
      default:
        break;
    }
  }

  /** The new agent confirms the update once it demonstrably works. */
  private void probationTick() {
    String g = guardState();
    if (UpdateScripts.G_ROLLING_BACK.equals(g) || UpdateScripts.G_ROLLED_BACK.equals(g)
        || UpdateScripts.G_PINNED.equals(g)) {
      return;
    }
    if (!okWritten) {
      boolean ready =
          pollConfirmed
              && System.currentTimeMillis() - startedAt >= PROBATION_MIN_UPTIME_MS
              && state.playerKeepAlive != null
              && host.appRunning();
      if (!ready) return;
      if (!FileModes.writePrivate(file(UpdateScripts.OK_FILE), BuildConfig.VERSION_NAME)) {
        AgentLog.w("update: cannot write the confirmation");
        return;
      }
      okWritten = true;
      return;
    }
    // Wait until the guard has seen it, unless the guard is gone (the device rebooted).
    if (!UpdateScripts.G_OK.equals(g) && guardAlive()) return;
    AgentLog.i("update " + record.id + " succeeded: " + BuildConfig.VERSION_NAME);
    probation = false;
    record.finish(UpdateRecord.SUCCEEDED, null);
    save();
    cleanup();
  }

  /** Removes downloads and backups; keeps the APK this agent runs from. */
  private void cleanup() {
    String current = host.currentApkPath();
    boolean pinned = current != null && current.equals(file(UpdateScripts.ROLLBACK_APK).getAbsolutePath());
    String[] names = {
      UpdateScripts.NEW_APK, UpdateScripts.OK_FILE, UpdateScripts.GUARD_SCRIPT, UpdateScripts.GUARD_STATE,
      UpdateScripts.GUARD_ERROR, UpdateScripts.GUARD_PID, UpdateScripts.PM_OUT
    };
    for (String name : names) file(name).delete();
    if (!pinned) {
      file(UpdateScripts.ROLLBACK_APK).delete();
      file(UpdateScripts.ROLLBACK_PATH).delete();
      file(UpdateScripts.ROLLBACK_LAUNCH).delete();
    }
  }

  // ---------------------------------------------------------------- files

  private File file(String name) {
    return new File(dir, name);
  }

  private boolean save() {
    if (!dir.isDirectory() && !dir.mkdirs()) {
      AgentLog.w("cannot persist the update state");
      return false;
    }
    FileModes.chmod(dir, 0700);
    if (!FileModes.writePrivate(file(UpdateScripts.RECORD_FILE), record.toJson())) {
      AgentLog.w("cannot persist the update state");
      return false;
    }
    return true;
  }

  private String read(String name) {
    String s = FileModes.readText(file(name), 16 * 1024);
    return s == null ? null : s.trim();
  }

  private String guardState() {
    return read(UpdateScripts.GUARD_STATE);
  }

  private boolean guardAlive() {
    String pid = read(UpdateScripts.GUARD_PID);
    if (pid == null || !pid.matches("[0-9]+")) return false;
    String cmdline = FileModes.readText(new File("/proc/" + pid + "/cmdline"), 4096);
    return cmdline != null && cmdline.contains(UpdateScripts.GUARD_SCRIPT);
  }

  private static void copy(File src, File dest) throws Exception {
    InputStream in = new FileInputStream(src);
    try {
      OutputStream out = new FileOutputStream(dest);
      try {
        FileModes.chmod(dest, 0600);
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        out.flush();
      } finally {
        out.close();
      }
    } finally {
      in.close();
    }
  }

  private static void put(JSONObject o, String k, Object v) {
    try {
      o.put(k, v);
    } catch (Exception ignored) {
      // cannot happen
    }
  }

  private static void sleep(long ms) {
    try {
      Thread.sleep(ms);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  /** An expected failure with a reason for the dashboard. */
  static final class Failure extends Exception {
    Failure(String reason) {
      super(reason);
    }
  }
}
