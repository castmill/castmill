package com.castmill.android.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import android.media.MediaCodecInfo;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;

import com.getcapacitor.JSObject;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.util.Arrays;
import java.util.Collections;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class SystemInfoTest {

    @Test
    public void parsesCpuStat() {
        assertArrayEquals(new long[] { 30, 100 },
            SystemInfo.parseCpuStat("cpu  40 0 30 20 10 0 0 0 0 0"));
        assertNull(SystemInfo.parseCpuStat("cpu0 1 2 3 4"));
        assertNull(SystemInfo.parseCpuStat("cpu  1 2"));
        assertNull(SystemInfo.parseCpuStat("cpu  1 x 3 4"));
        assertNull(SystemInfo.parseCpuStat(null));
    }

    @Test
    public void computesCpuUsage() {
        assertEquals(25.0, SystemInfo.cpuUsage(new long[] { 0, 0 }, new long[] { 75, 100 }), 0);
        assertEquals(33.3, SystemInfo.cpuUsage(new long[] { 0, 0 }, new long[] { 2, 3 }), 0);
        assertNull(SystemInfo.cpuUsage(new long[] { 5, 5 }, new long[] { 5, 5 }));
        assertNull(SystemInfo.cpuUsage(null, new long[] { 1, 2 }));
    }

    @Test
    public void parsesLoadAverages() {
        assertArrayEquals(new double[] { 0.5, 1.25, 2 },
            SystemInfo.parseLoadAvg("0.50 1.25 2.00 1/123 4567"), 0);
        assertNull(SystemInfo.parseLoadAvg("0.5"));
        assertNull(SystemInfo.parseLoadAvg("a b c"));
        assertNull(SystemInfo.parseLoadAvg(null));
    }

    @Test
    public void parsesTemperaturesInMillidegreesOrDegrees() {
        assertEquals(45.3, SystemInfo.parseTemperature("45321\n"), 0);
        assertEquals(52.0, SystemInfo.parseTemperature("52"), 0);
        assertNull(SystemInfo.parseTemperature("-273000"));
        assertNull(SystemInfo.parseTemperature("200"));
        assertNull(SystemInfo.parseTemperature("n/a"));
        assertNull(SystemInfo.parseTemperature(null));
    }

    @Test
    public void cleansSsids() {
        assertEquals("Office", SystemInfo.cleanSsid("\"Office\""));
        assertEquals("raw", SystemInfo.cleanSsid("raw"));
        assertNull(SystemInfo.cleanSsid("<unknown ssid>"));
        assertNull(SystemInfo.cleanSsid("\"\""));
        assertNull(SystemInfo.cleanSsid("0x"));
        assertNull(SystemInfo.cleanSsid(null));
    }

    @Test
    @SuppressWarnings("deprecation")
    public void namesNetworkTypes() {
        assertEquals("none", SystemInfo.networkType(null));
        assertEquals("wifi", SystemInfo.networkType(network(ConnectivityManager.TYPE_WIFI, true)));
        assertEquals("ethernet",
            SystemInfo.networkType(network(ConnectivityManager.TYPE_ETHERNET, true)));
        assertEquals("cellular",
            SystemInfo.networkType(network(ConnectivityManager.TYPE_MOBILE, true)));
        assertEquals("unknown",
            SystemInfo.networkType(network(ConnectivityManager.TYPE_BLUETOOTH, true)));
        assertEquals("none", SystemInfo.networkType(network(ConnectivityManager.TYPE_WIFI, false)));
    }

    @SuppressWarnings("deprecation")
    private static NetworkInfo network(int type, boolean connected) {
        NetworkInfo info = mock(NetworkInfo.class);
        when(info.getType()).thenReturn(type);
        when(info.isConnected()).thenReturn(connected);
        return info;
    }

    @Test
    public void formatsInstalledMemory() {
        long gib = 1024L * 1024 * 1024;
        assertEquals("2 GB", SystemInfo.formatGigabytes(gib * 19 / 10));
        assertEquals("1.5 GB", SystemInfo.formatGigabytes(gib * 14 / 10));
        assertEquals("4 GB", SystemInfo.formatGigabytes(gib * 4));
    }

    @Test
    public void parsesCpuNames() {
        assertEquals("Intel(R) Atom(TM)",
            SystemInfo.parseCpuInfo("processor\t: 0\nmodel name\t: Intel(R) Atom(TM)\n"));
        assertEquals("Amlogic S905X",
            SystemInfo.parseCpuInfo("Processor\t: AArch64\nHardware\t: Amlogic S905X\n"));
        assertNull(SystemInfo.parseCpuInfo("processor\t: 0\nHardware\t:\n"));
        assertNull(SystemInfo.parseCpuInfo(null));
    }

    @Test
    public void formatsDisplays() {
        assertEquals("HDMI Screen, 3840 × 2160, 60 Hz",
            SystemInfo.formatDisplay("HDMI Screen", 3840, 2160, 59.94f));
        assertEquals("1920 × 1080", SystemInfo.formatDisplay(null, 1920, 1080, 0));
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 29)
    public void listsHardwareFormatsInOrder() {
        MediaCodecInfo[] codecs = {
            codec("OMX.hw.vp9", false, true, "video/x-vnd.on2.vp9"),
            codec("OMX.hw.avc", false, true, "VIDEO/AVC"),
            codec("c2.android.hevc.decoder", false, false, "video/hevc"),
            codec("OMX.hw.hevc.encoder", true, true, "video/hevc"),
            codec("OMX.hw.other", false, true, "video/x-unknown"),
        };

        assertEquals(Arrays.asList("H.264", "VP9"), SystemInfo.hardwareVideoFormats(codecs));
        assertEquals(Collections.emptyList(), SystemInfo.hardwareVideoFormats(null));
    }

    private static MediaCodecInfo codec(
            String name, boolean encoder, boolean hardware, String mimeType) {
        MediaCodecInfo info = mock(MediaCodecInfo.class);
        when(info.getName()).thenReturn(name);
        when(info.isEncoder()).thenReturn(encoder);
        when(info.isHardwareAccelerated()).thenReturn(hardware);
        when(info.getSupportedTypes()).thenReturn(new String[] { mimeType });
        return info;
    }

    @Test
    @Config(manifest = Config.NONE, sdk = 22)
    public void reportsTelemetryAndHardware() {
        SystemInfo info = new SystemInfo(RuntimeEnvironment.getApplication());

        JSObject telemetry = info.telemetry();
        assertTrue(telemetry.has("uptimeSeconds"));
        assertTrue(telemetry.getJSObject("network").has("type"));

        JSObject hardware = info.hardwareInfo(new MediaCodecInfo[0]);
        assertTrue(hardware.has("display"));
    }
}
