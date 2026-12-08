package com.castmill.android.app;

import android.app.ActivityManager;
import android.content.Context;
import android.hardware.display.DisplayManager;
import android.media.MediaCodecInfo;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.StatFs;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileReader;
import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Telemetry and hardware details of the device, in the shape of the
 * Castmill device package's TelemetryData and DeviceInfo. Readings the
 * system does not allow (e.g. /proc/stat on Android 8+) are left out.
 */
public class SystemInfo {
    private static final String TAG = "SystemInfo";
    private static final int MAX_TEMPERATURES = 16;
    private static final long CPU_SAMPLE_MS = 500;

    /** Hardware decoders' MIME types, as the format names the dashboard shows. */
    private static final Map<String, String> VIDEO_FORMATS = new LinkedHashMap<>();

    static {
        VIDEO_FORMATS.put("video/avc", "H.264");
        VIDEO_FORMATS.put("video/hevc", "HEVC");
        VIDEO_FORMATS.put("video/x-vnd.on2.vp8", "VP8");
        VIDEO_FORMATS.put("video/x-vnd.on2.vp9", "VP9");
        VIDEO_FORMATS.put("video/av01", "AV1");
        VIDEO_FORMATS.put("video/mpeg2", "MPEG-2");
        VIDEO_FORMATS.put("video/dolby-vision", "Dolby Vision");
    }

    private final Context context;

    public SystemInfo(Context context) {
        this.context = context;
    }

    // ── Telemetry ────────────────────────────────────────────────────────────

    public JSObject telemetry() {
        JSObject result = new JSObject();
        safely("memory", () -> {
            ActivityManager.MemoryInfo memory = memoryInfo();
            if (memory != null && memory.totalMem > 0) {
                result.put("memory", bytes(memory.totalMem, memory.totalMem - memory.availMem));
            }
        });
        safely("storage", () -> {
            StatFs stat = new StatFs(Environment.getDataDirectory().getPath());
            long total = stat.getTotalBytes();
            if (total > 0) {
                result.put("storage", bytes(total, total - stat.getAvailableBytes()));
            }
        });
        result.put("uptimeSeconds", SystemClock.elapsedRealtime() / 1000);
        safely("cpu", () -> {
            Double usage = cpuUsagePercent();
            if (usage != null) result.put("cpuUsagePercent", usage);
        });
        safely("load", () -> {
            double[] load = parseLoadAvg(readFirstLine("/proc/loadavg"));
            if (load != null) {
                JSObject avg = new JSObject();
                avg.put("one", load[0]);
                avg.put("five", load[1]);
                avg.put("fifteen", load[2]);
                result.put("cpuLoadAvg", avg);
            }
        });
        safely("temperatures", () -> {
            JSArray temperatures = temperatures();
            if (temperatures.length() > 0) result.put("temperatures", temperatures);
        });
        safely("network", () -> result.put("network", network()));
        return result;
    }

    private static JSObject bytes(long total, long used) {
        JSObject o = new JSObject();
        o.put("totalBytes", total);
        o.put("usedBytes", Math.max(0, used));
        return o;
    }

    private ActivityManager.MemoryInfo memoryInfo() {
        ActivityManager am = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
        if (am == null) return null;
        ActivityManager.MemoryInfo info = new ActivityManager.MemoryInfo();
        am.getMemoryInfo(info);
        return info;
    }

    /** CPU usage over a short sample, or null where /proc/stat is not readable. */
    Double cpuUsagePercent() throws IOException, InterruptedException {
        long[] first = parseCpuStat(readFirstLine("/proc/stat"));
        if (first == null) return null;
        Thread.sleep(CPU_SAMPLE_MS);
        long[] second = parseCpuStat(readFirstLine("/proc/stat"));
        return cpuUsage(first, second);
    }

    /** {idle, total} jiffies from the "cpu" line of /proc/stat, or null. */
    public static long[] parseCpuStat(String line) {
        if (line == null || !line.startsWith("cpu ")) return null;
        String[] parts = line.trim().split("\\s+");
        if (parts.length < 5) return null;
        long total = 0;
        long idle = 0;
        try {
            for (int i = 1; i < parts.length; i++) {
                long value = Long.parseLong(parts[i]);
                total += value;
                // idle and iowait
                if (i == 4 || i == 5) idle += value;
            }
        } catch (NumberFormatException e) {
            return null;
        }
        return new long[] { idle, total };
    }

    /** Busy percentage between two /proc/stat samples, rounded to 0.1. */
    public static Double cpuUsage(long[] first, long[] second) {
        if (first == null || second == null) return null;
        long total = second[1] - first[1];
        long idle = second[0] - first[0];
        if (total <= 0) return null;
        double percent = 100.0 * (total - idle) / total;
        percent = Math.max(0, Math.min(100, percent));
        return Math.round(percent * 10) / 10.0;
    }

