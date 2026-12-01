package com.getcapacitor.myapp;

import static org.mockito.Mockito.*;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.media.MediaCodecInfo;
import android.view.Display;

import androidx.appcompat.app.AppCompatActivity;

import com.castmill.android.app.CastmillPlugin;
import com.castmill.android.app.RecoveryTools;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.MockedStatic;
import org.mockito.MockitoAnnotations;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest=Config.NONE)
public class CastmillPluginTest {

    @Mock
    private PluginCall mockCall;

    @Mock
    private AppCompatActivity mockActivity;  // Updated to AppCompatActivity

    @Mock
    private Context mockContext;

    @Mock
    private Bridge mockBridge;  // Mock the Bridge

    private CastmillPlugin plugin;

    @Before
    public void setUp() {
        // Initialize mocks
        MockitoAnnotations.initMocks(this);

        // Initialize the plugin and mock context/activity
        plugin = spy(new CastmillPlugin());

        // Use doReturn to mock the getActivity method and return AppCompatActivity
        doReturn(mockActivity).when(plugin).getActivity();
        when(mockActivity.getApplicationContext()).thenReturn(mockContext);

        // Set the mocked bridge
        doReturn(mockContext).when(mockBridge).getContext();  // Mock getContext() on the bridge
        plugin.setBridge(mockBridge);  // Set the mocked bridge in the plugin
    }

    @Test
    public void testRestart_Success() {
        // Mock the static method RecoveryTools.restart() to return true
        try (MockedStatic<RecoveryTools> mockedRecoveryTools = mockStatic(RecoveryTools.class)) {
            mockedRecoveryTools.when(RecoveryTools::restart).thenReturn(true);

            plugin.restart(mockCall);

            verify(mockCall).resolve();
            verify(mockCall, never()).reject(anyString());
        }
    }

    @Test
    public void testRestart_Failure() {
        // Mock the static method RecoveryTools.restart() to return false
        try (MockedStatic<RecoveryTools> mockedRecoveryTools = mockStatic(RecoveryTools.class)) {
            mockedRecoveryTools.when(RecoveryTools::restart).thenReturn(false);

            plugin.restart(mockCall);

            verify(mockCall).reject("Restart failed");
            verify(mockCall, never()).resolve();
        }
    }

    @Test
    public void testReboot_Success() {
        // Mock the static method RecoveryTools.reboot() to return true
        try (MockedStatic<RecoveryTools> mockedRecoveryTools = mockStatic(RecoveryTools.class)) {
            mockedRecoveryTools.when(RecoveryTools::reboot).thenReturn(true);

            plugin.reboot(mockCall);

            verify(mockCall).resolve();
            verify(mockCall, never()).reject(anyString());
        }
    }

    @Test
    public void testReboot_Failure() {
        // Mock the static method RecoveryTools.reboot() to return false
        try (MockedStatic<RecoveryTools> mockedRecoveryTools = mockStatic(RecoveryTools.class)) {
            mockedRecoveryTools.when(RecoveryTools::reboot).thenReturn(false);

            plugin.reboot(mockCall);

            verify(mockCall).reject("Reboot failed");
            verify(mockCall, never()).resolve();
        }
    }

    @Test
    public void testQuit() {
        // Test quit method behavior
        plugin.quit(mockCall);

        verify(mockCall).resolve();
        verify(mockActivity).finishAffinity();  // Verify the app is closed properly
    }

    @Test
    public void testGetHardwareCapabilities_ReportsDisplays() {
        DisplayManager displays = mock(DisplayManager.class);
        when(displays.getDisplays())
            .thenReturn(new Display[] { mock(Display.class), mock(Display.class) });
        when(mockContext.getSystemService(Context.DISPLAY_SERVICE)).thenReturn(displays);

        plugin.getHardwareCapabilities(mockCall);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(mockCall).resolve(result.capture());
        assertEquals(2, result.getValue().getInteger("display_outputs").intValue());
        // Robolectric has no hardware video decoders: the count stays unknown.
        assertFalse(result.getValue().has("max_videos"));
    }

    @Test
    public void testGetHardwareCapabilities_ResolvesWhenUnknown() {
        when(mockContext.getSystemService(Context.DISPLAY_SERVICE)).thenReturn(null);

        plugin.getHardwareCapabilities(mockCall);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(mockCall).resolve(result.capture());
        assertFalse(result.getValue().has("display_outputs"));
    }

