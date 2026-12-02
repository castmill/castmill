#!/usr/bin/env bash
# Runs the agent self-test (no network) on a device/emulator and pulls the results.
# Usage: scripts/selftest-adb.sh [local-output-dir]   (default: ./selftest-out)
set -euo pipefail

ADB="${ADB:-adb}"
PKG=com.castmill.andromote
OUT_LOCAL="${1:-selftest-out}"
OUT_DEVICE=/data/local/tmp/castmill-andromote-selftest

"$ADB" root >/dev/null 2>&1 || true
"$ADB" wait-for-device
APK=$("$ADB" shell pm path "$PKG" | tr -d '\r' | sed -n 's/^package://p' | head -n1)
if [[ -z "$APK" ]]; then
  echo "error: $PKG is not installed" >&2
  exit 1
fi
"$ADB" shell "rm -rf $OUT_DEVICE; mkdir -p $OUT_DEVICE"
set +e
"$ADB" shell "CLASSPATH=$APK app_process /system/bin com.castmill.andromote.agent.Main --selftest $OUT_DEVICE"
STATUS=$?
set -e
rm -rf "$OUT_LOCAL"
mkdir -p "$OUT_LOCAL"
for f in selftest.json capture.h264 frame.jpg agent.log; do
  "$ADB" pull "$OUT_DEVICE/$f" "$OUT_LOCAL/$f" >/dev/null 2>&1 || echo "missing $f"
done
echo "results in $OUT_LOCAL"
if command -v ffprobe >/dev/null 2>&1 && [[ -s "$OUT_LOCAL/capture.h264" ]]; then
  ffprobe -v error -f h264 -show_entries stream=codec_name,profile,width,height -count_frames \
    -show_entries stream=nb_read_frames "$OUT_LOCAL/capture.h264" || true
fi
exit $STATUS
