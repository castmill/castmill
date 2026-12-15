package com.castmill.andromote;

import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import com.castmill.andromote.root.RootShell;
import java.io.File;
import org.json.JSONObject;

/**
 * Foreground service that keeps the privileged agent alive. It obtains root, launches the agent
 * detached and checks its status every 30 s. It never force-stops itself.
 */
public class AndromoteService extends Service {
  private static final String TAG = "AndromoteService";
  static final String ACTION_SESSION_STATE = "com.castmill.andromote.action.SESSION_STATE";
  private static final String CHANNEL_ID = "andromote";
  private static final int NOTIFICATION_ID = 1;
  private static final long WATCHDOG_MS = 30_000;
  private static final long ALARM_MS = 5 * 60_000;
  private static final long ROOT_RETRY_MS = 5 * 60_000;
  private boolean adbHeld = true;
  private static final long LAUNCH_GRACE_MS = 40_000;

  /** Last known state, shown by MainActivity. */
  static volatile String rootMode = "unknown";
  static volatile String hardwareId = "";
  static volatile JSONObject lastStatus;
  static volatile String serviceState = "starting";

  private HandlerThread worker;
  private Handler workerHandler;
  private Handler mainHandler;
  private OverlayBadge badge;
  private RootShell root;
  private long lastRootDetect;
  private long lastLaunch;

  public static void start(Context context) {
    start(context, new Intent(context, AndromoteService.class));
  }

  static void start(Context context, Intent intent) {
    try {
      if (Build.VERSION.SDK_INT >= 26) {
        context.startForegroundService(intent);
      } else {
        context.startService(intent);
      }
    } catch (Throwable t) {
      Log.w(TAG, "could not start service", t);
    }
  }

  @Override
  public void onCreate() {
    super.onCreate();
    startForeground(NOTIFICATION_ID, buildNotification("Starting"));
    mainHandler = new Handler(Looper.getMainLooper());
    badge = new OverlayBadge(getApplicationContext());
    worker = new HandlerThread("andromote-watchdog");
    worker.start();
    workerHandler = new Handler(worker.getLooper());
    scheduleAlarm();
    workerHandler.post(tick);
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    // Must be called promptly after startForegroundService on every start.
    startForeground(NOTIFICATION_ID, buildNotification(notificationText()));
    if (intent != null && ACTION_SESSION_STATE.equals(intent.getAction())) {
      setBadge(intent.getBooleanExtra(Constants.EXTRA_ACTIVE, false));
    } else if (workerHandler != null) {
      workerHandler.removeCallbacks(tick);
      workerHandler.post(tick);
    }
    return START_STICKY;
  }

  @Override
  public void onDestroy() {
    if (workerHandler != null) workerHandler.removeCallbacksAndMessages(null);
    if (worker != null) worker.quit();
    if (badge != null) badge.hide();
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  private final Runnable tick =
      new Runnable() {
        @Override
        public void run() {
          try {
            watchdog();
          } catch (Throwable t) {
            Log.e(TAG, "watchdog failed", t);
          } finally {
            workerHandler.postDelayed(this, WATCHDOG_MS);
          }
        }
      };

  private void setBadge(final boolean active) {
    mainHandler.post(
        new Runnable() {
          @Override
          public void run() {
            if (active) badge.show();
            else badge.hide();
          }
        });
  }

  private File stateDir() {
    if (root != null && root.mode() == RootShell.Mode.ADB && root.uid() != 0) {
      return new File(Constants.SHELL_STATE_DIR);
    }
    File dir = new File(getFilesDir(), "agent");
    if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "could not create " + dir);
    return dir;
  }

