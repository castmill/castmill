package com.castmill.andromote.agent.video;

import java.util.ArrayDeque;

/**
 * End-to-end flow control for video. The viewer acknowledges every frame it receives (the relay
 * acknowledges frames it drops), so the frames in flight cover every buffer between the encoder and
 * the browser: OkHttp's queue, both TCP connections, proxies and the relay.
 *
 * <p>New frames are only sent while the oldest unacknowledged frame is younger than the base round
 * trip plus a small queueing budget. This bounds lag to about a second on any link speed (one frame
 * is always allowed so a large key frame still gets through on a very slow link).
 */
public final class FlowWindow {
  /** Queueing delay allowed on top of the base round trip before frames are held back. */
  static final long QUEUE_BUDGET_MS = 500;
  /** Queueing delay at which the bitrate is lowered, before frames have to be dropped. */
  static final long SLOW_DELAY_MS = 250;
  /**
   * Delay with less than this much of the current bitrate in flight is not caused by our data
   * (e.g. WiFi power save holding packets), so lowering the bitrate would not help.
   */
  static final long SLOW_MIN_DATA_MS = 100;
  /** Lower bound for the in-flight data that can count as queueing (one full packet). */
  static final long SLOW_MIN_BYTES = 1500;
  /**
   * Queueing must persist this long to count: WiFi links stall for up to ~0.8 s now and then
   * (power save, retransmissions) without any lack of capacity. Real congestion keeps the delay up.
   */
  static final long SLOW_PERSIST_MS = 1_000;
  /** Hard cap on unacknowledged video bytes. */
  static final long MAX_BYTES = 1024L * 1024;
  /** Frames unacknowledged for this long are presumed lost (no viewer, reconnect). */
  static final long EXPIRE_MS = 10_000;
  /** The base round trip is the minimum observed over the last one or two such windows. */
  static final long MIN_RTT_WINDOW_MS = 10_000;
  /**
   * Upper bound for the base round trip, so a standing queue or a large first key frame on a slow
   * link cannot inflate it (which would allow seconds of queueing).
   */
  static final long MAX_BASE_RTT_MS = 1_000;

  private static final class Entry {
    final long pts;
    final int bytes;
    final long sentAt;

    Entry(long pts, int bytes, long sentAt) {
      this.pts = pts;
      this.bytes = bytes;
      this.sentAt = sentAt;
    }
  }

  private final ArrayDeque<Entry> inFlight = new ArrayDeque<>();
  private long bytes;
  // Windowed minimum: the previous and the current bucket.
  private long prevMin = -1;
  private long curMin = -1;
  private long bucketStart = Long.MIN_VALUE;
  private long lastRtt = -1;
  private long slowSince = -1;

  public synchronized void onSent(long pts, int size, long now) {
    inFlight.addLast(new Entry(pts, size, now));
    bytes += size;
  }

  /** Acknowledges {@code pts} and everything sent before it. Unknown values are ignored. */
  public synchronized void onAck(long pts, long now) {
    boolean known = false;
    for (Entry e : inFlight) {
      if (e.pts == pts) {
        known = true;
        break;
      }
    }
    if (!known) return;
    while (!inFlight.isEmpty()) {
      Entry e = inFlight.removeFirst();
      bytes -= e.bytes;
      if (e.pts == pts) {
        sample(now - e.sentAt, now);
        return;
      }
    }
  }

  /** Forgets all frames in flight (viewer changed). */
  public synchronized void reset() {
    inFlight.clear();
    bytes = 0;
    slowSince = -1;
  }

  /** True if a new frame may be sent now. */
  public synchronized boolean canSend(long now) {
    expire(now);
    if (inFlight.isEmpty()) return true;
    return bytes < MAX_BYTES && oldestAge(now) - baseRtt() < QUEUE_BUDGET_MS;
  }

  /**
   * True if frames have kept queueing up for {@link #SLOW_PERSIST_MS} at {@code bitrate} bits/s:
   * time to lower the bitrate. Must be polled regularly, as it tracks how long the delay lasted.
   */
  public synchronized boolean slow(long now, int bitrate) {
    expire(now);
    long minBytes = Math.max(SLOW_MIN_BYTES, (long) bitrate / 8 * SLOW_MIN_DATA_MS / 1000);
    boolean queueing =
        bytes >= minBytes && !inFlight.isEmpty() && oldestAge(now) - baseRtt() >= SLOW_DELAY_MS;
    if (!queueing) {
      slowSince = -1;
      return false;
    }
    if (slowSince < 0) slowSince = now;
    return now - slowSince >= SLOW_PERSIST_MS;
  }

  public synchronized int framesInFlight() {
    return inFlight.size();
  }

  public synchronized long bytesInFlight() {
    return bytes;
  }

  /** Latest acknowledged round trip in ms, or -1. */
  public synchronized long lastRtt() {
    return lastRtt;
  }

  private void sample(long rtt, long now) {
    lastRtt = Math.max(0, rtt);
    if (bucketStart == Long.MIN_VALUE || now - bucketStart >= MIN_RTT_WINDOW_MS) {
      prevMin = curMin;
      curMin = -1;
      bucketStart = now;
    }
    if (curMin < 0 || lastRtt < curMin) curMin = lastRtt;
  }

  /** Base round trip in ms (0 until the first acknowledgement). */
  synchronized long baseRtt() {
    long min = curMin;
    if (prevMin >= 0 && (min < 0 || prevMin < min)) min = prevMin;
    return Math.min(MAX_BASE_RTT_MS, Math.max(0, min));
  }

  private long oldestAge(long now) {
    return now - inFlight.peekFirst().sentAt;
  }

  private void expire(long now) {
    while (!inFlight.isEmpty() && now - inFlight.peekFirst().sentAt > EXPIRE_MS) {
      bytes -= inFlight.removeFirst().bytes;
    }
  }
}
