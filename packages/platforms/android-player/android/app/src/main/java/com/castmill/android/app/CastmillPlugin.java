package com.castmill.android.app;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.os.Build;
import android.util.Log;

import androidx.annotation.RequiresApi;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

@CapacitorPlugin(name = "Castmill")
public class CastmillPlugin extends Plugin {
    private static final String TAG = "CastmillPlugin";

    /** How long a caller waits for the privilege check (su may prompt). */
    static final long PRIVILEGE_TIMEOUT_MS = 15_000;

    // Updates run one at a time, off the thread shared by all plugin calls.
    private static final ExecutorService UPDATES = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "castmill-updates");
        thread.setDaemon(true);
        return thread;
    });

    private static final ExecutorService PRIVILEGE_WAITS = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "castmill-privilege-wait");
        thread.setDaemon(true);
        return thread;
    });

    // Started when the plugin loads: su may wait for the user to grant root.
    private FutureTask<Boolean> privileged;

    @Override
    public void load() {
        startPrivilegeCheck();
    }

    void startPrivilegeCheck() {
        privileged = new FutureTask<>(this::checkPrivileges);
        Thread thread = new Thread(privileged, "castmill-privileges");
        thread.setDaemon(true);
        thread.start();
    }

    /** Runs the (possibly slow) privilege check. Overridden in tests. */
    boolean checkPrivileges() {
        try {
            updater().removeDownloads();
        } catch (RuntimeException e) {
            Log.w(TAG, "Unable to remove old update downloads", e);
        }
        return RootTools.isPrivileged();
    }

    /** Retries adb discovery when due. Overridden in tests. */
    boolean recheckPrivileges() {
        return RootTools.isPrivileged();
    }

    /** See RootTools.adbRetryInMs. Overridden in tests. */
    long privilegeRetryInMs() {
        return RootTools.adbRetryInMs();
    }

    /** Overridden in tests. */
    long privilegeTimeoutMs() {
        return PRIVILEGE_TIMEOUT_MS;
    }

    /**
     * Whether the app has privileges. Unprivileged while the check has not
     * finished within PRIVILEGE_TIMEOUT_MS; later calls wait for it again.
     */
    boolean isPrivileged() {
        try {
            if (privileged().get(privilegeTimeoutMs(), TimeUnit.MILLISECONDS)) return true;
            // adb may have come up since the check.
            return privilegeRetryInMs() == 0 && recheckPrivileges();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        } catch (ExecutionException e) {
            Log.e(TAG, "Privilege check failed", e.getCause());
            return false;
        } catch (TimeoutException e) {
            Log.w(TAG, "Privilege check timed out");
            return false;
        }
    }

    /**
     * Whether reboot, shutdown and updates are available: they need root or
     * a local adb shell.
     */
    @PluginMethod()
    public void getPrivileges(PluginCall call) {
        // Waits off the thread shared by all plugin calls.
        privilegeExecutor().execute(() -> {
            JSObject result = new JSObject();
            boolean privileged = isPrivileged();
            result.put("privileged", privileged);
            // Still waiting for the check, e.g. for the user to grant root,
            // or for adb to come up: asking again later may return privileged.
            boolean pending = false;
            if (!privileged) {
                if (!privileged().isDone()) {
                    pending = true;
                } else {
                    long retryInMs = privilegeRetryInMs();
                    if (retryInMs >= 0) {
                        pending = true;
                        result.put("retryAfterMs", retryInMs);
                    }
                }
            }
            result.put("pending", pending);
            call.resolve(result);
        });
    }

    private FutureTask<Boolean> privileged() {
        if (privileged == null) startPrivilegeCheck();
        return privileged;
    }

    /** Runs privilege waits and other blocking calls. Overridden in tests. */
    Executor privilegeExecutor() {
        return PRIVILEGE_WAITS;
    }

    /**
     * Restarts the app: with privileges through the activity manager, and
     * otherwise (or if that fails) by relaunching from a helper process.
     */
    @PluginMethod()
    public void restart(PluginCall call) {
        Log.d(TAG, "restart");
        // The privilege check may still wait for root: wait off the thread
        // shared by all plugin calls.
        privilegeExecutor().execute(() -> {
            if (isPrivileged() && RecoveryTools.restart()) {
                call.resolve();
                return;
            }

            Log.d(TAG, "restarting without privileges");
            try {
                // The helper process kills this one once it has started.
                relaunch();
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "restart failed", e);
                call.reject("Restart failed");
            }
        });
    }

    /** Relaunches the app from a separate process. Overridden in tests. */
    void relaunch() {
        RestartActivity.restart(getContext());
    }

    @PluginMethod()
    public void reboot(PluginCall call) {
        Log.d(TAG, "reboot");
        // Root commands wait for the privilege check; keep them off the
        // thread shared by all plugin calls.
        privilegeExecutor().execute(() -> {
            if (RecoveryTools.reboot()) {
                // not likely that we ever get here
                call.resolve();
            } else {
                Log.e(TAG, "reboot failed");
                call.reject("Reboot failed");
            }
        });
    }

    @PluginMethod()
    public void shutdown(PluginCall call) {
        Log.d(TAG, "shutdown");
        privilegeExecutor().execute(() -> {
            if (RecoveryTools.shutdown()) {
                call.resolve();
            } else {
                Log.e(TAG, "shutdown failed");
                call.reject("Shutdown failed");
            }
        });
    }

    /**
     * Installs a newer app version from the update manifest at manifestUrl.
     * Resolves {updated: false} when the app is up to date; after a
     * successful install the system kills the app.
     */
    @PluginMethod()
    public void installUpdate(PluginCall call) {
        String manifestUrl = call.getString("manifestUrl");
        if (manifestUrl == null || manifestUrl.isEmpty()) {
            call.reject("Missing manifestUrl");
            return;
        }
        updateExecutor().execute(() -> {
            if (!isPrivileged()) {
                call.reject("Updates need root or adb access");
                return;
            }
            try {
                JSObject result = new JSObject();
                result.put("updated", updater().update(manifestUrl));
                call.resolve(result);
            } catch (AppUpdater.UpdateException e) {
                Log.e(TAG, "update failed: " + e.getMessage());
                call.reject(e.getMessage());
            } catch (RuntimeException e) {
                // Settle the call: an unresolved one would wait forever.
                Log.e(TAG, "update failed", e);
                call.reject("Update failed");
            }
        });
    }

    /** Runs updates serially in the background. Overridden in tests. */
    Executor updateExecutor() {
        return UPDATES;
    }

    AppUpdater updater() {
        return new AppUpdater(getContext());
    }

    /** Clears the WebView's HTTP cache (the Castmill content cache is separate). */
    @PluginMethod()
    public void clearCache(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            try {
                getBridge().getWebView().clearCache(true);
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "clearCache failed", e);
                call.reject("Clearing the WebView cache failed");
            }
        });
    }

    /** Memory, storage, CPU, temperature, network and uptime readings. */
    @PluginMethod()
    public void getTelemetry(PluginCall call) {
        // Samples the CPU for a while; keep it off the shared plugin thread.
        privilegeExecutor().execute(() -> call.resolve(new SystemInfo(getContext()).telemetry()));
    }

    /** CPU, memory, display and hardware video formats for the device info. */
    @PluginMethod()
    public void getHardwareInfo(PluginCall call) {
        MediaCodecInfo[] codecs = null;
        try {
            codecs = codecInfos();
        } catch (Exception e) {
            Log.e(TAG, "Unable to list codecs", e);
        }
        call.resolve(new SystemInfo(getContext()).hardwareInfo(codecs));
    }

    private void stopWatchdogApp() {
        Log.d(TAG, "Stopping watchdog");
        WatchdogHelper.disableWatchdog(getContext());
    }

    /** Upper bound for reported counts, matching what the server accepts. */
    private static final int MAX_COUNT = 64;

    /**
     * What the hardware can do: the displays it drives, and how many H.264
     * videos its hardware decoders can play at once (Android 6+; it is the
     * codec's own maximum, so the real limit can be lower).
     */
    @PluginMethod()
    public void getHardwareCapabilities(PluginCall call) {
        JSObject result = new JSObject();
        try {
            DisplayManager displays =
                (DisplayManager) getContext().getSystemService(Context.DISPLAY_SERVICE);
            if (displays != null) {
                result.put("display_outputs", Math.min(displays.getDisplays().length, MAX_COUNT));
            }
            // Instance counts exist from Android 6.
            int videos = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? maxHardwareDecoderInstances(codecInfos(), "video/avc")
                : 0;
            if (videos > 0) {
                result.put("max_videos", Math.min(videos, MAX_COUNT));
            }
        } catch (Exception e) {
            Log.e(TAG, "getHardwareCapabilities failed", e);
        }
        call.resolve(result);
    }

    /** The codecs of the device. Public so tests can replace them. */
    public MediaCodecInfo[] codecInfos() {
        return new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos();
    }

    /**
     * The most instances any hardware decoder of mimeType supports among
     * codecs, or 0 if there is none. Encoders and software codecs are skipped.
     */
    @RequiresApi(Build.VERSION_CODES.M)
    public static int maxHardwareDecoderInstances(MediaCodecInfo[] codecs, String mimeType) {
        int max = 0;
        for (MediaCodecInfo info : codecs) {
            if (info.isEncoder() || isSoftwareCodec(info)) continue;
            for (String type : info.getSupportedTypes()) {
                if (type.equalsIgnoreCase(mimeType)) {
                    max = Math.max(max,
                        info.getCapabilitiesForType(type).getMaxSupportedInstances());
                }
            }
        }
        return max;
    }

    static boolean isSoftwareCodec(MediaCodecInfo info) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return !info.isHardwareAccelerated();
        }
        return isSoftwareCodecName(info.getName());
    }

    /**
     * Whether a codec name belongs to a software codec, for Android versions
     * that do not say so themselves. Vendor software decoders use names such
     * as OMX.SEC.avc.sw.dec or OMX.ffmpeg.*, and codecs outside the OMX and
     * Codec2 namespaces are software (except ARC codecs on Chrome OS).
     */
    public static boolean isSoftwareCodecName(String codecName) {
        String name = codecName.toLowerCase(java.util.Locale.ROOT);
        if (name.startsWith("arc.")) return false;
        return name.startsWith("omx.google.")
            || name.startsWith("omx.ffmpeg.")
            || (name.startsWith("omx.sec.") && name.contains(".sw."))
            || name.equals("omx.qcom.video.decoder.hevcswvdec")
            || name.startsWith("c2.android.")
            || name.startsWith("c2.google.")
            || (!name.startsWith("omx.") && !name.startsWith("c2."));
    }

    @PluginMethod()
    public void quit(PluginCall call) {
        Log.d(TAG, "quit");

        stopWatchdogApp();
        LifecycleMarker.markUserQuit(getContext());
        //System.exit(0);

        getActivity().finishAffinity();

        call.resolve();
    }
}
