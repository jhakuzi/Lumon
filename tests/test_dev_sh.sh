#!/usr/bin/env bash
set -euo pipefail

# Isolated regression tests for scripts/dev.sh (LUM-009).
# Copies the runtime layout into a temporary directory under /tmp so the real
# repository .build/ directory is never modified.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/lumon-dev-test.XXXXXX")"
PASS=0
FAIL=0

cleanup_test_root() {
    rm -rf -- "$TEST_ROOT"
}
trap cleanup_test_root EXIT INT TERM

fail_case() {
    FAIL=$((FAIL + 1))
    printf 'FAIL: %s — %s\n' "$1" "$2" >&2
}

pass_case() {
    PASS=$((PASS + 1))
    printf 'PASS: %s\n' "$1"
}

setup_fixture() {
    local name="$1"
    local dir="$TEST_ROOT/$name"
    local bin="$dir/mockbin"

    mkdir -p \
        "$dir/repo/scripts" \
        "$dir/repo/src/search" \
        "$dir/repo/src/preferences" \
        "$dir/repo/schemas" \
        "$dir/repo/icons/hicolor/scalable/apps" \
        "$dir/repo/.build" \
        "$bin"

    cp "$REPO_ROOT/scripts/dev.sh" "$dir/repo/scripts/dev.sh"
    chmod +x "$dir/repo/scripts/dev.sh"
    cp "$REPO_ROOT/metadata.json" "$REPO_ROOT/extension.js" "$REPO_ROOT/prefs.js" "$REPO_ROOT/stylesheet.css" "$dir/repo/"
    cp "$REPO_ROOT/src/"*.js "$dir/repo/src/"
    cp "$REPO_ROOT/src/search/"*.js "$dir/repo/src/search/"
    cp "$REPO_ROOT/src/preferences/"*.js "$dir/repo/src/preferences/"
    cp "$REPO_ROOT/schemas/org.gnome.shell.extensions.lumon.gschema.xml" "$dir/repo/schemas/"
    : > "$dir/repo/schemas/gschemas.compiled"
    cp "$REPO_ROOT/icons/hicolor/scalable/apps/uk.nachten.Lumon.svg" "$dir/repo/icons/hicolor/scalable/apps/"

    # Mock required binaries
    cat > "$bin/glib-compile-schemas" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat > "$bin/gnome-extensions" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat > "$bin/mutter-devkit" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat > "$bin/gdbus" <<'EOF'
#!/usr/bin/env bash
if [ -n "${MOCK_GDBUS_PIDFILE:-}" ]; then
    echo "$$" >> "$MOCK_GDBUS_PIDFILE"
fi
if [ "${MOCK_GDBUS_MODE:-ready}" = "never" ]; then
    exit 1
fi
exit 0
EOF
    cat > "$bin/dbus-run-session" <<'EOF'
#!/usr/bin/env bash
if [ "${MOCK_DBUS_FAIL:-0}" = "1" ]; then
    exit 19
fi
if [ "${1:-}" = "--" ]; then
    shift
fi
exec "$@"
EOF
    cat > "$bin/gnome-shell" <<'EOF'
#!/usr/bin/env bash
if [ -n "${MOCK_SHELL_PIDFILE:-}" ]; then
    echo "$$" > "$MOCK_SHELL_PIDFILE"
fi
if [ -n "${MOCK_STAGING_MARKER:-}" ]; then
    echo "$XDG_DATA_HOME" > "$MOCK_STAGING_MARKER"
fi
case "${MOCK_SHELL_MODE:-exit}" in
    exit)
        exit "${MOCK_SHELL_EXIT:-0}"
        ;;
    sleep)
        trap 'exit 0' TERM INT
        while true; do
            sleep 0.1
        done
        ;;
    *)
        exit 0
        ;;
esac
EOF
    chmod +x "$bin/"*
    printf '%s' "$dir"
}

count_dev_dirs() {
    local build_dir="$1"
    find "$build_dir" -mindepth 1 -maxdepth 1 -type d -name 'dev.*' | wc -l
}

wait_for_file() {
    local path="$1"
    local i=0
    while [ "$i" -lt 50 ]; do
        [ -s "$path" ] && return 0
        sleep 0.05
        i=$((i + 1))
    done
    return 1
}

wait_for_pid_exit() {
    local pid="$1"
    local i=0
    while [ "$i" -lt 30 ]; do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.05
        i=$((i + 1))
    done
    return 1
}

