package com.castmill.android.app;

import java.lang.Exception;
import android.util.Log;
import java.io.*;
import com.castmill.android.app.root.SuRoot;
import com.castmill.android.app.root.AdbRoot;
import com.castmill.android.app.root.RootUtils;
import android.os.Environment;
import android.os.SystemClock;

public class RootTools {

    private static final String FILE_DIR = Environment.getExternalStorageDirectory().toString()+"/castmill";
    private static final String TAG = "RootTools";

    // returns true if device is rooted
    public static boolean isRooted() {
        return SuRoot.isRooted() || AdbRoot.isRooted();
    }

    // returns true if app has su root authorizations
    public static boolean hasRoot() {
        return SuRoot.hasRoot();
    }

    /** How privileged commands run. */
    enum Backend { SU, ADB, NONE }

    private static volatile Backend backend;

    // Retries of adb discovery while unprivileged: adb may come up later.
    static final long ADB_RETRY_MIN_MS = 30_000;
    static final long ADB_RETRY_MAX_MS = 10 * 60_000;
    private static long adbRetryDelayMs;
    private static long nextAdbRetryAt;

    /**
     * Whether the app can run shell commands with privileges, through su (root)
     * or a local adb connection (shell or root user). Reboot, shutdown and app
     * updates need it. su is only checked once (it may ask the user for
     * permission); when nothing was found, adb is retried with backoff.
     */
    public static boolean isPrivileged() {
        return backend() != Backend.NONE;
    }

    /** The backend that passed discovery; privileged commands only use it. */
    static synchronized Backend backend() {
        Backend cached = backend;
        if (cached == null) {
            if (SuRoot.hasRootAfter(REMOVE_STAGED_APK)) cached = Backend.SU;
            else if (AdbRoot.canExecAfter(REMOVE_STAGED_APK)) cached = Backend.ADB;
            else cached = Backend.NONE;
            backend = cached;
            if (cached == Backend.NONE) scheduleAdbRetry(ADB_RETRY_MIN_MS);
        } else if (cached == Backend.NONE && adbRetryInMs() == 0) {
            if (AdbRoot.canExecAfter(REMOVE_STAGED_APK)) {
                cached = Backend.ADB;
                backend = cached;
            } else {
                scheduleAdbRetry(Math.min(adbRetryDelayMs * 2, ADB_RETRY_MAX_MS));
            }
        }
        return cached;
    }

    private static void scheduleAdbRetry(long delayMs) {
        adbRetryDelayMs = delayMs;
        nextAdbRetryAt = SystemClock.elapsedRealtime() + delayMs;
    }

    /**
     * Milliseconds until adb discovery is retried (0 when due), or -1 when
     * the app has privileges or was not checked yet.
     */
    static synchronized long adbRetryInMs() {
        if (backend != Backend.NONE) return -1;
        return Math.max(0, nextAdbRetryAt - SystemClock.elapsedRealtime());
    }

    /** Forgets the cached privilege check. For tests. */
    static synchronized void resetPrivileged() {
        backend = null;
        adbRetryDelayMs = 0;
        nextAdbRetryAt = 0;
    }

    // request root access if required
    public static void requestRoot() {
        if (SuRoot.isRooted()) {
            SuRoot.requestRoot();
        }
    }

    /**
     * Runs cmd through the discovered backend. Returns null when the app has
     * no privileges or the command could not run.
     */
    static RootUtils.Result run(String cmd) {
        switch (backend()) {
            case SU:
                return SuRoot.run(cmd);
            case ADB:
                return AdbRoot.run(cmd);
            default:
                return null;
        }
    }

    /** The output of cmd, or null when it failed or could not run. */
    public static String execCmd(String cmd) {
        RootUtils.Result result = run(cmd);
        return result != null && result.succeeded() ? result.output : null;
    }

    public static boolean execCmdB(String cmd) {
        return execCmd(cmd) != null;
    }

    public static boolean reboot(){
        return execCmdB("reboot");
    }

    public static boolean shutdown(){
        return execCmdB("reboot -p");
    }

    /**
     * Installs (replaces) the app from an APK file. The system kills the app
     * when the installation succeeds, so this normally only returns on failure.
     */
    public static boolean installPackage(String apkPath){
        String output;
        switch (backend()) {
            case SU: {
                // The system installer may not be allowed to read app-private
                // files (SELinux), so root stages a copy where adb installs
                // from; only shell and root can write there.
                RootUtils.Result result = SuRoot.run(
                    "cat \"" + apkPath + "\" > " + STAGED_APK
                        + " && chmod 644 " + STAGED_APK
                        + " && pm install -r " + STAGED_APK
                        + "; status=$?; rm -f " + STAGED_APK + "; exit $status");
                output = result != null && result.succeeded() ? result.output : null;
                break;
            }
            case ADB:
                // Old adb versions do not pass on the exit status.
                output = AdbRoot.install(apkPath);
                break;
            default:
                return false;
        }
        // Older pm versions exit with 0 even when the install fails.
        return output != null && output.contains("Success");
    }

    /** Where root stages an update for the installer. */
    static final String STAGED_APK = "/data/local/tmp/castmill-update.apk";

    /**
     * Installing an update kills the app, and the root shell with it, before
     * the staged APK is removed, so the privilege check removes it.
     */
    static final String REMOVE_STAGED_APK = "rm -f " + STAGED_APK;

    public static boolean restartApp(){
        // this dosn't always (LOLLIPOP) work as expected. Sometimes the app is just
        // killed by this call. However Castmill Watchdog will reanimate it when it
        // detects that the app is dead.
        // Any alarm managers and broadcast receivers are killed with the app so we
        // can't use that either
        return execCmdB("am start -S -W -n com.castmill.android.app/.MainActivity");
    }

    // clear core dumps from /data/core
    public static boolean clearDumps(){
        return execCmdB("rm /data/core/*");
    }

    public static String touchFile(String name){
        String path = FILE_DIR+"/"+name;

        execCmd("mkdir -p "+FILE_DIR);
        return execCmd("touch "+path);
    }

    public static String deleteFile(String name){
        String path = FILE_DIR+"/"+name;

        return execCmd("rm "+path);
    }

    public static long getLastModified(String name){
        String path = FILE_DIR+"/"+name;

        String result = execCmd("date -r "+path+" \"+%s\"");

        try {
            return Long.parseLong(result.trim(), 10);
        } catch(Exception e) {
            return 0;
        }
    }
}
