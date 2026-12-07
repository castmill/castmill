package com.castmill.andromote;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Test;

public class StatusReaderTest {
  @Test
  public void stuckSocketReadFallsBackWithinTheDeadline() throws Exception {
    final CountDownLatch release = new CountDownLatch(1);
    Callable<JSONObject> stuck =
        new Callable<JSONObject>() {
          @Override
          public JSONObject call() throws Exception {
            // Like connect() on a squatted socket: ignores interrupts until released.
            while (true) {
              try {
                if (release.await(10, TimeUnit.SECONDS)) break;
              } catch (InterruptedException ignored) {
                // stays stuck like a blocked connect()
              }
            }
            return new JSONObject("{\"pid\":1}");
          }
        };
    Callable<JSONObject> ok =
        new Callable<JSONObject>() {
          @Override
          public JSONObject call() throws Exception {
            return new JSONObject("{\"pid\":2}");
          }
        };

    long start = System.currentTimeMillis();
    assertNull(StatusReader.readWithDeadline(stuck, 200));
    assertTrue(System.currentTimeMillis() - start < 2000);
    // The stuck read is still pending: no second thread, immediate fallback.
    start = System.currentTimeMillis();
    assertNull(StatusReader.readWithDeadline(ok, 2000));
    assertTrue(System.currentTimeMillis() - start < 100);

    release.countDown();
    Thread.sleep(200);
    assertEquals(2, StatusReader.readWithDeadline(ok, 2000).getInt("pid"));
  }
}
