#!/usr/bin/env bash
# Run only on a fresh emulator. These two APKs are already verified by Android APK CI.
set -euo pipefail

baseline=$1
candidate=$2
serial=${ANDROID_SERIAL:-emulator-5554}
[[ $serial =~ ^emulator-[0-9]+$ ]]
device=(adb -s "$serial")
if "${device[@]}" shell pm path com.kanban.offline | grep -q '^package:'; then
    echo 'Use a fresh emulator. Comrade is already installed.' >&2
    exit 1
fi
work=$(mktemp -d)
trap '"${device[@]}" forward --remove tcp:9221 >/dev/null 2>&1 || true' EXIT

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

capture_fixture() {
    local output="$work/fixture.log"
    # Startup can replace the DevTools execution context while WebView attaches.
    # Seed uses fixed record IDs and snapshot is read-only, so only those calls can retry.
    for attempt in 1 2 3 4; do
        if node tools/p19_android_fixture.mjs "$@" > "$output" 2>&1; then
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
capture_fixture seed
capture_fixture snapshot "$work/seeded.json"
# The seed writes localStorage synchronously from JS, but WebView may persist
# it asynchronously. Prove the old APK can recover the fixture after a process
# restart before attributing any missing value to the APK update.
node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); require("assert/strict").deepEqual(JSON.parse(s.japanese), ["あ"]);' "$work/seeded.json"
"${device[@]}" shell input keyevent KEYCODE_HOME
# Give the backgrounded WebView an opportunity to complete pending disk writes.
# The strict snapshot comparison below, not the delay, is the persistence gate.
sleep 10
"${device[@]}" shell am force-stop com.kanban.offline
connect_kanban
capture_fixture snapshot "$work/before.json"
if ! cmp "$work/seeded.json" "$work/before.json"; then
    echo 'Baseline APK did not preserve the seeded fixture across restart; update not attempted.' >&2
    exit 1
fi
echo 'Baseline fixture verified across process restart before update.'
"${device[@]}" install -r "$candidate"
connect_kanban
capture_fixture snapshot "$work/after.json"
cmp "$work/before.json" "$work/after.json"
echo 'In-place update preserved tasks, result journal, checklist, day plan, Japanese progress, and exact media bytes.'
node tools/p19_android_fixture.mjs smoke
