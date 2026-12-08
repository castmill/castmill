package com.castmill.android.app;

import android.graphics.Bitmap;
import android.os.Bundle;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CastmillPlugin.class);
        super.onCreate(savedInstanceState);

        // Signage: the screen must not dim or lock while the player runs.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        WatchdogHelper.launchWatchdog(this);
        WatchdogHelper.enableWatchdog(this);
    }

    @Override
    public void onResume() {
        super.onResume();
        LifecycleMarker.clear(this);
    }

    @Override
    public void onStart() {
        super.onStart();

        // disables the ugly default video tag poster image
        this.getBridge().getWebView().setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public Bitmap getDefaultVideoPoster() {
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
        }
    }

    /** Signage kiosk: the back button must not close the player. */
    @Override
    @SuppressWarnings({ "deprecation", "MissingSuperCall" })
    public void onBackPressed() {
    }

    /** Full screen: hides the status and navigation bars until swiped in. */
    private void hideSystemBars() {
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }
}
