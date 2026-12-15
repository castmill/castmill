package com.castmill.andromote.agent.net;

/** Exponential backoff: 1 s, 2 s, 4 s ... capped. */
public final class Backoff {
  private final long initialMs;
  private final long maxMs;
  private int attempts;

  public Backoff(long initialMs, long maxMs) {
    this.initialMs = initialMs;
    this.maxMs = maxMs;
  }

  public long next() {
    long delay = initialMs << Math.min(attempts, 20);
    attempts++;
    return Math.min(delay, maxMs);
  }

  public void reset() {
    attempts = 0;
  }

  public int attempts() {
    return attempts;
  }
}
