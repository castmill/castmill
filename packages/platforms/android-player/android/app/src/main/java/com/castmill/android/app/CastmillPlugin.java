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
import java.util.concurrent.FutureTask;

@CapacitorPlugin(name = "Castmill")
public class CastmillPlugin extends Plugin {
    private static final String TAG = "CastmillPlugin";

    // Started when the plugin loads: su may wait for the user to grant root.
    private FutureTask<Boolean> privileged;

    @Override
    public void load() {
        startPrivilegeCheck();
    }

    void startPrivilegeCheck() {
        privileged = new FutureTask<>(RootTools::isPrivileged);
        Thread thread = new Thread(privileged, "castmill-privileges");
        thread.setDaemon(true);
        thread.start();
    }

    boolean isPrivileged() {
        if (privileged == null) startPrivilegeCheck();
        try {
            return privileged.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        } catch (ExecutionException e) {
            Log.e(TAG, "Privilege check failed", e.getCause());
            return false;
        }
    }

    /**
     * Whether reboot, shutdown and updates are available: they need root or
     * a local adb shell.
     */
    @PluginMethod()
    public void getPrivileges(PluginCall call) {
        JSObject result = new JSObject();
        result.put("privileged", isPrivileged());
        call.resolve(result);
    }

    /**
     * Restarts the app: with privileges through the activity manager, and
     * otherwise (or if that fails) by relaunching from a helper process.
     */
    @PluginMethod()
    public void restart(PluginCall call) {
        Log.d(TAG, "restart");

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
    }

    /** Relaunches the app from a separate process. Overridden in tests. */
    void relaunch() {
        RestartActivity.restart(getContext());
    }

    @PluginMethod()
    public void reboot(PluginCall call) {
        Log.d(TAG, "reboot");

        boolean result = RecoveryTools.reboot();

        if(result) {
            // not likely that we ever get here
            call.resolve();
        } else {
            Log.e(TAG, "reboot failed");
            call.reject("Reboot failed");
        }
    }
    @PluginMethod()
    public void shutdown(PluginCall call) {
        Log.d(TAG, "shutdown");

        if (RecoveryTools.shutdown()) {
            call.resolve();
        } else {
            Log.e(TAG, "shutdown failed");
            call.reject("Shutdown failed");
        }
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
        }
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
        call.resolve(new SystemInfo(getContext()).telemetry());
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
        //System.exit(0);

        getActivity().finishAffinity();

        call.resolve();
    }
}
