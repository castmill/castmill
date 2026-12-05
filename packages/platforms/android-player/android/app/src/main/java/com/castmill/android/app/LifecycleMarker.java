package com.castmill.android.app;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.Charset;

/**
 * Tells the Andromote agent, which keeps the player alive, that the user quit the player.
 * The marker lives in the app's external files dir, which the agent can read as root or shell.
 * It is deleted whenever the player is resumed, and the agent ignores it after a reboot.
 */
final class LifecycleMarker {
    static final String QUIT_MARKER = "castmill-user-quit.json";
    private static final String TAG = "CastmillPlayer";

    private LifecycleMarker() {}

    static void markUserQuit(Context context) {
        File dir = context.getExternalFilesDir(null);
        if (dir == null) {
            Log.w(TAG, "No external files dir, cannot record quit");
            return;
        }
        String json = "{\"user_quit\":true,\"at\":" + System.currentTimeMillis() + "}";
        try (FileOutputStream out = new FileOutputStream(new File(dir, QUIT_MARKER))) {
            out.write(json.getBytes(Charset.forName("UTF-8")));
        } catch (Exception e) {
            Log.w(TAG, "Cannot record quit: " + e);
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
