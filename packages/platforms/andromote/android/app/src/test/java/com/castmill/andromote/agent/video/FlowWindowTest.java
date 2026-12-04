package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class FlowWindowTest {
  @Test
  public void alwaysAllowsOneFrameEvenIfItIsHuge() {
    FlowWindow w = new FlowWindow();
    assertTrue(w.canSend(0));
    w.onSent(1, (int) FlowWindow.MAX_BYTES * 2, 0);
    assertFalse(w.canSend(0));
    w.onAck(1, 5_000);
    assertTrue(w.canSend(5_000));
    assertEquals(0, w.bytesInFlight());
  }

  @Test
  public void holdsFramesBackOnceTheOldestIsQueuedTooLong() {
    FlowWindow w = new FlowWindow();
    // Base round trip of 200 ms.
    w.onSent(1, 1000, 0);
    w.onAck(1, 200);
    assertEquals(200, w.baseRtt());
    w.onSent(2, 1000, 1000);
    assertTrue(w.canSend(1000 + 200 + FlowWindow.QUEUE_BUDGET_MS - 1));
    assertFalse(w.slow(1000 + 200 + FlowWindow.SLOW_DELAY_MS - 1));
    assertTrue(w.slow(1000 + 200 + FlowWindow.SLOW_DELAY_MS));
    assertFalse(w.canSend(1000 + 200 + FlowWindow.QUEUE_BUDGET_MS));
  }

  @Test
  public void ackCoversEarlierFramesDroppedOnTheWay() {
    FlowWindow w = new FlowWindow();
    w.onSent(10, 100, 0);
    w.onSent(20, 100, 10);
    w.onSent(30, 100, 20);
    w.onAck(20, 100);
    assertEquals(1, w.framesInFlight());
    assertEquals(100, w.bytesInFlight());
    assertEquals(90, w.lastRtt());
    // Stale or unknown acknowledgements change nothing.
    w.onAck(10, 120);
    w.onAck(99, 120);
    assertEquals(1, w.framesInFlight());
  }

  @Test
  public void capsBytesInFlight() {
    FlowWindow w = new FlowWindow();
    w.onSent(1, (int) FlowWindow.MAX_BYTES, 0);
    assertFalse(w.canSend(1));
  }

  @Test
  public void expiresFramesThatAreNeverAcknowledged() {
    FlowWindow w = new FlowWindow();
    w.onSent(1, 100, 0);
    assertFalse(w.canSend(FlowWindow.EXPIRE_MS));
    assertTrue(w.canSend(FlowWindow.EXPIRE_MS + 1));
    assertEquals(0, w.framesInFlight());
  }

  @Test
  public void resetForgetsFramesInFlight() {
    FlowWindow w = new FlowWindow();
    w.onSent(1, 100, 0);
    w.reset();
    assertTrue(w.canSend(5_000));
    assertEquals(0, w.bytesInFlight());
  }

  @Test
  public void baseRoundTripIsAWindowedMinimumThatCannotDriftUnbounded() {
    FlowWindow w = new FlowWindow();
    long t = 0;
    long pts = 0;
    w.onSent(++pts, 10, t);
    w.onAck(pts, t + 100);
    // A standing queue: every sample is much higher than the base.
    for (int i = 0; i < 5; i++) {
      t += FlowWindow.MIN_RTT_WINDOW_MS / 2;
      w.onSent(++pts, 10, t);
      w.onAck(pts, t + 700);
    }
    // The low sample has aged out of both buckets now.
    assertEquals(700, w.baseRtt());
    w.onSent(++pts, 10, t);
    t += 100_000;
    w.onAck(pts, t);
    assertEquals(700, w.baseRtt());
    for (int i = 0; i < 3; i++) {
      w.onSent(++pts, 10, t);
      t += 60_000;
      w.onAck(pts, t);
    }
    assertEquals(FlowWindow.MAX_BASE_RTT_MS, w.baseRtt());
  }
}
