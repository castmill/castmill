package com.castmill.andromote;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONObject;

/** Minimal status screen. Opening it also starts the service (needed once after install). */
public class MainActivity extends Activity {
  private final Handler handler = new Handler(Looper.getMainLooper());
  private TextView text;

  private final Runnable refresh =
      new Runnable() {
        @Override
        public void run() {
          render();
          handler.postDelayed(this, 2000);
        }
      };

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    text = new TextView(this);
    text.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
    int pad = (int) (16 * getResources().getDisplayMetrics().density);
    text.setPadding(pad, pad, pad, pad);
    ScrollView scroll = new ScrollView(this);
    scroll.addView(text);
    setContentView(scroll);
    AndromoteService.start(this);
  }

  @Override
  protected void onResume() {
    super.onResume();
    handler.post(refresh);
  }

  @Override
  protected void onPause() {
    handler.removeCallbacks(refresh);
    super.onPause();
  }

  private void render() {
    JSONObject s = AndromoteService.lastStatus;
    StringBuilder sb = new StringBuilder();
    sb.append("Castmill Andromote ").append(BuildConfig.VERSION_NAME).append("\n\n");
    sb.append("Service: ").append(AndromoteService.serviceState).append('\n');
    sb.append("Root mode: ").append(AndromoteService.rootMode).append('\n');
    sb.append("Hardware ID: ").append(AndromoteService.hardwareId).append('\n');
    if (s != null) {
      sb.append("Device ID used: ").append(s.optString("hardware_id")).append(" (")
          .append(s.optString("id_source")).append(")\n");
      sb.append("Enrollment: ").append(s.optString("enrollment")).append('\n');
      sb.append("Online: ").append(s.optBoolean("online") ? "yes" : "no").append('\n');
      sb.append("Server: ").append(s.optString("base_url")).append('\n');
      sb.append("Session: ").append(s.optString("session_id", "none")).append('\n');
      String err = s.optString("last_error", "");
      if (err.length() > 0) sb.append("Last error: ").append(err).append('\n');
      sb.append("Agent: pid ").append(s.optInt("pid")).append(", uid ").append(s.optInt("uid"))
          .append(", version ").append(s.optString("agent_version")).append('\n');
    } else {
      sb.append("Agent: not running\n");
    }
    text.setText(sb.toString());
  }
}
