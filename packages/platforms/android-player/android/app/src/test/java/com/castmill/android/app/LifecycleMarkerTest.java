package com.castmill.android.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;

import java.io.File;
import java.nio.file.Files;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class LifecycleMarkerTest {

    @Test
    public void quitWritesMarkerAndResumeClearsIt() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        File marker = new File(context.getExternalFilesDir(null), LifecycleMarker.QUIT_MARKER);

        LifecycleMarker.markUserQuit(context);
        assertTrue(marker.exists());
        assertTrue(new String(Files.readAllBytes(marker.toPath()), "UTF-8").contains("\"user_quit\":true"));

        LifecycleMarker.clear(context);
        assertFalse(marker.exists());
        assertTrue(marker.getParentFile().isDirectory());
    }
}
