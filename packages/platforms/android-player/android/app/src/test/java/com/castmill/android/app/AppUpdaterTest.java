package com.castmill.android.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;

import org.json.JSONException;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class AppUpdaterTest {
    private static final String MANIFEST_URL = "https://updates.example.com/android/latest.json";
    // sha256("apk")
    private static final String APK_SHA =
        "8a1e1b5ba7b48ee3f5d2b2a6f64ec4e1b0d4e1c6d4e0dcd7f7d6b1d77b5bd0d7";

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private AppUpdater updater;
    private String apkSha;

    @Before
    public void setUp() throws Exception {
        updater = spy(new AppUpdater(RuntimeEnvironment.getApplication()));
        doReturn(folder.getRoot()).when(updater).downloadDir();
        doReturn(100L).when(updater).currentVersionCode();
        doReturn(RuntimeEnvironment.getApplication().getPackageName())
            .when(updater).archivePackageName(any(File.class));
        doReturn(101L).when(updater).archiveVersionCode(any(File.class));
        doAnswer(invocation -> {
            write(invocation.getArgument(1), "apk");
            return null;
        }).when(updater).download(anyString(), any(File.class));
        File sample = folder.newFile("sample");
        write(sample, "apk");
        apkSha = AppUpdater.sha256Hex(sample);
    }

    private static void write(File file, String content) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    private void serveManifest(long versionCode, String sha) throws IOException {
        String json = "{\"versionCode\":" + versionCode
            + ",\"url\":\"castmill-player.apk\",\"sha256\":\"" + sha + "\"}";
        doReturn(json.getBytes(StandardCharsets.UTF_8)).when(updater).fetch(MANIFEST_URL);
    }

    @Test
    public void removesLeftoverDownloads() throws IOException {
        File leftover = folder.newFile(AppUpdater.APK_NAME);
        updater.removeDownloads();
        assertFalse(leftover.exists());
    }

    @Test
    public void hashesFiles() {
        assertEquals(64, apkSha.length());
        assertTrue(apkSha.matches("[0-9a-f]+"));
    }

    @Test
    public void parsesManifestsWithRelativeUrls() throws JSONException {
        AppUpdater.Manifest manifest = AppUpdater.parseManifest(
            "{\"versionCode\":10203,\"url\":\"player.apk\",\"sha256\":\"" + APK_SHA.toUpperCase() + "\"}",
            MANIFEST_URL);

        assertEquals(10203, manifest.versionCode);
        assertEquals("https://updates.example.com/android/player.apk", manifest.url);
        assertEquals(APK_SHA, manifest.sha256);
    }

    @Test
    public void rejectsInvalidManifests() {
        assertThrows(JSONException.class, () -> AppUpdater.parseManifest("{}", MANIFEST_URL));
        assertThrows(JSONException.class, () -> AppUpdater.parseManifest(
            "{\"versionCode\":1,\"url\":\"a.apk\",\"sha256\":\"abc\"}", MANIFEST_URL));
        assertThrows(JSONException.class, () -> AppUpdater.parseManifest(
            "{\"versionCode\":1,\"url\":\"file:///sdcard/a.apk\",\"sha256\":\"" + APK_SHA + "\"}",
            MANIFEST_URL));
        assertThrows(JSONException.class, () -> AppUpdater.parseManifest(
            "{\"versionCode\":1,\"url\":\"a.apk\",\"sha256\":\"" + APK_SHA + "\"}", "not a url"));
    }

    @Test
    public void doesNothingWhenUpToDate() throws Exception {
        serveManifest(100, apkSha);

        assertFalse(updater.update(MANIFEST_URL));

        verify(updater, never()).download(anyString(), any(File.class));
    }

    @Test
    public void installsAVerifiedNewerVersion() throws Exception {
        serveManifest(101, apkSha);
        doReturn(true).when(updater).install(any(File.class));

        assertTrue(updater.update(MANIFEST_URL));

        verify(updater).download(
            "https://updates.example.com/android/castmill-player.apk",
            new File(folder.getRoot(), AppUpdater.APK_NAME));
        verify(updater).install(new File(folder.getRoot(), AppUpdater.APK_NAME));
    }

    @Test
    public void refusesAnApkWithTheWrongChecksum() throws Exception {
        serveManifest(101, APK_SHA.replace('8', '9'));

        AppUpdater.UpdateException error =
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL));

        assertEquals("Update checksum mismatch", error.getMessage());
        verify(updater, never()).install(any(File.class));
        assertFalse(new File(folder.getRoot(), AppUpdater.APK_NAME).exists());
    }

    @Test
    public void refusesAnApkOfAnotherApp() throws Exception {
        serveManifest(101, apkSha);
        doReturn("com.example.other").when(updater).archivePackageName(any(File.class));

        AppUpdater.UpdateException error =
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL));

        assertEquals("Update is not for this app", error.getMessage());
        verify(updater, never()).install(any(File.class));
    }

    @Test
    public void refusesAnApkWhoseVersionDiffersFromTheManifest() throws Exception {
        // A stale manifest pointing at the installed APK.
        serveManifest(101, apkSha);
        doReturn(100L).when(updater).archiveVersionCode(any(File.class));

        AppUpdater.UpdateException error =
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL));

        assertEquals("Update version does not match the manifest", error.getMessage());
        verify(updater, never()).install(any(File.class));
        assertFalse(new File(folder.getRoot(), AppUpdater.APK_NAME).exists());
    }

    @Test
    public void limitsTheDownloadSize() throws Exception {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        AppUpdater.copy(new java.io.ByteArrayInputStream(new byte[10]), out, 10);
        assertEquals(10, out.size());

        java.io.ByteArrayOutputStream bounded = new java.io.ByteArrayOutputStream();
        IOException error = assertThrows(IOException.class, () -> AppUpdater.copy(
            new java.io.ByteArrayInputStream(new byte[11]), bounded, 10));
        assertEquals("Update too large", error.getMessage());
        assertEquals(0, bounded.size());
    }

    @Test
    public void readsTheDeclaredLength() throws Exception {
        java.net.URLConnection declared = org.mockito.Mockito.mock(java.net.URLConnection.class);
        doReturn(" 2048 ").when(declared).getHeaderField("Content-Length");
        assertEquals(2048L, AppUpdater.contentLength(declared));

        java.net.URLConnection unknown = org.mockito.Mockito.mock(java.net.URLConnection.class);
        assertEquals(-1L, AppUpdater.contentLength(unknown));
    }

    @Test
    public void reportsFailedInstallsAndDownloads() throws Exception {
        serveManifest(101, apkSha);
        doReturn(false).when(updater).install(any(File.class));
        assertEquals("Update installation failed",
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL))
                .getMessage());

        doThrow(new IOException("HTTP 404")).when(updater).download(anyString(), any(File.class));
        assertEquals("Unable to download the update: HTTP 404",
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL))
                .getMessage());
    }

    @Test
    public void reportsUnreadableManifests() throws Exception {
        doThrow(new IOException("HTTP 500")).when(updater).fetch(MANIFEST_URL);

        assertEquals("Unable to read the update manifest: HTTP 500",
            assertThrows(AppUpdater.UpdateException.class, () -> updater.update(MANIFEST_URL))
                .getMessage());
    }

    @Test
    public void downloadsIntoTheAppCache() {
        AppUpdater real = new AppUpdater(RuntimeEnvironment.getApplication());
        // App-private: other apps cannot replace a verified APK.
        assertEquals(RuntimeEnvironment.getApplication().getCacheDir(), real.downloadDir());
        assertTrue(real.downloadDir().exists());
        assertTrue(real.currentVersionCode() >= 0);
        assertEquals(null, real.archivePackageName(new File(folder.getRoot(), "missing.apk")));
        assertEquals(-1L, real.archiveVersionCode(new File(folder.getRoot(), "missing.apk")));
    }

    @Test
    public void rejectsManifestUrlsThatAreNotHttp() throws Exception {
        AppUpdater real = new AppUpdater(RuntimeEnvironment.getApplication());
        File manifest = folder.newFile("latest.json");

        AppUpdater.UpdateException error = assertThrows(AppUpdater.UpdateException.class,
            () -> real.update(manifest.toURI().toString()));
        assertEquals("Unable to read the update manifest: Unsupported URL scheme",
            error.getMessage());
    }
}