  @SuppressLint("HardwareIds")
  private void watchdog() {
    hardwareId = Settings.Secure.getString(getContentResolver(), Settings.Secure.ANDROID_ID);
    long now = SystemClock.elapsedRealtime();

    JSONObject status = StatusReader.read(new File(stateDir(), Constants.STATUS_FILE));
    if (StatusReader.isFresh(status, System.currentTimeMillis())) {
      lastStatus = status;
      serviceState = "agent_running";
      if (!status.optBoolean("viewer_connected", false)) setBadge(false);
      if (root == null) rootMode = status.optString("root_mode", rootMode);
      if (adbHeld && "adb".equals(status.optString("root_mode"))) {
        // The agent has detached into its own session; free adbd's only TCP slot. Also covers a
        // server left behind by an earlier app process (adbHeld starts true).
        if (root != null) root.release();
        else RootShell.stopAdbServer();
        adbHeld = false;
      }
      updateNotification();
      return;
    }

    if (root == null || (root.mode() == RootShell.Mode.NONE && now - lastRootDetect > ROOT_RETRY_MS)) {
      lastRootDetect = now;
      root = RootShell.detect();
      rootMode = root.mode() == RootShell.Mode.NONE ? "no_root" : root.mode().wire;
      Log.i(TAG, "root mode: " + rootMode + " uid=" + root.uid() + " [" + root.detail() + "]");
      if (root.mode() != RootShell.Mode.NONE) applyExemptions();
    }
    if (root.mode() == RootShell.Mode.NONE) {
      serviceState = "no_root";
      updateNotification();
      return;
    }
    if (now - lastLaunch < LAUNCH_GRACE_MS && lastLaunch != 0) return;

    lastLaunch = now;
    int stalePid = status != null ? status.optInt("pid", 0) : 0;
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.apkPath = getApplicationInfo().sourceDir;
    p.stateDir = stateDir().getAbsolutePath();
    p.hardwareId = hardwareId;
    p.appUid = android.os.Process.myUid();
    p.rootMode = root.mode().wire;
    p.baseUrl = BuildConfig.DEFAULT_BASE_URL;
    ProcessRunner.Result r = root.run(AgentLauncher.startScript(p, stalePid), 20_000);
    adbHeld = root.mode() == RootShell.Mode.ADB;
    serviceState = r.ok() ? "agent_starting" : "launch_failed";
    Log.i(TAG, "agent launch: " + r);
    updateNotification();
  }

  private void applyExemptions() {
    if (Build.VERSION.SDK_INT < 23) return;
    SharedPreferences prefs = getSharedPreferences("andromote", Context.MODE_PRIVATE);
    if (prefs.getBoolean("exemptions_done", false)) return;
    ProcessRunner.Result r = root.run(AgentLauncher.exemptionsScript(), 20_000);
    Log.i(TAG, "exemptions: " + r);
    if (r.ok()) prefs.edit().putBoolean("exemptions_done", true).apply();
  }

  private String notificationText() {
    if ("agent_running".equals(serviceState)) return "Remote management active";
    if ("no_root".equals(serviceState)) return "Root access not available";
    if ("launch_failed".equals(serviceState)) return "Could not start agent";
    return "Starting";
  }

  private void updateNotification() {
    try {
      NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
      if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification(notificationText()));
    } catch (Throwable t) {
      Log.w(TAG, "notify failed", t);
    }
  }

  @SuppressWarnings("deprecation")
  private Notification buildNotification(String text) {
    Notification.Builder b;
    if (Build.VERSION.SDK_INT >= 26) {
      createChannel();
      b = new Notification.Builder(this, CHANNEL_ID);
    } else {
      b = new Notification.Builder(this);
      b.setPriority(Notification.PRIORITY_MIN);
    }
    b.setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
        .setContentTitle("Castmill Andromote")
        .setContentText(text)
        .setOngoing(true);
    return b.build();
  }

  @TargetApi(26)
  private void createChannel() {
    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
    NotificationChannel ch =
        new NotificationChannel(CHANNEL_ID, "Remote management", NotificationManager.IMPORTANCE_LOW);
    ch.setShowBadge(false);
    nm.createNotificationChannel(ch);
  }

  private void scheduleAlarm() {
    try {
      AlarmManager am = (AlarmManager) getSystemService(ALARM_SERVICE);
      if (am == null) return;
      Intent intent = new Intent(this, AndromoteService.class);
      int flags = PendingIntent.FLAG_UPDATE_CURRENT;
      if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
      PendingIntent pi =
          Build.VERSION.SDK_INT >= 26
              ? PendingIntent.getForegroundService(this, 0, intent, flags)
              : PendingIntent.getService(this, 0, intent, flags);
      am.setInexactRepeating(
          AlarmManager.ELAPSED_REALTIME_WAKEUP,
          SystemClock.elapsedRealtime() + ALARM_MS,
          ALARM_MS,
          pi);
    } catch (Throwable t) {
      Log.w(TAG, "alarm failed", t);
    }
  }
}
