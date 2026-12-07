package com.castmill.android.app;

import android.content.Context;
import android.content.Intent;
import android.hardware.display.DisplayManager;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.os.Build;
import android.util.Log;
import android.widget.Toast;

import androidx.annotation.RequiresApi;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "Castmill")
public class CastmillPlugin extends Plugin {
    private static final String TAG = "CastmillPlugin";

    @PluginMethod()
    public void restart(PluginCall call) {
        Log.d(TAG, "restart");
        Toast.makeText(getContext(), "About to restart", Toast.LENGTH_SHORT).show();

        boolean result = RecoveryTools.restart();

        if(result) {
            call.resolve();
        } else {
            Log.e(TAG, "restart failed");
            call.reject("Restart failed");
        }
    }

    @PluginMethod()
    public void reboot(PluginCall call) {
        Log.d(TAG, "reboot");
        Toast.makeText(getContext(), "About to reboot", Toast.LENGTH_SHORT).show();

        boolean result = RecoveryTools.reboot();

        if(result) {
            // not likely that we ever get here
            call.resolve();
        } else {
            Log.e(TAG, "reboot failed");
            call.reject("Reboot failed");
        }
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
    @RequiresApi(Build.VERSION_CODES.M)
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

    private static boolean isSoftwareCodec(MediaCodecInfo info) {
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
        Toast.makeText(getContext(), "About to quit", Toast.LENGTH_SHORT).show();

        stopWatchdogApp();
        LifecycleMarker.markUserQuit(getContext());
        //System.exit(0);

        getActivity().finishAffinity();

        call.resolve();
    }
}