    /** The 1, 5 and 15 minute load averages from /proc/loadavg, or null. */
    public static double[] parseLoadAvg(String line) {
        if (line == null) return null;
        String[] parts = line.trim().split("\\s+");
        if (parts.length < 3) return null;
        try {
            return new double[] {
                Double.parseDouble(parts[0]),
                Double.parseDouble(parts[1]),
                Double.parseDouble(parts[2]),
            };
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /**
     * A thermal zone reading in °C. Kernels report millidegrees (most) or
     * degrees; implausible values (missing sensors) give null.
     */
    public static Double parseTemperature(String raw) {
        if (raw == null) return null;
        double value;
        try {
            value = Double.parseDouble(raw.trim());
        } catch (NumberFormatException e) {
            return null;
        }
        if (Math.abs(value) >= 1000) value /= 1000.0;
        if (value <= -40 || value >= 150) return null;
        return Math.round(value * 10) / 10.0;
    }

    private JSArray temperatures() {
        JSArray result = new JSArray();
        File[] zones = new File("/sys/class/thermal").listFiles(
            (dir, name) -> name.startsWith("thermal_zone"));
        if (zones == null) return result;
        List<File> sorted = new ArrayList<>();
        Collections.addAll(sorted, zones);
        Collections.sort(sorted);
        for (File zone : sorted) {
            if (result.length() >= MAX_TEMPERATURES) break;
            try {
                Double celsius = parseTemperature(readFirstLine(new File(zone, "temp").getPath()));
                if (celsius == null) continue;
                String label = readFirstLine(new File(zone, "type").getPath());
                JSObject reading = new JSObject();
                reading.put("label", label == null || label.isEmpty() ? zone.getName() : label.trim());
                reading.put("celsius", celsius);
                result.put(reading);
            } catch (IOException ignored) {
                // Unreadable zone (SELinux): skip it.
            }
        }
        return result;
    }

    @SuppressWarnings("deprecation")
    private JSObject network() {
        JSObject network = new JSObject();
        ConnectivityManager cm =
            (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkInfo active = cm == null ? null : cm.getActiveNetworkInfo();
        network.put("type", networkType(active));
        String ip = ipAddress();
        if (ip != null) network.put("ipAddress", ip);
        if (active != null && active.getType() == ConnectivityManager.TYPE_WIFI) {
            WifiManager wifi = (WifiManager) context.getApplicationContext()
                .getSystemService(Context.WIFI_SERVICE);
            WifiInfo info = wifi == null ? null : wifi.getConnectionInfo();
            if (info != null) {
                network.put("wifiSignalStrengthPercent",
                    WifiManager.calculateSignalLevel(info.getRssi(), 101));
                String ssid = cleanSsid(info.getSSID());
                if (ssid != null) network.put("ssid", ssid);
            }
        }
        return network;
    }

    @SuppressWarnings("deprecation")
    static String networkType(NetworkInfo active) {
        if (active == null || !active.isConnected()) return "none";
        switch (active.getType()) {
            case ConnectivityManager.TYPE_WIFI: return "wifi";
            case ConnectivityManager.TYPE_ETHERNET: return "ethernet";
            case ConnectivityManager.TYPE_MOBILE: return "cellular";
            default: return "unknown";
        }
    }

    /** The SSID without quotes; null when Android hides it (no location permission). */
    public static String cleanSsid(String ssid) {
        if (ssid == null) return null;
        String s = ssid;
        if (s.length() >= 2 && s.startsWith("\"") && s.endsWith("\"")) {
            s = s.substring(1, s.length() - 1);
        }
        if (s.isEmpty() || s.equals("<unknown ssid>") || s.equals("0x")) return null;
        return s;
    }

    private static String ipAddress() {
        try {
            for (NetworkInterface iface : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!iface.isUp() || iface.isLoopback()) continue;
                for (InetAddress address : Collections.list(iface.getInetAddresses())) {
                    if (address instanceof Inet4Address && !address.isLoopbackAddress()) {
                        return address.getHostAddress();
                    }
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "No IP address: " + e.getMessage());
        }
        return null;
    }

    // ── Hardware details ─────────────────────────────────────────────────────

    /** cpu, memory, display and videoDecoding of DeviceInfo. */
    public JSObject hardwareInfo(MediaCodecInfo[] codecs) {
        JSObject result = new JSObject();
        safely("cpu", () -> {
            String cpu = cpuName();
            int cores = Runtime.getRuntime().availableProcessors();
            if (cpu != null) {
                result.put("cpu", cores > 0
                    ? String.format(Locale.ROOT, "%s (%d cores)", cpu, cores)
                    : cpu);
            }
        });
        safely("memory", () -> {
            ActivityManager.MemoryInfo memory = memoryInfo();
            if (memory != null && memory.totalMem > 0) {
                result.put("memory", formatGigabytes(memory.totalMem));
            }
        });
        safely("display", () -> {
            String display = display();
            if (display != null) result.put("display", display);
        });
        safely("videoDecoding", () -> {
            List<String> formats = hardwareVideoFormats(codecs);
            if (!formats.isEmpty()) result.put("videoDecoding", new JSArray(formats));
        });
        return result;
    }

    /** E.g. 2 GB, 3.5 GB (installed RAM is slightly below the nominal size). */
    public static String formatGigabytes(long bytes) {
        double gb = bytes / (1024.0 * 1024 * 1024);
        double rounded = Math.ceil(gb * 2) / 2;
        return rounded == Math.floor(rounded)
            ? String.format(Locale.ROOT, "%d GB", (long) rounded)
            : String.format(Locale.ROOT, "%.1f GB", rounded);
    }

    private String cpuName() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && !Build.UNKNOWN.equals(Build.SOC_MODEL)) {
            return (Build.SOC_MANUFACTURER + " " + Build.SOC_MODEL).trim();
        }
        try {
            String name = parseCpuInfo(readAll("/proc/cpuinfo"));
            if (name != null) return name;
        } catch (IOException ignored) {
            // Not readable: fall back to the board name.
        }
        return Build.HARDWARE == null || Build.HARDWARE.isEmpty() ? null : Build.HARDWARE;
    }

    /** The CPU name from /proc/cpuinfo: "model name" (x86) or "Hardware" (ARM). */
    public static String parseCpuInfo(String cpuinfo) {
        if (cpuinfo == null) return null;
        String hardware = null;
        for (String line : cpuinfo.split("\n")) {
            int colon = line.indexOf(':');
            if (colon < 0) continue;
            String key = line.substring(0, colon).trim();
            String value = line.substring(colon + 1).trim();
            if (value.isEmpty()) continue;
            if (key.equals("model name")) return value;
            if (key.equals("Hardware") && hardware == null) hardware = value;
        }
        return hardware;
    }

    private String display() {
        DisplayManager displays =
            (DisplayManager) context.getSystemService(Context.DISPLAY_SERVICE);
        if (displays == null) return null;
        Display display = displays.getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) return null;
        int width;
        int height;
        float refresh;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Display.Mode mode = display.getMode();
            width = mode.getPhysicalWidth();
            height = mode.getPhysicalHeight();
            refresh = mode.getRefreshRate();
        } else {
            DisplayMetrics metrics = new DisplayMetrics();
            display.getRealMetrics(metrics);
            width = metrics.widthPixels;
            height = metrics.heightPixels;
            refresh = display.getRefreshRate();
        }
        return formatDisplay(display.getName(), width, height, refresh);
    }

    /** E.g. "HDMI Screen, 3840 × 2160, 60 Hz", like the other players. */
    public static String formatDisplay(String name, int width, int height, float refreshRate) {
        StringBuilder out = new StringBuilder();
        if (name != null && !name.isEmpty()) out.append(name).append(", ");
        out.append(width).append(" × ").append(height);
        if (refreshRate > 0) out.append(", ").append(Math.round(refreshRate)).append(" Hz");
        return out.toString();
    }

    /** Formats with a hardware decoder, e.g. [H.264, HEVC], in a fixed order. */
    public static List<String> hardwareVideoFormats(MediaCodecInfo[] codecs) {
        Set<String> mimeTypes = new LinkedHashSet<>();
        if (codecs != null) {
            for (MediaCodecInfo info : codecs) {
                if (info.isEncoder() || CastmillPlugin.isSoftwareCodec(info)) continue;
                for (String type : info.getSupportedTypes()) {
                    mimeTypes.add(type.toLowerCase(Locale.ROOT));
                }
            }
        }
        List<String> formats = new ArrayList<>();
        for (Map.Entry<String, String> format : VIDEO_FORMATS.entrySet()) {
            if (mimeTypes.contains(format.getKey())) formats.add(format.getValue());
        }
        return formats;
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    private interface Reading {
        void read() throws Exception;
    }

    /** One failing reading must not drop the others. */
    private static void safely(String name, Reading reading) {
        try {
            reading.read();
        } catch (Exception e) {
            Log.d(TAG, "Unable to read " + name + ": " + e.getMessage());
        }
    }

    static String readFirstLine(String path) throws IOException {
        try (BufferedReader reader = new BufferedReader(new FileReader(path))) {
            return reader.readLine();
        }
    }

    private static String readAll(String path) throws IOException {
        StringBuilder out = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new FileReader(path))) {
            String line;
            while ((line = reader.readLine()) != null) out.append(line).append('\n');
        }
        return out.toString();
    }
}
