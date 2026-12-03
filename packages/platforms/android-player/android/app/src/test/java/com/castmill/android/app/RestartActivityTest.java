package com.castmill.android.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

import android.content.Context;
import android.content.Intent;
import android.os.Process;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.mockito.ArgumentCaptor;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class RestartActivityTest {

    /** Does not end the test JVM. */
    public static class TestRestartActivity extends RestartActivity {
        boolean exited;

        @Override
        protected void exit() {
            exited = true;
        }
    }

    @Test
    public void restart_startsTheHelperWithThePlayerPid() {
        Context context = mock(Context.class);

        RestartActivity.restart(context);

        ArgumentCaptor<Intent> intent = ArgumentCaptor.forClass(Intent.class);
        verify(context).startActivity(intent.capture());
        assertEquals(RestartActivity.class.getName(),
            intent.getValue().getComponent().getClassName());
        assertEquals(Process.myPid(),
            intent.getValue().getIntExtra(RestartActivity.EXTRA_PID, -1));
        assertTrue((intent.getValue().getFlags() & Intent.FLAG_ACTIVITY_NEW_TASK) != 0);
    }

    @Test
    public void onCreate_startsThePlayerAndExits() {
        // Its own pid: the helper must never kill itself.
        Intent intent = new Intent().putExtra(RestartActivity.EXTRA_PID, Process.myPid());

        TestRestartActivity activity =
            Robolectric.buildActivity(TestRestartActivity.class, intent).create().get();

        Intent started = Shadows.shadowOf(activity).getNextStartedActivity();
        assertEquals(MainActivity.class.getName(), started.getComponent().getClassName());
        int flags = Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK;
        assertEquals(flags, started.getFlags() & flags);
        assertTrue(activity.isFinishing());
        assertTrue(activity.exited);
    }
}
