package com.castmill.andromote;

import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.TextView;

/** Small non-touchable on-screen badge shown while a remote viewer is connected. */
final class OverlayBadge {
  private static final String TAG = "OverlayBadge";
  private final Context context;
  private TextView view;

  OverlayBadge(Context context) {
    this.context = context;
  }

  @SuppressWarnings("deprecation")
  void show() {
    if (view != null) return;
    try {
      if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(context)) {
        Log.w(TAG, "overlay permission missing");
        return;
      }
      WindowManager wm = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
      if (wm == null) return;
      TextView tv = new TextView(context);
      tv.setText(R.string.session_badge);
      tv.setTextColor(Color.WHITE);
      tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
      tv.setBackgroundColor(0xCCD32F2F);
      int pad = (int) (8 * context.getResources().getDisplayMetrics().density);
      tv.setPadding(pad, pad / 2, pad, pad / 2);
      int type =
          Build.VERSION.SDK_INT >= 26
              ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
              : WindowManager.LayoutParams.TYPE_SYSTEM_ALERT;
      WindowManager.LayoutParams lp =
          new WindowManager.LayoutParams(
              WindowManager.LayoutParams.WRAP_CONTENT,
              WindowManager.LayoutParams.WRAP_CONTENT,
              type,
              WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                  | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                  | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
              PixelFormat.TRANSLUCENT);
      lp.gravity = Gravity.TOP | Gravity.END;
      lp.x = pad;
      lp.y = pad;
      wm.addView(tv, lp);
      view = tv;
    } catch (Throwable t) {
      Log.w(TAG, "could not show overlay", t);
    }
  }

  void hide() {
    if (view == null) return;
    try {
      WindowManager wm = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
      if (wm != null) wm.removeView(view);
    } catch (Throwable t) {
      Log.w(TAG, "could not hide overlay", t);
    }
    view = null;
  }
}
