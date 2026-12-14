package com.castmill.android.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import com.getcapacitor.BridgeWebChromeClient;

import org.junit.Test;

/**
 * Plain JVM test: a Robolectric lifecycle test of a Capacitor BridgeActivity
 * would need the merged app resources (AppCompat theme), which make
 * Robolectric 4.8 use the manifest's targetSdk 34 that it does not support.
 */
public class MainActivityTest {

    /**
     * Each BridgeWebChromeClient registers activity result launchers that are
     * only released when the activity is destroyed, which a single task
     * signage player never is. Installing one on every start (screen off and
     * on) leaked one client per cycle, so it is installed once, in onCreate.
     */
    @Test
    public void doesNotInstallTheVideoPosterClientOnEveryStart() {
        for (String repeated : new String[] { "onStart", "onRestart" }) {
            try {
                MainActivity.class.getDeclaredMethod(repeated);
                fail("MainActivity must not override " + repeated);
            } catch (NoSuchMethodException expected) {
                // Not overridden: nothing runs per start.
            }
        }
    }

    @Test
    public void createsTheVideoPosterClientInOneHelper() throws Exception {
        assertEquals(
            BridgeWebChromeClient.class,
            MainActivity.class.getDeclaredMethod("createVideoPosterClient").getReturnType());
    }
}
