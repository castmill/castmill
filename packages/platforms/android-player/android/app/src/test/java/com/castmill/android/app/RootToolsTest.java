package com.castmill.android.app;

import static org.mockito.Mockito.times;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;

import com.castmill.android.app.root.AdbRoot;
import com.castmill.android.app.root.RootUtils;
import com.castmill.android.app.root.SuRoot;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.mockito.MockedStatic;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE)
public class RootToolsTest {

    @Before
    @After
    public void resetBackend() {
        RootTools.resetPrivileged();
    }

    private static RootUtils.Result ok(String output) {
        return new RootUtils.Result(0, output);
    }

    private static RootUtils.Result failed(String output) {
        return new RootUtils.Result(1, output);
    }

    // ── isRooted ──────────────────────────────────────────────────────────────

    @Test
    public void testIsRooted_returnsFalse_whenNeitherRooted() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::isRooted).thenReturn(false);
            mockedAdb.when(AdbRoot::isRooted).thenReturn(false);

            assertFalse(RootTools.isRooted());
        }
    }

    @Test
    public void testIsRooted_returnsTrue_whenSuRooted() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::isRooted).thenReturn(true);
            mockedAdb.when(AdbRoot::isRooted).thenReturn(false);

            assertTrue(RootTools.isRooted());
        }
    }

    @Test
    public void testIsRooted_returnsTrue_whenAdbRooted() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::isRooted).thenReturn(false);
            mockedAdb.when(AdbRoot::isRooted).thenReturn(true);

            assertTrue(RootTools.isRooted());
        }
    }

    // ── hasRoot ───────────────────────────────────────────────────────────────

    @Test
    public void testHasRoot_returnsTrue_whenSuHasRoot() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);

            assertTrue(RootTools.hasRoot());
        }
    }

    @Test
    public void testHasRoot_returnsFalse_whenSuHasNoRoot() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(false);

            assertFalse(RootTools.hasRoot());
        }
    }

    // ── requestRoot ──────────────────────────────────────────────────────────

    @Test
    public void testRequestRoot_callsSuRequestRoot_whenSuIsRooted() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class)) {
            mockedSu.when(SuRoot::isRooted).thenReturn(true);

            RootTools.requestRoot();

            mockedSu.verify(SuRoot::requestRoot);
        }
    }

    @Test
    public void testRequestRoot_doesNotCallSuRequestRoot_whenSuIsNotRooted() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class)) {
            mockedSu.when(SuRoot::isRooted).thenReturn(false);

            RootTools.requestRoot();

            mockedSu.verify(SuRoot::requestRoot, never());
        }
    }

    // ── execCmd ───────────────────────────────────────────────────────────────

    @Test
    public void testExecCmd_usesSu_whenSuHasRoot() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run("echo hello")).thenReturn(ok("hello\nworld"));

            assertEquals("hello\nworld", RootTools.execCmd("echo hello"));
            mockedAdb.verify(() -> AdbRoot.run(anyString()), never());
        }
    }

    @Test
    public void testExecCmd_usesOnlyAdb_whenAdbPassedDiscovery() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedAdb.when(AdbRoot::canExec).thenReturn(true);
            mockedAdb.when(() -> AdbRoot.run("echo hello")).thenReturn(ok("hello"));

            assertEquals("hello", RootTools.execCmd("echo hello"));
            mockedSu.verify(() -> SuRoot.run(anyString()), never());
        }
    }

    @Test
    public void testExecCmd_returnsNull_withoutPrivileges() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            assertNull(RootTools.execCmd("some cmd"));
            assertFalse(RootTools.execCmdB("some cmd"));
            mockedSu.verify(() -> SuRoot.run(anyString()), never());
            mockedAdb.verify(() -> AdbRoot.run(anyString()), never());
        }
    }

    @Test
    public void testExecCmd_returnsNull_whenTheCommandFails() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(failed("denied"));

            assertNull(RootTools.execCmd("some cmd"));
            assertFalse(RootTools.reboot());
            assertFalse(RootTools.clearDumps());
            assertFalse(RootTools.restartApp());

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(null);
            assertNull(RootTools.execCmd("some cmd"));
        }
    }

    // ── maintenance commands ─────────────────────────────────────────────────

    @Test
    public void testCommands_succeedWithExitStatusZero() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(ok(""));

            assertTrue(RootTools.reboot());
            assertTrue(RootTools.shutdown());
            assertTrue(RootTools.clearDumps());
            assertTrue(RootTools.restartApp());
            mockedSu.verify(() -> SuRoot.run("reboot -p"));
            mockedSu.verify(() -> SuRoot.run(
                    "am start -S -W -n com.castmill.android.app/.MainActivity"));
        }
    }

    // ── files ────────────────────────────────────────────────────────────────

    @Test
    public void testGetLastModified_parsesTheTimestamp() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(ok("1700000000"));
            assertEquals(1700000000L, RootTools.getLastModified("testfile.txt"));

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(ok("not-a-number"));
            assertEquals(0L, RootTools.getLastModified("testfile.txt"));

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(failed(""));
            assertEquals(0L, RootTools.getLastModified("testfile.txt"));
        }
    }

    @Test
    public void testTouchAndDeleteFile_returnTheOutputOrNull() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(ok("result"));
            assertEquals("result", RootTools.touchFile("myfile.txt"));
            assertEquals("result", RootTools.deleteFile("myfile.txt"));

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(failed(""));
            assertNull(RootTools.touchFile("myfile.txt"));
            assertNull(RootTools.deleteFile("myfile.txt"));
        }
    }

    // ── isPrivileged ─────────────────────────────────────────────────────────

    @Test
    public void testIsPrivileged_withSuRoot() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);

            assertTrue(RootTools.isPrivileged());
            mockedAdb.verify(AdbRoot::canExec, never());
        }
    }

    @Test
    public void testIsPrivileged_withAdbShell_checkedOnce() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedAdb.when(AdbRoot::canExec).thenReturn(true);

            assertTrue(RootTools.isPrivileged());
            assertTrue(RootTools.isPrivileged());
            mockedAdb.verify(AdbRoot::canExec, times(1));
        }
    }

    @Test
    public void testIsPrivileged_falseWithoutRootOrAdb() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            assertFalse(RootTools.isPrivileged());
        }
    }

    // ── installPackage ───────────────────────────────────────────────────────

    @Test
    public void testInstallPackage_succeedsOnSuccessOutput() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            mockedSu.when(() -> SuRoot.run("pm install -r \"/cache/a.apk\""))
                .thenReturn(ok("Performing Streamed Install\nSuccess"));

            assertTrue(RootTools.installPackage("/cache/a.apk"));
        }
    }

    @Test
    public void testInstallPackage_failsOnErrorOrNoShell() {
        try (MockedStatic<SuRoot> mockedSu = mockStatic(SuRoot.class);
             MockedStatic<AdbRoot> mockedAdb = mockStatic(AdbRoot.class)) {
            mockedSu.when(SuRoot::hasRoot).thenReturn(true);
            // Old pm versions exit with 0 on failure.
            mockedSu.when(() -> SuRoot.run(anyString()))
                .thenReturn(ok("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]"));
            assertFalse(RootTools.installPackage("/cache/a.apk"));

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(failed("Success"));
            assertFalse(RootTools.installPackage("/cache/a.apk"));

            mockedSu.when(() -> SuRoot.run(anyString())).thenReturn(null);
            assertFalse(RootTools.installPackage("/cache/a.apk"));
        }
    }
}
