package com.castmill.andromote.agent.video;

/**
 * H.264 encoder failure policy. Some hardware encoders (Intel MFX on Android 5.1) abort the next
 * encode after a runtime parameter change ({@code MediaCodec.setParameters}). A failure shortly
 * after such a change marks runtime changes as unsafe; bitrate changes and key frame requests
 * are then applied by restarting the encoder, rate-limited. Encoders that have produced frames
 * are retried a few times before the stream falls back to JPEG.
 */
final class EncoderHealth {
  static final long WINDOW_MS = 60_000;
  static final int MAX_FAILURES = 3;
  /** A failure this soon after a runtime parameter change is blamed on the change. */
  static final long PARAMS_BLAME_MS = 3_000;
  /** Smallest relative bitrate change worth an encoder restart. */
  static final double MIN_RESTART_CHANGE = 0.2;
  /** Minimum encoder age before a restart that lowers (resp. raises) the bitrate. */
  static final long MIN_RESTART_DOWN_MS = 2_000;
  static final long MIN_RESTART_UP_MS = 10_000;
  /** Minimum encoder age before a restart for a key frame. */
  static final long MIN_RESTART_KEY_MS = 1_000;

  private final long[] failures = new long[MAX_FAILURES];
  private int count;

  /** Records a failure at {@code now}; true if H.264 should be retried, false to fall back. */
  synchronized boolean failure(long now) {
    int kept = 0;
    for (int i = 0; i < count; i++) {
      if (now - failures[i] < WINDOW_MS) failures[kept++] = failures[i];
    }
    count = kept;
    if (count >= MAX_FAILURES - 1) {
      count = 0;
      return false;
    }
    failures[count++] = now;
    return true;
  }

  /** True if a failure at {@code now} follows a runtime parameter change at {@code changedAt}. */
  static boolean blameParams(long now, long changedAt) {
    return changedAt > 0 && now - changedAt >= 0 && now - changedAt <= PARAMS_BLAME_MS;
  }

  /** True if the encoder (running for {@code ageMs}) should be restarted to apply {@code target}. */
  static boolean restartForBitrate(int configured, int target, long ageMs) {
    if (configured <= 0 || target == configured) return false;
    if (Math.abs(target - configured) < configured * MIN_RESTART_CHANGE) return false;
    return ageMs >= (target < configured ? MIN_RESTART_DOWN_MS : MIN_RESTART_UP_MS);
  }
}
