#!/usr/bin/env bash
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCHEMA_DIR="$REPO_ROOT/schemas"
METADATA_FILE="$REPO_ROOT/metadata.json"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

pass() {
    PASS_COUNT=$((PASS_COUNT + 1))
    printf '  [PASS] %s\n' "$1"
}

warn() {
    WARN_COUNT=$((WARN_COUNT + 1))
    printf '  [WARN] %s\n' "$1"
    if [ -n "${2:-}" ]; then
        printf '         %s\n' "$2"
    fi
}

fail() {
    FAIL_COUNT=$((FAIL_COUNT + 1))
    printf '  [FAIL] %s\n' "$1"
    if [ -n "${2:-}" ]; then
        printf '         %s\n' "$2"
    fi
}

get_version_detail() {
    local cmd="$1"
    local mode="${2:-}"

    case "$mode" in
        --version)
            "$cmd" --version 2>/dev/null | head -n 1 || true
            ;;
        version)
            "$cmd" version 2>/dev/null | head -n 1 || true
            ;;
        zip)
            "$cmd" -v 2>/dev/null | grep -m 1 '^This is Zip' || true
            ;;
        *)
            printf ''
            ;;
    esac
}

check_cmd() {
    local label="$1"
    local cmd="$2"
    local version_mode="${3:-}"
    local hint="${4:-}"

    if command -v "$cmd" >/dev/null 2>&1; then
        local detail=""
        detail="$(get_version_detail "$cmd" "$version_mode")"
        if [ -n "$detail" ]; then
            pass "$label ($detail)"
        else
            pass "$label ($(command -v "$cmd"))"
        fi
    else
        fail "$label missing" "$hint"
    fi
}

check_optional_cmd() {
    local label="$1"
    local cmd="$2"
    local version_mode="${3:-}"
    local hint="${4:-}"

    if command -v "$cmd" >/dev/null 2>&1; then
        local detail=""
        detail="$(get_version_detail "$cmd" "$version_mode")"
        if [ -n "$detail" ]; then
            pass "$label ($detail)"
        else
            pass "$label ($(command -v "$cmd"))"
        fi
    else
        warn "$label not found" "$hint"
    fi
}

printf 'Lumon — Development Environment Check\n'

printf '\nRequired build & test dependencies:\n'
check_cmd "glib-compile-schemas" "glib-compile-schemas" "--version" "Install with: sudo dnf install glib2-devel"
check_cmd "gsettings" "gsettings" "" "Install with: sudo dnf install glib2"
check_cmd "gdbus" "gdbus" "" "Install with: sudo dnf install glib2"
check_cmd "gjs" "gjs" "--version" "Install with: sudo dnf install gjs"
check_cmd "python3" "python3" "--version" "Install with: sudo dnf install python3"
check_cmd "zip" "zip" "zip" "Install with: sudo dnf install zip"

if [ -f "$METADATA_FILE" ] && command -v python3 >/dev/null 2>&1; then
    if python3 -c 'import json, sys; d = json.load(open(sys.argv[1], encoding="utf-8")); assert d.get("uuid") == "lumon@jhakuzi"' "$METADATA_FILE" >/dev/null 2>&1; then
        pass "metadata.json valid (uuid: lumon@jhakuzi)"
    else
        fail "metadata.json invalid or unexpected UUID" "Inspect $METADATA_FILE"
    fi
else
    fail "metadata.json missing or python3 unavailable"
fi

if [ -d "$SCHEMA_DIR" ] && command -v glib-compile-schemas >/dev/null 2>&1; then
    if glib-compile-schemas --strict --dry-run "$SCHEMA_DIR" >/dev/null 2>&1; then
        pass "GSettings schema valid (schemas/)"
    else
        fail "GSettings schema validation failed" "Run: glib-compile-schemas --strict --dry-run schemas"
    fi
else
    fail "GSettings schema directory missing or glib-compile-schemas unavailable"
fi

printf '\nRequired nested-session & preferences dependencies:\n'
check_cmd "gnome-shell" "gnome-shell" "--version" "Install with: sudo dnf install gnome-shell"

if command -v rpm >/dev/null 2>&1 && rpm -q mutter >/dev/null 2>&1; then
    pass "mutter ($(rpm -q mutter))"
elif command -v mutter >/dev/null 2>&1; then
    pass "mutter ($(mutter --version 2>/dev/null | head -n 1 || echo installed))"
else
    fail "mutter missing" "Install with: sudo dnf install mutter"
fi

if [ -x /usr/libexec/mutter-devkit ]; then
    pass "mutter-devkit (/usr/libexec/mutter-devkit)"
elif command -v mutter-devkit >/dev/null 2>&1; then
    pass "mutter-devkit ($(command -v mutter-devkit))"
else
    fail "mutter-devkit missing (required for make dev)" "Install with: sudo dnf install mutter-devkit"
fi

check_cmd "dbus-run-session" "dbus-run-session" "" "Install with: sudo dnf install dbus-daemon"
check_cmd "gnome-extensions" "gnome-extensions" "version" "Install with: sudo dnf install gnome-shell"

if command -v gjs >/dev/null 2>&1; then
    GTK_VER="$(gjs -c '
imports.gi.versions.Gtk = "4.0";
const Gtk = imports.gi.Gtk;
print(Gtk.get_major_version() + "." + Gtk.get_minor_version() + "." + Gtk.get_micro_version());
' 2>/dev/null | tail -n 1 || true)"
    if [ -n "$GTK_VER" ]; then
        pass "GTK4 ($GTK_VER)"
    else
        fail "GTK4 bindings unavailable in GJS" "Install with: sudo dnf install gtk4"
    fi

    ADW_VER="$(gjs -c '
imports.gi.versions.Adw = "1";
const Adw = imports.gi.Adw;
print(Adw.get_major_version() + "." + Adw.get_minor_version() + "." + Adw.get_micro_version());
' 2>/dev/null | tail -n 1 || true)"
    if [ -n "$ADW_VER" ]; then
        pass "Libadwaita ($ADW_VER)"
    else
        fail "Libadwaita bindings unavailable in GJS" "Install with: sudo dnf install libadwaita"
    fi
fi

if [ -n "${WAYLAND_DISPLAY:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    pass "Wayland session available (WAYLAND_DISPLAY=$WAYLAND_DISPLAY)"
elif [ -n "${DISPLAY:-}" ]; then
    warn "WAYLAND_DISPLAY not set; falling back to X11 display ($DISPLAY)"
else
    warn "No active Wayland or X11 display detected" "Run make dev from a graphical desktop session."
fi

printf '\nOptional development dependencies:\n'
check_optional_cmd "node (fast JS syntax check)" "node" "--version" "Optional: sudo dnf install nodejs"
check_optional_cmd "journalctl (make logs)" "journalctl" "--version" "Optional: provided by systemd"
check_optional_cmd "dconf" "dconf" "" "Optional: sudo dnf install dconf"

printf '\nSummary: %d passed, %d warning(s), %d failed\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
[ "$FAIL_COUNT" -eq 0 ]
