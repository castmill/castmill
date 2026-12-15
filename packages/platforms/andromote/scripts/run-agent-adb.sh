#!/usr/bin/env bash
# Starts the Andromote agent on a connected device/emulator through adb (root via `adb root`).
# Usage: scripts/run-agent-adb.sh [--foreground] [agent args...]
#   e.g. scripts/run-agent-adb.sh --base-url http://10.0.2.2:4000
# Default state dir: /data/local/tmp/castmill-andromote (agent.log / status.json there).
set -euo pipefail

ADB="${ADB:-adb}"
PKG=com.castmill.andromote
STATE_DIR="${STATE_DIR:-/data/local/tmp/castmill-andromote}"
FOREGROUND=0
if [[ "${1:-}" == "--foreground" ]]; then
  FOREGROUND=1
  shift
fi

"$ADB" root >/dev/null 2>&1 || true
"$ADB" wait-for-device

APK=$("$ADB" shell pm path "$PKG" | tr -d '\r' | sed -n 's/^package://p' | head -n1)
if [[ -z "$APK" ]]; then
  echo "error: $PKG is not installed (yarn workspace @castmill/andromote build && adb install -r ...)" >&2
  exit 1
fi
UID_APP=$("$ADB" shell dumpsys package "$PKG" | tr -d '\r' | sed -n 's/.*userId=\([0-9]*\).*/\1/p' | head -n1)
HWID=$("$ADB" shell settings get secure android_id | tr -d '\r')
# Old toolbox `id` has no -u; match uid=0 in its full output.
MODE=shell
"$ADB" shell id | grep -q 'uid=0(' && MODE=adb

# Stop a previous agent (single instance is enforced by the agent's abstract socket). The agent
# renames itself to castmill-andromote-agent; the bracket pattern doesn't match this shell itself.
"$ADB" shell "for p in /proc/[0-9]*; do grep -qE 'castmill[.-]andromote[.-]agent' \$p/cmdline 2>/dev/null && kill \${p#/proc/}; done; true"

CMD="umask 077 && mkdir -p $STATE_DIR && CLASSPATH=$APK exec app_process /system/bin com.castmill.andromote.agent.Main \
--state-dir $STATE_DIR --hardware-id $HWID --root-mode $MODE ${UID_APP:+--app-uid $UID_APP} $*"

if [[ $FOREGROUND == 1 ]]; then
  exec "$ADB" shell "$CMD"
fi
# Keep the adb shell open until the agent has called setsid(): some adbd versions kill the
# shell's process group when the shell exits.
"$ADB" shell "nohup sh -c '$CMD' </dev/null >>$STATE_DIR.out 2>&1 & sleep 5"
sleep 3
echo "agent started (mode $MODE, hardware id $HWID); status:"
"$ADB" shell cat "$STATE_DIR/status.json" 2>/dev/null || echo "(status.json not written yet)"
echo
echo "logs: adb shell tail -f $STATE_DIR/agent.log"