# 1. Normal exit removes staging dir and preserves status 0
D="$(setup_fixture normal)"
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="exit" MOCK_SHELL_EXIT=0 \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
if [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "normal exit removes staging directory"
else
    fail_case "normal exit removes staging directory" "leftover dev.* directory found"
fi

# 2. Non-zero exit removes staging dir and propagates exact status (42)
D="$(setup_fixture nonzero)"
set +e
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="exit" MOCK_SHELL_EXIT=42 \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
RC=$?
set -e
if [ "$RC" -eq 42 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "non-zero exit removes staging directory and propagates status"
else
    fail_case "non-zero exit removes staging directory and propagates status" "rc=$RC dirs=$(count_dev_dirs "$D/repo/.build")"
fi

# 3. SIGINT removes staging dir, exits 130, and stops child shell.
# Use Python with default SIGINT disposition (non-interactive bash ignores SIGINT
# for background '&' jobs per POSIX).
D="$(setup_fixture sigint)"
PIDFILE="$D/shell.pid"
set +e
RC="$(python3 - "$D/repo/scripts/dev.sh" "$D/mockbin:$PATH" "$PIDFILE" <<'PY'
import os, signal, subprocess, sys, time
script, path_env, pidfile = sys.argv[1:4]
env = os.environ.copy()
env["PATH"] = path_env
env["WAYLAND_DISPLAY"] = "wayland-mock"
env["MOCK_SHELL_MODE"] = "sleep"
env["MOCK_SHELL_PIDFILE"] = pidfile
env["MOCK_GDBUS_MODE"] = "never"
proc = subprocess.Popen(
    ["bash", script],
    env=env,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL),
)
for _ in range(100):
    if os.path.exists(pidfile) and os.path.getsize(pidfile) > 0:
        break
    time.sleep(0.05)
proc.send_signal(signal.SIGINT)
print(proc.wait(timeout=10))
PY
)"
set -e
SHELL_PID="$(cat "$PIDFILE" 2>/dev/null || true)"
ALIVE=0
if [ -n "$SHELL_PID" ] && ! wait_for_pid_exit "$SHELL_PID"; then
    ALIVE=1
    kill -KILL "$SHELL_PID" 2>/dev/null || true
fi
if [ "${RC:-}" = "130" ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ] && [ "$ALIVE" -eq 0 ]; then
    pass_case "SIGINT removes staging directory, exits 130, and reaps child"
else
    fail_case "SIGINT removes staging directory, exits 130, and reaps child" "rc=${RC:-unset} dirs=$(count_dev_dirs "$D/repo/.build") alive=$ALIVE"
fi

# 4. SIGTERM removes staging dir, exits 143, and stops child shell
D="$(setup_fixture sigterm)"
PIDFILE="$D/shell.pid"
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="sleep" \
    MOCK_SHELL_PIDFILE="$PIDFILE" MOCK_GDBUS_MODE="never" \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1 &
DEV_PID=$!
wait_for_file "$PIDFILE" || true
SHELL_PID="$(cat "$PIDFILE" 2>/dev/null || true)"
kill -TERM "$DEV_PID" 2>/dev/null || true
set +e
wait "$DEV_PID"
RC=$?
set -e
ALIVE=0
if [ -n "$SHELL_PID" ] && ! wait_for_pid_exit "$SHELL_PID"; then
    ALIVE=1
    kill -KILL "$SHELL_PID" 2>/dev/null || true
fi
if [ "$RC" -eq 143 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ] && [ "$ALIVE" -eq 0 ]; then
    pass_case "SIGTERM removes staging directory, exits 143, and reaps child"
else
    fail_case "SIGTERM removes staging directory, exits 143, and reaps child" "rc=$RC dirs=$(count_dev_dirs "$D/repo/.build") alive=$ALIVE"
fi