    @Test
    public void testIsSoftwareCodecName_RecognizesVendorSoftwareDecoders() {
        assertTrue(CastmillPlugin.isSoftwareCodecName("OMX.google.h264.decoder"));
        assertTrue(CastmillPlugin.isSoftwareCodecName("c2.android.avc.decoder"));
        assertTrue(CastmillPlugin.isSoftwareCodecName("OMX.SEC.avc.sw.dec"));
        assertTrue(CastmillPlugin.isSoftwareCodecName("OMX.ffmpeg.h264.decoder"));
        assertTrue(CastmillPlugin.isSoftwareCodecName("OMX.qcom.video.decoder.hevcswvdec"));
        assertTrue(CastmillPlugin.isSoftwareCodecName("AVCDecoder"));

        assertFalse(CastmillPlugin.isSoftwareCodecName("OMX.qcom.video.decoder.avc"));
        assertFalse(CastmillPlugin.isSoftwareCodecName("OMX.Exynos.avc.dec"));
        assertFalse(CastmillPlugin.isSoftwareCodecName("OMX.SEC.avc.dec"));
        assertFalse(CastmillPlugin.isSoftwareCodecName("c2.qti.avc.decoder"));
        assertFalse(CastmillPlugin.isSoftwareCodecName("arc.c2.avc.decoder"));
    }

    // A codec named name, for mimeType, supporting instances at once.
    private static MediaCodecInfo codec(
            String name, boolean encoder, boolean hardware, String mimeType, int instances) {
        MediaCodecInfo info = mock(MediaCodecInfo.class);
        MediaCodecInfo.CodecCapabilities capabilities =
            mock(MediaCodecInfo.CodecCapabilities.class);
        when(info.getName()).thenReturn(name);
        when(info.isEncoder()).thenReturn(encoder);
        when(info.isHardwareAccelerated()).thenReturn(hardware);
        when(info.getSupportedTypes()).thenReturn(new String[] { mimeType });
        when(info.getCapabilitiesForType(mimeType)).thenReturn(capabilities);
        when(capabilities.getMaxSupportedInstances()).thenReturn(instances);
        return info;
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 29)
    public void testMaxHardwareDecoderInstances_UsesHardwareH264Decoders() {
        MediaCodecInfo[] codecs = new MediaCodecInfo[] {
            codec("OMX.qcom.video.decoder.avc", false, true, "video/avc", 8),
            codec("OMX.Exynos.avc.dec", false, true, "video/avc", 12),
            // Not counted: encoders, software decoders and other formats.
            codec("OMX.qcom.video.encoder.avc", true, true, "video/avc", 32),
            codec("c2.android.avc.decoder", false, false, "video/avc", 32),
            codec("OMX.qcom.video.decoder.hevc", false, true, "video/hevc", 32),
        };

        assertEquals(12, CastmillPlugin.maxHardwareDecoderInstances(codecs, "video/avc"));
        assertEquals(0, CastmillPlugin.maxHardwareDecoderInstances(
            new MediaCodecInfo[] { codecs[2], codecs[3] }, "video/avc"));
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 29)
    public void testGetHardwareCapabilities_CapsMaxVideos() {
        when(mockContext.getSystemService(Context.DISPLAY_SERVICE)).thenReturn(null);
        doReturn(new MediaCodecInfo[] {
            codec("OMX.qcom.video.decoder.avc", false, true, "video/avc", 100),
        }).when(plugin).codecInfos();

        plugin.getHardwareCapabilities(mockCall);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(mockCall).resolve(result.capture());
        assertEquals(64, result.getValue().getInteger("max_videos").intValue());
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 22)
    public void testGetHardwareCapabilities_VideosUnknownBeforeAndroid6() {
        when(mockContext.getSystemService(Context.DISPLAY_SERVICE)).thenReturn(null);

        plugin.getHardwareCapabilities(mockCall);

        ArgumentCaptor<JSObject> result = ArgumentCaptor.forClass(JSObject.class);
        verify(mockCall).resolve(result.capture());
        assertFalse(result.getValue().has("max_videos"));
        verify(plugin, never()).codecInfos();
    }
}
