#!/usr/bin/env bash
# Run only on a fresh emulator. These two APKs are already verified by Android APK CI.
set -euo pipefail

baseline=$1
candidate=$2
serial=${ANDROID_SERIAL:-emulator-5554}
[[ $serial =~ ^emulator-[0-9]+$ ]]
device=(adb -s "$serial")
apksigner="${ANDROID_HOME:?Android SDK is required}/build-tools/36.0.0/apksigner"
signer() {
    "$apksigner" verify --print-certs "$1" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p'
}
baseline_signer=$(signer "$baseline")
candidate_signer=$(signer "$candidate")
if [[ -z "$baseline_signer" || "$baseline_signer" != "$candidate_signer" ]]; then
    echo 'Baseline and candidate signing certificates must match.' >&2
    exit 1
fi
sha256sum "$baseline" "$candidate"
echo "APK signing certificate SHA-256: $baseline_signer"
if "${device[@]}" shell pm path com.kanban.offline | grep -q '^package:'; then
    echo 'Use a fresh emulator. Comrade is already installed.' >&2
    exit 1
fi
work=$(mktemp -d)
trap '"${device[@]}" forward --remove tcp:9221 >/dev/null 2>&1 || true; rm -r -- "$work"' EXIT

connect_kanban() {
    "${device[@]}" shell wm dismiss-keyguard
    "${device[@]}" shell am start -W -n com.kanban.offline/.MainActivity
    for ((attempt = 0; attempt < 40; attempt++)); do
        pid=$("${device[@]}" shell pidof com.kanban.offline | tr -d '\r' | cut -d' ' -f1) || true
        if [[ $pid =~ ^[0-9]+$ ]]; then
            "${device[@]}" forward tcp:9221 "localabstract:webview_devtools_remote_$pid"
            if curl -fsS --max-time 2 http://127.0.0.1:9221/json 2>/dev/null | grep -q 'assets/kanban.html'; then
                return
            fi
        fi
        sleep 2
    done
    echo 'Kanban WebView did not become available.' >&2
    return 1
}

snapshot() {
    local output="$work/fixture.log"
    # Startup can replace the DevTools execution context while WebView attaches.
    # Repeat only the read-only snapshot, never the import.
    for attempt in 1 2 3 4; do
        if node tools/p19_android_fixture.mjs snapshot "$1" > "$output" 2>&1; then
            cat "$output"
            return 0
        fi
        cat "$output" >&2
        if [[ $attempt == 4 ]] || ! grep -Eq 'Execution context was destroyed|WebView debugging connection closed' "$output"; then
            return 1
        fi
        sleep 2
        connect_kanban
    done
}

"${device[@]}" install "$baseline"
connect_kanban
node tools/p19_android_fixture.mjs seed
snapshot "$work/seeded.json"
# Give the backgrounded WebView time to persist localStorage and let the old
# startup sweep run. Restart and compare the fixture before attempting upgrade.
"${device[@]}" shell input keyevent KEYCODE_HOME
sleep 10
"${device[@]}" shell am force-stop com.kanban.offline
connect_kanban
snapshot "$work/before.json"
if ! cmp "$work/seeded.json" "$work/before.json"; then
    echo 'Baseline APK did not preserve the seeded fixture across restart; update not attempted.' >&2
    exit 1
fi
echo 'Baseline fixture verified across process restart before update.'
"${device[@]}" install -r "$candidate"
connect_kanban
snapshot "$work/after.json"
cmp "$work/before.json" "$work/after.json"
node tools/p19_android_fixture.mjs smoke
"${device[@]}" shell input keyevent KEYCODE_HOME
"${device[@]}" shell am force-stop com.kanban.offline
connect_kanban
snapshot "$work/restarted.json"
cmp "$work/before.json" "$work/restarted.json"
node tools/p19_android_fixture.mjs smoke
echo 'In-place update and candidate restart preserved tasks, result journal, checklist, day plan, web and native Japanese progress, and exact media bytes.'