# 5. Failed D-Bus startup cleans partially created resources and propagates exit code
D="$(setup_fixture dbusfail)"
set +e
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_DBUS_FAIL=1 \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
RC=$?
set -e
if [ "$RC" -eq 19 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "failed dbus-run-session cleans staging directory and propagates status"
else
    fail_case "failed dbus-run-session cleans staging directory and propagates status" "rc=$RC dirs=$(count_dev_dirs "$D/repo/.build")"
fi

# 6. Pre-existing unrelated sibling directories and .build/ itself remain untouched
D="$(setup_fixture sibling)"
mkdir -p "$D/repo/.build/dev.existing" "$D/repo/.build/keep-me"
echo "keep" > "$D/repo/.build/dev.existing/sentinel"
echo "keep" > "$D/repo/.build/keep-me/sentinel"
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="exit" MOCK_SHELL_EXIT=0 \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
if [ -f "$D/repo/.build/dev.existing/sentinel" ] && [ -f "$D/repo/.build/keep-me/sentinel" ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 1 ]; then
    pass_case "unrelated sibling dev.* directories and .build/ remain untouched"
else
    fail_case "unrelated sibling dev.* directories and .build/ remain untouched" "dirs=$(count_dev_dirs "$D/repo/.build")"
fi

# 7. Concurrent sessions do not remove each other's staging directories
D="$(setup_fixture concurrent)"
P1="$D/s1.pid"; P2="$D/s2.pid"
M1="$D/s1.dir"; M2="$D/s2.dir"
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="sleep" \
    MOCK_SHELL_PIDFILE="$P1" MOCK_STAGING_MARKER="$M1" MOCK_GDBUS_MODE="never" \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1 &
D1=$!
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="sleep" \
    MOCK_SHELL_PIDFILE="$P2" MOCK_STAGING_MARKER="$M2" MOCK_GDBUS_MODE="never" \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1 &
D2=$!
wait_for_file "$M1" || true
wait_for_file "$M2" || true
DIR1="$(dirname "$(cat "$M1")")"
DIR2="$(dirname "$(cat "$M2")")"
kill -TERM "$D1" 2>/dev/null || true
wait "$D1" 2>/dev/null || true
D1_GONE=0; D2_STILL_THERE=0
[ ! -d "$DIR1" ] && D1_GONE=1
[ -d "$DIR2" ] && D2_STILL_THERE=1
kill -TERM "$D2" 2>/dev/null || true
wait "$D2" 2>/dev/null || true
if [ "$D1_GONE" -eq 1 ] && [ "$D2_STILL_THERE" -eq 1 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "concurrent sessions clean only their own staging directory"
else
    fail_case "concurrent sessions clean only their own staging directory" "d1_gone=$D1_GONE d2_alive=$D2_STILL_THERE dirs=$(count_dev_dirs "$D/repo/.build")"
fi

# 8. Real scripts/dev.sh path validation guard refuses parent, root, and non-dev.* dirs
# Extract the actual is_safe_dev_root definition from scripts/dev.sh and test it directly.
D="$(setup_fixture guard)"
mkdir -p "$D/repo/.build/not-dev"
echo "safe" > "$D/repo/.build/not-dev/file"
REPO_ROOT="$D/repo"
BUILD_PARENT="$D/repo/.build"
# shellcheck disable=SC1090
eval "$(sed -n '/^is_safe_dev_root()/,/^}/p' "$REPO_ROOT/scripts/dev.sh")"
ln -s "$D/repo/.build/not-dev" "$D/repo/.build/dev.symlink"
if ! is_safe_dev_root "$D/repo/.build" "$BUILD_PARENT" && \
   ! is_safe_dev_root "$D/repo/.build/not-dev" "$BUILD_PARENT" && \
   ! is_safe_dev_root "$D/repo/.build/dev.symlink" "$BUILD_PARENT" && \
   ! is_safe_dev_root "/" "$BUILD_PARENT" && \
   ! is_safe_dev_root "$REPO_ROOT" "$BUILD_PARENT" && \
   ! is_safe_dev_root "" "$BUILD_PARENT"; then
    pass_case "path validation guard rejects parent, root, symlink, empty, and non-dev.* dirs"
else
    fail_case "path validation guard rejects parent, root, symlink, empty, and non-dev.* dirs" "guard accepted unsafe path"
fi

# 9. Missing compiled schema exits non-zero cleanly without creating dev.* dir
D="$(setup_fixture noschema)"
rm -f "$D/repo/schemas/gschemas.compiled"
set +e
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
RC=$?
set -e
if [ "$RC" -ne 0 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "early startup failure leaves no staging directory"
else
    fail_case "early startup failure leaves no staging directory" "rc=$RC dirs=$(count_dev_dirs "$D/repo/.build")"
fi

# 10. Owned readiness helper stops cleanly when shell exits early
D="$(setup_fixture helper)"
GPIDFILE="$D/gdbus.pid"
PATH="$D/mockbin:$PATH" WAYLAND_DISPLAY="wayland-mock" MOCK_SHELL_MODE="exit" MOCK_SHELL_EXIT=0 \
    MOCK_GDBUS_MODE="never" MOCK_GDBUS_PIDFILE="$GPIDFILE" \
    bash "$D/repo/scripts/dev.sh" >/dev/null 2>&1
HELPER_ALIVE=0
if [ -f "$GPIDFILE" ]; then
    while read -r pid; do
        [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && HELPER_ALIVE=1
    done < "$GPIDFILE"
fi
if [ "$HELPER_ALIVE" -eq 0 ] && [ "$(count_dev_dirs "$D/repo/.build")" -eq 0 ]; then
    pass_case "no owned helper processes remain after exit"
else
    fail_case "no owned helper processes remain after exit" "helper_alive=$HELPER_ALIVE dirs=$(count_dev_dirs "$D/repo/.build")"
fi

printf '\nSummary: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]