package com.castmill.android.app.root;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class AdbRootTest {

    @Test
    public void parseResult_readsTheExitStatusPrintedByTheShell() {
        RootUtils.Result result = AdbRoot.parseResult("Failure [INSTALL_FAILED]\ncastmill-exit:1\n");

        assertEquals(1, result.exitCode);
        assertEquals("Failure [INSTALL_FAILED]", result.output);
    }

    @Test
    public void parseResult_failsWithoutTheExitStatus() {
        assertEquals(-1, AdbRoot.parseResult("error: closed").exitCode);
        assertNull(AdbRoot.parseResult(null));
    }

    @Test
    public void isDisconnected_recognizesOldAndNewAdbErrors() {
        assertTrue(AdbRoot.isDisconnected("error: device not found"));
        assertTrue(AdbRoot.isDisconnected("error: no devices/emulators found"));
        assertFalse(AdbRoot.isDisconnected("uid=2000(shell)"));
        assertFalse(AdbRoot.isDisconnected(null));
    }
}
