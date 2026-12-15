package com.castmill.android.app;

import android.content.Context;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.nio.charset.Charset;

/**
 * Tells the Andromote agent, which keeps the player alive, that the user quit the player.
 * The marker lives in the app's external files dir, which the agent can read as root or shell.
 * It is deleted whenever the player is resumed, and the agent ignores it after a reboot. The kernel
 * boot id lets the agent honour a quit even before it has seen the player running in this boot.
 */
final class LifecycleMarker {
    static final String QUIT_MARKER = "castmill-user-quit.json";
    private static final String TAG = "CastmillPlayer";
    private static final String BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

    private LifecycleMarker() {}

    static void markUserQuit(Context context) {
        File dir = context.getExternalFilesDir(null);
        if (dir == null) {
            Log.w(TAG, "No external files dir, cannot record quit");
            return;
        }
        String json = markerJson(readBootId(), System.currentTimeMillis());
        try (FileOutputStream out = new FileOutputStream(new File(dir, QUIT_MARKER))) {
            out.write(json.getBytes(Charset.forName("UTF-8")));
        } catch (Exception e) {
            Log.w(TAG, "Cannot record quit: " + e);
        }
    }

    static String markerJson(String bootId, long at) {
        StringBuilder b = new StringBuilder("{\"user_quit\":true,\"at\":").append(at);
        if (bootId != null && bootId.matches("[0-9a-fA-F-]{1,64}")) {
            b.append(",\"boot_id\":\"").append(bootId).append('"');
        }
        return b.append('}').toString();
    }

    static String readBootId() {
        try (BufferedReader r = new BufferedReader(new FileReader(BOOT_ID_FILE))) {
            String line = r.readLine();
            return line == null ? null : line.trim();
        } catch (Exception e) {
            return null;
        }
    }

    /** Also creates the external files dir, which tells the agent this player supports the marker. */
    static void clear(Context context) {
        File dir = context.getExternalFilesDir(null);
        if (dir == null) return;
        File marker = new File(dir, QUIT_MARKER);
        if (marker.exists() && !marker.delete()) Log.w(TAG, "Cannot delete quit marker");
    }
}
