package com.castmill.android.app;

import android.content.pm.PackageManager;
import android.content.Intent;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.doThrow;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.mockito.ArgumentCaptor;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class WatchdogHelperTest {

    @Test
    public void testEnableWatchdog_insertsToEnableUri() {
        Context mockContext = mock(Context.class);
        ContentResolver mockResolver = mock(ContentResolver.class);
        when(mockContext.getContentResolver()).thenReturn(mockResolver);

        WatchdogHelper.enableWatchdog(mockContext);

        ArgumentCaptor<Uri> uriCaptor = ArgumentCaptor.forClass(Uri.class);
        verify(mockResolver).insert(uriCaptor.capture(), any(ContentValues.class));
        assertEquals(
                "content://com.castmill.android.watchdog.provider/enable",
                uriCaptor.getValue().toString());
    }

    @Test
    public void testDisableWatchdog_insertsToDisableUri() {
        Context mockContext = mock(Context.class);
        ContentResolver mockResolver = mock(ContentResolver.class);
        when(mockContext.getContentResolver()).thenReturn(mockResolver);

        WatchdogHelper.disableWatchdog(mockContext);

        ArgumentCaptor<Uri> uriCaptor = ArgumentCaptor.forClass(Uri.class);
        verify(mockResolver).insert(uriCaptor.capture(), any(ContentValues.class));
        assertEquals(
                "content://com.castmill.android.watchdog.provider/disable",
                uriCaptor.getValue().toString());
    }

    @Test
    public void testEnableWatchdog_doesNotThrow_whenContentResolverThrows() {
        Context mockContext = mock(Context.class);
        ContentResolver mockResolver = mock(ContentResolver.class);
        when(mockContext.getContentResolver()).thenReturn(mockResolver);
        when(mockResolver.insert(any(), any())).thenThrow(new RuntimeException("Test exception"));

        // Should not throw
        WatchdogHelper.enableWatchdog(mockContext);
    }

    @Test
    public void testDisableWatchdog_doesNotThrow_whenContentResolverThrows() {
        Context mockContext = mock(Context.class);
        ContentResolver mockResolver = mock(ContentResolver.class);
        when(mockContext.getContentResolver()).thenReturn(mockResolver);
        when(mockResolver.insert(any(), any())).thenThrow(new RuntimeException("Test exception"));

        // Should not throw
        WatchdogHelper.disableWatchdog(mockContext);
    }

    @Test
    public void testLaunchWatchdog_startsInstalledWatchdog() {
        Context mockContext = mock(Context.class);
        PackageManager pm = mock(PackageManager.class);
        Intent launch = new Intent(Intent.ACTION_MAIN);
        when(mockContext.getPackageManager()).thenReturn(pm);
        when(pm.getLaunchIntentForPackage("com.castmill.android.watchdog")).thenReturn(launch);

        assertTrue(WatchdogHelper.launchWatchdog(mockContext));

        verify(mockContext).startActivity(launch);
        assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK, launch.getFlags());
    }

    @Test
    public void testLaunchWatchdog_falseWhenMissingOrFailing() {
        Context mockContext = mock(Context.class);
        PackageManager pm = mock(PackageManager.class);
        when(mockContext.getPackageManager()).thenReturn(pm);

        assertFalse(WatchdogHelper.launchWatchdog(mockContext));
        verify(mockContext, never()).startActivity(any());

        when(pm.getLaunchIntentForPackage(any())).thenReturn(new Intent());
        doThrow(new SecurityException("blocked")).when(mockContext).startActivity(any());
        assertFalse(WatchdogHelper.launchWatchdog(mockContext));
    }
}
