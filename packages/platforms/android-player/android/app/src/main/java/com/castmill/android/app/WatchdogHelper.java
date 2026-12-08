package com.castmill.android.app;

import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;

public class WatchdogHelper {
    private static final String TAG = "WatchdogHelper";
    /** Package of the separate Castmill watchdog app (see AndroidManifest queries). */
    public static final String PACKAGE = "com.castmill.android.watchdog";
    private static final Uri ENABLE_URI = Uri.parse("content://" + PACKAGE + ".provider/enable");
    private static final Uri DISABLE_URI = Uri.parse("content://" + PACKAGE + ".provider/disable");

    /** Starts the watchdog app, if it is installed. Returns whether it was started. */
    public static boolean launchWatchdog(Context context) {
        try {
            Intent launchIntent = context.getPackageManager().getLaunchIntentForPackage(PACKAGE);
            if (launchIntent == null) {
                Log.d(TAG, "Castmill watchdog is not installed");
                return false;
            }
            launchIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(launchIntent);
            return true;
        } catch (Exception e) {
            Log.e(TAG, "Failed to start the watchdog", e);
            return false;
        }
    }

    public static void enableWatchdog(Context context) {
        Log.d(TAG, "enableWatchdog");
        try {
            ContentValues values = new ContentValues();
            context.getContentResolver().insert(ENABLE_URI, values);
        } catch(Exception e) {
            Log.e(TAG, "Failed to enable watchdog. Is it installed?");
        }
    }

    public static void disableWatchdog(Context context) {
        Log.d(TAG, "disableWatchdog");
        try {
            ContentValues values = new ContentValues();
            context.getContentResolver().insert(DISABLE_URI, values);
        } catch(Exception e) {
            Log.e(TAG, "Failed to disable watchdog. Is it installed?");
        }
    }
}
