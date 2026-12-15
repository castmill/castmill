package com.castmill.android.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import android.content.Context;
import android.media.MediaCodecInfo;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.mockito.ArgumentCaptor;
import org.mockito.MockedStatic;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/** The plugin's maintenance actions, which depend on the device's privileges. */
@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class CastmillPluginActionsTest {
    private PluginCall call;
    private Bridge bridge;
    private CastmillPlugin plugin;

    @Before
    public void setUp() {
        call = mock(PluginCall.class);
        bridge = mock(Bridge.class);
        Context context = RuntimeEnvironment.getApplication();
        when(bridge.getContext()).thenReturn(context);
        plugin = spy(new CastmillPlugin());
        plugin.setBridge(bridge);
        doNothing().when(plugin).relaunch();
        doReturn((java.util.concurrent.Executor) Runnable::run).when(plugin).updateExecutor();
        doReturn((java.util.concurrent.Executor) Runnable::run).when(plugin).privilegeExecutor();
        doReturn(-1L).when(plugin).privilegeRetryInMs();
    }

    private JSObject resolved() {
        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(call).resolve(result.capture());
        return result.getValue();
    }

    @Test
    public void getPrivileges_reportsTheCheck() throws Exception {
        doReturn(true).when(plugin).isPrivileged();

        plugin.getPrivileges(call);

        assertTrue(resolved().getBool("privileged"));
    }

    @Test
    public void getPrivileges_reportsAPendingCheckUntilRootIsGranted() throws Exception {
        java.util.concurrent.CountDownLatch granted = new java.util.concurrent.CountDownLatch(1);
        doAnswer(invocation -> {
            granted.await();
            return true;
        }).when(plugin).checkPrivileges();
        doReturn(10L).when(plugin).privilegeTimeoutMs();

        plugin.getPrivileges(call);

        JSObject first = resolved();
        assertFalse(first.getBool("privileged"));
        assertTrue(first.getBool("pending"));

        granted.countDown();
        PluginCall later = mock(PluginCall.class);
        doReturn(1000L).when(plugin).privilegeTimeoutMs();
        plugin.getPrivileges(later);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(later).resolve(result.capture());
        assertTrue(result.getValue().getBool("privileged"));
        assertFalse(result.getValue().getBool("pending"));
    }

    @Test
    public void getPrivileges_keepsRetryingAdbAfterAFailedCheck() throws Exception {
        doReturn(false).when(plugin).checkPrivileges();
        doReturn(30_000L).when(plugin).privilegeRetryInMs();

        plugin.getPrivileges(call);

        JSObject first = resolved();
        assertFalse(first.getBool("privileged"));
        assertTrue(first.getBool("pending"));
        assertEquals(30_000L, first.getLong("retryAfterMs"));
        verify(plugin, never()).recheckPrivileges();

        doReturn(0L).when(plugin).privilegeRetryInMs();
        doReturn(true).when(plugin).recheckPrivileges();
        PluginCall later = mock(PluginCall.class);
        plugin.getPrivileges(later);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(later).resolve(result.capture());
        assertTrue(result.getValue().getBool("privileged"));
        assertFalse(result.getValue().getBool("pending"));
    }

    @Test
    public void installUpdate_rejectsUnexpectedErrors() throws Exception {
        when(call.getString("manifestUrl")).thenReturn("https://u/m.json");
        doReturn(true).when(plugin).isPrivileged();
        AppUpdater updater = mock(AppUpdater.class);
        when(updater.update(anyString())).thenThrow(new IllegalStateException("boom"));
        doReturn(updater).when(plugin).updater();

        plugin.installUpdate(call);

        verify(call).reject("Update failed");
    }

    @Test
    public void restart_usesRootWhenPrivileged() {
        doReturn(true).when(plugin).isPrivileged();
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            recovery.when(RecoveryTools::restart).thenReturn(true);

            plugin.restart(call);

            verify(call).resolve();
            verify(plugin, never()).relaunch();
        }
    }

    @Test
    public void restart_relaunchesWithoutPrivileges() {
        doReturn(false).when(plugin).isPrivileged();
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            plugin.restart(call);

            recovery.verify(RecoveryTools::restart, never());
            verify(plugin).relaunch();
            verify(call).resolve();
        }
    }

    @Test
    public void restart_relaunchesWhenRootFails() {
        doReturn(true).when(plugin).isPrivileged();
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            recovery.when(RecoveryTools::restart).thenReturn(false);

            plugin.restart(call);

            verify(plugin).relaunch();
            verify(call).resolve();
        }
    }

    @Test
    public void restart_rejectsWhenRelaunchFails() {
        doReturn(false).when(plugin).isPrivileged();
        doThrow(new IllegalStateException("blocked")).when(plugin).relaunch();

        plugin.restart(call);

        verify(call).reject("Restart failed");
        verify(call, never()).resolve();
    }

    @Test
    public void restartRebootAndShutdown_runOnThePrivilegeExecutor() {
        java.util.List<Runnable> queued = new java.util.ArrayList<>();
        doReturn((java.util.concurrent.Executor) queued::add).when(plugin).privilegeExecutor();
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            plugin.restart(call);
            plugin.reboot(call);
            plugin.shutdown(call);

            assertEquals(3, queued.size());
            verify(plugin, never()).isPrivileged();
            recovery.verifyNoInteractions();
        }
    }

    @Test
    public void reboot_resolvesOrRejects() {
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            recovery.when(RecoveryTools::reboot).thenReturn(true);
            plugin.reboot(call);
            verify(call).resolve();

            recovery.when(RecoveryTools::reboot).thenReturn(false);
            plugin.reboot(call);
            verify(call).reject("Reboot failed");
        }
    }

    @Test
    public void shutdown_resolvesOrRejects() {
        try (MockedStatic<RecoveryTools> recovery = mockStatic(RecoveryTools.class)) {
            recovery.when(RecoveryTools::shutdown).thenReturn(true);
            plugin.shutdown(call);
            verify(call).resolve();

            recovery.when(RecoveryTools::shutdown).thenReturn(false);
            plugin.shutdown(call);
            verify(call).reject("Shutdown failed");
        }
    }

    @Test
    public void installUpdate_needsAManifestUrlAndPrivileges() {
        plugin.installUpdate(call);
        verify(call).reject("Missing manifestUrl");

        PluginCall unprivileged = mock(PluginCall.class);
        when(unprivileged.getString("manifestUrl")).thenReturn("https://u/m.json");
        doReturn(false).when(plugin).isPrivileged();
        plugin.installUpdate(unprivileged);
        verify(unprivileged).reject("Updates need root or adb access");
    }

    @Test
    public void installUpdate_runsOnTheUpdateExecutor() {
        java.util.List<Runnable> queued = new java.util.ArrayList<>();
        doReturn((java.util.concurrent.Executor) queued::add).when(plugin).updateExecutor();
        when(call.getString("manifestUrl")).thenReturn("https://u/m.json");

        plugin.installUpdate(call);

        assertEquals(1, queued.size());
        verify(plugin, never()).isPrivileged();
    }

    @Test
    public void isPrivileged_isFalseUntilTheCheckFinishes() throws Exception {
        java.util.concurrent.CountDownLatch release = new java.util.concurrent.CountDownLatch(1);
        doReturn(20L).when(plugin).privilegeTimeoutMs();
        doAnswer(invocation -> {
            release.await();
            return true;
        }).when(plugin).checkPrivileges();
        plugin.startPrivilegeCheck();

        assertFalse(plugin.isPrivileged());

        release.countDown();
        doReturn(5_000L).when(plugin).privilegeTimeoutMs();
        assertTrue(plugin.isPrivileged());
    }

    @Test
    public void installUpdate_reportsWhetherItUpdated() throws Exception {
        AppUpdater updater = mock(AppUpdater.class);
        when(updater.update("https://u/m.json")).thenReturn(true);
        doReturn(updater).when(plugin).updater();
        doReturn(true).when(plugin).isPrivileged();
        when(call.getString("manifestUrl")).thenReturn("https://u/m.json");

        plugin.installUpdate(call);

        assertTrue(resolved().getBool("updated"));
    }

    @Test
    public void installUpdate_rejectsWithTheFailure() throws Exception {
        AppUpdater updater = mock(AppUpdater.class);
        when(updater.update(anyString()))
            .thenThrow(new AppUpdater.UpdateException("Update checksum mismatch"));
        doReturn(updater).when(plugin).updater();
        doReturn(true).when(plugin).isPrivileged();
        when(call.getString("manifestUrl")).thenReturn("https://u/m.json");

        plugin.installUpdate(call);

        verify(call).reject("Update checksum mismatch");
    }

    @Test
    public void clearCache_clearsTheWebViewCache() {
        WebView webView = mock(WebView.class);
        when(bridge.getWebView()).thenReturn(webView);
        doAnswer(invocation -> {
            ((Runnable) invocation.getArgument(0)).run();
            return null;
        }).when(bridge).executeOnMainThread(any());

        plugin.clearCache(call);

        verify(webView).clearCache(true);
        verify(call).resolve();
    }

    @Test
    public void clearCache_rejectsWhenItFails() {
        when(bridge.getWebView()).thenThrow(new IllegalStateException("gone"));
        doAnswer(invocation -> {
            ((Runnable) invocation.getArgument(0)).run();
            return null;
        }).when(bridge).executeOnMainThread(any());

        plugin.clearCache(call);

        verify(call).reject("Clearing the WebView cache failed");
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 22)
    public void getTelemetry_reportsSystemReadings() {
        java.util.List<Runnable> queued = new java.util.ArrayList<>();
        doReturn((java.util.concurrent.Executor) queued::add).when(plugin).privilegeExecutor();

        plugin.getTelemetry(call);

        // Sampling runs off the shared plugin thread.
        verify(call, never()).resolve(any());
        assertEquals(1, queued.size());
        queued.get(0).run();

        JSObject telemetry = resolved();
        assertTrue(telemetry.has("uptimeSeconds"));
        assertTrue(telemetry.has("network"));
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 29)
    public void getHardwareInfo_listsHardwareFormats() throws Exception {
        MediaCodecInfo avc = mock(MediaCodecInfo.class);
        when(avc.getName()).thenReturn("OMX.qcom.video.decoder.avc");
        when(avc.isHardwareAccelerated()).thenReturn(true);
        when(avc.getSupportedTypes()).thenReturn(new String[] { "video/avc" });
        doReturn(new MediaCodecInfo[] { avc }).when(plugin).codecInfos();

        plugin.getHardwareInfo(call);

        assertEquals("H.264", resolved().getJSONArray("videoDecoding").getString(0));
    }

    @Test
    public void getHardwareInfo_resolvesWithoutCodecs() {
        doThrow(new RuntimeException("no codecs")).when(plugin).codecInfos();

        plugin.getHardwareInfo(call);

        assertFalse(resolved().has("videoDecoding"));
    }
}
