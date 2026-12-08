package com.castmill.android.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Process;

/**
 * Restarts the player without root: runs in its own process (see the
 * manifest), kills the player process, starts it again and exits.
 */
public class RestartActivity extends Activity {
    static final String EXTRA_PID = "castmill.restart.pid";

    /** Restarts the app that calls it. */
    public static void restart(Context context) {
        Intent intent = new Intent(context, RestartActivity.class);
        intent.putExtra(EXTRA_PID, Process.myPid());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        int pid = getIntent().getIntExtra(EXTRA_PID, -1);
        if (pid > 0 && pid != Process.myPid()) {
            Process.killProcess(pid);
        }
        Intent main = new Intent(this, MainActivity.class);
        main.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        startActivity(main);
        finish();
        exit();
    }

    /** Ends this helper process. Overridden in tests. */
    protected void exit() {
        Runtime.getRuntime().exit(0);
    }
}
