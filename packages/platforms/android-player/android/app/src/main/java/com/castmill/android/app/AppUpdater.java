package com.castmill.android.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.URL;
import java.net.URLConnection;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;

/**
 * Updates the player from an update manifest:
 * {@code {"versionCode": 10100, "url": "castmill-player-1.1.0.apk", "sha256": "…"}}.
 * The APK url may be relative to the manifest. A newer APK is downloaded to
 * app-private storage, where other apps cannot replace it, verified, and
 * installed with privileged {@code pm install -r} (see
 * {@link RootTools#installPackage}); the system then kills the player and
 * {@link BootReceiver} starts the new version.
 */
public class AppUpdater {
    private static final String TAG = "AppUpdater";
    private static final int TIMEOUT_MS = 30_000;
    private static final int MAX_MANIFEST_BYTES = 64 * 1024;
    // Far above the player's size; bounds a wrong or endless response so it
    // cannot fill the storage that cached content needs.
    static final long MAX_APK_BYTES = 100L * 1024 * 1024;
    static final String APK_NAME = "castmill-update.apk";

    public static final class Manifest {
        public final long versionCode;
        public final String url;
        public final String sha256;

        Manifest(long versionCode, String url, String sha256) {
            this.versionCode = versionCode;
            this.url = url;
            this.sha256 = sha256;
        }
    }

    public static class UpdateException extends Exception {
        public UpdateException(String message) {
            super(message);
        }
    }

    private final Context context;

    public AppUpdater(Context context) {
        this.context = context;
    }

    /** Installs a newer version, if any. Returns false when already up to date. */
    public boolean update(String manifestUrl) throws UpdateException {
        Manifest manifest;
        try {
            manifest = parseManifest(new String(fetch(manifestUrl), "UTF-8"), manifestUrl);
        } catch (IOException | JSONException e) {
            throw new UpdateException("Unable to read the update manifest: " + e.getMessage());
        }
        long current = currentVersionCode();
        if (manifest.versionCode <= current) {
            Log.i(TAG, "Up to date (" + current + ")");
            return false;
        }

        removeLegacyDownload();
        File apk = new File(downloadDir(), APK_NAME);
        try {
            download(manifest.url, apk);
            String actual = sha256Hex(apk);
            if (!actual.equals(manifest.sha256)) {
                throw new UpdateException("Update checksum mismatch");
            }
            // pm install -r would install another app next to the player.
            if (!context.getPackageName().equals(archivePackageName(apk))) {
                throw new UpdateException("Update is not for this app");
            }
            // A stale manifest may point at the installed APK: reinstalling it
            // would only restart the player.
            if (archiveVersionCode(apk) != manifest.versionCode) {
                throw new UpdateException("Update version does not match the manifest");
            }
            Log.i(TAG, "Installing version " + manifest.versionCode);
            if (!install(apk)) {
                throw new UpdateException("Update installation failed");
            }
            return true;
        } catch (IOException e) {
            throw new UpdateException("Unable to download the update: " + e.getMessage());
        } finally {
            // Only reached when the install failed or was rejected.
            apk.delete();
        }
    }

    /** Parses and validates an update manifest; the APK url resolves against baseUrl. */
    public static Manifest parseManifest(String json, String baseUrl) throws JSONException {
        JSONObject object = new JSONObject(json);
        long versionCode = object.getLong("versionCode");
        String sha256 = object.getString("sha256").toLowerCase(Locale.ROOT);
        if (!sha256.matches("[0-9a-f]{64}")) {
            throw new JSONException("Invalid sha256");
        }
        String url;
        try {
            url = new URL(new URL(baseUrl), object.getString("url")).toString();
        } catch (MalformedURLException e) {
            throw new JSONException("Invalid url");
        }
        if (!url.startsWith("https://") && !url.startsWith("http://")) {
            throw new JSONException("Invalid url");
        }
        return new Manifest(versionCode, url, sha256);
    }

    public static String sha256Hex(File file) throws IOException {
        try (InputStream in = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) digest.update(buffer, 0, read);
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
            return hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    @SuppressWarnings("deprecation")
    long currentVersionCode() {
        try {
            PackageInfo info =
                context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    /** The package name of an APK file, or null if it cannot be read. */
    String archivePackageName(File apk) {
        PackageInfo info = archiveInfo(apk);
        return info == null ? null : info.packageName;
    }

    /** The version code of an APK file, or -1 if it cannot be read. */
    @SuppressWarnings("deprecation")
    long archiveVersionCode(File apk) {
        PackageInfo info = archiveInfo(apk);
        if (info == null) return -1;
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? info.getLongVersionCode()
            : info.versionCode;
    }

    private PackageInfo archiveInfo(File apk) {
        return context.getPackageManager().getPackageArchiveInfo(apk.getAbsolutePath(), 0);
    }

    /** App-private: other apps cannot replace the APK after it is verified. */
    File downloadDir() {
        return context.getCacheDir();
    }

    /**
     * Removes update downloads left behind: installing an update kills the
     * app before it can delete the APK.
     */
    public void removeDownloads() {
        new File(downloadDir(), APK_NAME).delete();
        removeLegacyDownload();
    }

    /** Older versions downloaded to the shared external cache. */
    private void removeLegacyDownload() {
        try {
            File dir = context.getExternalCacheDir();
            if (dir != null) new File(dir, APK_NAME).delete();
        } catch (Exception e) {
            Log.w(TAG, "Unable to remove an old update download", e);
        }
    }

    boolean install(File apk) {
        return RootTools.installPackage(apk.getAbsolutePath());
    }

    byte[] fetch(String url) throws IOException {
        HttpURLConnection connection = open(url);
        try (InputStream in = connection.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
                if (out.size() > MAX_MANIFEST_BYTES) throw new IOException("Manifest too large");
            }
            return out.toByteArray();
        } finally {
            connection.disconnect();
        }
    }

    void download(String url, File dest) throws IOException {
        HttpURLConnection connection = open(url);
        try {
            if (contentLength(connection) > MAX_APK_BYTES) {
                throw new IOException("Update too large");
            }
            try (InputStream in = connection.getInputStream();
                 OutputStream out = new FileOutputStream(dest)) {
                copy(in, out, MAX_APK_BYTES);
            }
        } finally {
            connection.disconnect();
        }
    }

    /** The declared length of a response, or -1 if unknown. */
    static long contentLength(URLConnection connection) {
        try {
            return Long.parseLong(connection.getHeaderField("Content-Length").trim());
        } catch (RuntimeException e) {
            return -1;
        }
    }

    /** Copies at most max bytes; longer input fails before exceeding it. */
    static void copy(InputStream in, OutputStream out, long max) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > max) throw new IOException("Update too large");
            out.write(buffer, 0, read);
        }
    }

    private static HttpURLConnection open(String url) throws IOException {
        URLConnection opened = new URL(url).openConnection();
        // E.g. a file: manifest URL; only HTTP(S) has a status code.
        if (!(opened instanceof HttpURLConnection)) {
            throw new IOException("Unsupported URL scheme");
        }
        HttpURLConnection connection = (HttpURLConnection) opened;
        connection.setConnectTimeout(TIMEOUT_MS);
        connection.setReadTimeout(TIMEOUT_MS);
        connection.setUseCaches(false);
        int status = connection.getResponseCode();
        if (status < 200 || status >= 300) {
            connection.disconnect();
            // No URL in the message: it may carry credentials.
            throw new IOException("HTTP " + status);
        }
        return connection;
    }
}
