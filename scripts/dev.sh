#!/usr/bin/env bash
set -euo pipefail

UUID="lumon@jhakuzi"
USER_THEME_UUID="user-theme@gnome-shell-extensions.gcampax.github.com"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_PARENT="$REPO_ROOT/.build"
DEV_SHORTCUT="${LUMON_DEV_SHORTCUT:-F8}"
DEV_THEME="${LUMON_DEV_THEME:-}"

die() {
    printf 'Error: %s\n' "$1" >&2
    exit 1
}

# Validate required tools
for cmd in gnome-shell dbus-run-session glib-compile-schemas gnome-extensions; do
    command -v "$cmd" >/dev/null 2>&1 || die "$cmd is required. Run 'make doctor' for installation hints."
done

if [ ! -x /usr/libexec/mutter-devkit ] && ! command -v mutter-devkit >/dev/null 2>&1; then
    printf 'Error: mutter-devkit is required to run a nested GNOME Shell 51 session.\n' >&2
    printf 'Install it on Fedora with:\n\n' >&2
    printf '  sudo dnf install mutter-devkit\n\n' >&2
    printf 'Run "make doctor" to inspect all development dependencies.\n' >&2
    exit 1
fi

if [ -z "${WAYLAND_DISPLAY:-}" ] && [ -z "${DISPLAY:-}" ]; then
    die "No graphical display found (WAYLAND_DISPLAY and DISPLAY are unset)."
fi

case "$DEV_SHORTCUT" in
    *"'"*|*$'\n'*|*$'\r'*)
        die "LUMON_DEV_SHORTCUT must not contain single quotes or newlines."
        ;;
esac

case "$DEV_THEME" in
    *"'"*|*$'\n'*|*$'\r'*)
        die "LUMON_DEV_THEME must not contain single quotes or newlines."
        ;;
esac

ENABLED_EXTENSIONS="['$UUID']"
THEME_KEYFILE_SECTION=""

if [ -n "$DEV_THEME" ]; then
    if [ ! -d "/usr/share/gnome-shell/extensions/$USER_THEME_UUID" ] &&
       [ ! -d "$HOME/.local/share/gnome-shell/extensions/$USER_THEME_UUID" ]; then
        die "LUMON_DEV_THEME requires the User Themes extension ($USER_THEME_UUID)."
    fi

    if [ ! -f "/usr/share/themes/$DEV_THEME/gnome-shell/gnome-shell.css" ] &&
       [ ! -f "$HOME/.local/share/themes/$DEV_THEME/gnome-shell/gnome-shell.css" ]; then
        die "Shell theme '$DEV_THEME' not found under /usr/share/themes or ~/.local/share/themes."
    fi

    ENABLED_EXTENSIONS="['$USER_THEME_UUID', '$UUID']"
    THEME_KEYFILE_SECTION="
[org/gnome/shell/extensions/user-theme]
name='$DEV_THEME'
"
fi

if [ ! -f "$REPO_ROOT/schemas/gschemas.compiled" ]; then
    die "schemas/gschemas.compiled not found. Run 'make build' first."
fi

# Stage extension and isolated XDG dirs under .build/dev.XXXXXX
mkdir -p "$BUILD_PARENT"
DEV_ROOT="$(mktemp -d "$BUILD_PARENT/dev.XXXXXX")"
DEV_DATA="$DEV_ROOT/data"
DEV_CONFIG="$DEV_ROOT/config"
DEV_CACHE="$DEV_ROOT/cache"
DEV_STATE="$DEV_ROOT/state"
EXT_DIR="$DEV_DATA/gnome-shell/extensions/$UUID"

cleanup() {
    if [ -n "${DEV_ROOT:-}" ] && [ -d "$DEV_ROOT" ]; then
        rm -rf "$DEV_ROOT"
    fi
}
trap cleanup EXIT INT TERM

mkdir -p \
    "$EXT_DIR/src/search" \
    "$EXT_DIR/src/preferences" \
    "$EXT_DIR/schemas" \
    "$EXT_DIR/icons/hicolor/scalable/apps" \
    "$DEV_CONFIG/glib-2.0/settings" \
    "$DEV_CACHE" \
    "$DEV_STATE"

cp "$REPO_ROOT/metadata.json" "$REPO_ROOT/extension.js" "$REPO_ROOT/prefs.js" "$REPO_ROOT/stylesheet.css" "$EXT_DIR/"
cp "$REPO_ROOT/src/"*.js "$EXT_DIR/src/"
cp "$REPO_ROOT/src/search/"*.js "$EXT_DIR/src/search/"
cp "$REPO_ROOT/src/preferences/"*.js "$EXT_DIR/src/preferences/"
cp "$REPO_ROOT/schemas/org.gnome.shell.extensions.lumon.gschema.xml" "$EXT_DIR/schemas/"
cp "$REPO_ROOT/schemas/gschemas.compiled" "$EXT_DIR/schemas/"
cp "$REPO_ROOT/icons/hicolor/scalable/apps/uk.nachten.Lumon.svg" "$EXT_DIR/icons/hicolor/scalable/apps/"

# Isolated keyfile settings backend — does not touch host dconf/GSettings
cat > "$DEV_CONFIG/glib-2.0/settings/keyfile" <<EOF
[org/gnome/shell]
disable-user-extensions=false
enabled-extensions=$ENABLED_EXTENSIONS

[org/gnome/desktop/interface]
color-scheme='prefer-dark'
gtk-theme='Yaru-dark'
icon-theme='Yaru-dark'

[org/gnome/shell/extensions/lumon]
toggle-shortcut=['$DEV_SHORTCUT']
${THEME_KEYFILE_SECTION}
EOF

# Preserve display/runtime connectivity (XDG_RUNTIME_DIR, WAYLAND_DISPLAY, DISPLAY,
# and system XDG_DATA_DIRS) while isolating per-user XDG directories and GSettings.
export XDG_DATA_HOME="$DEV_DATA"
export XDG_CONFIG_HOME="$DEV_CONFIG"
export XDG_CACHE_HOME="$DEV_CACHE"
export XDG_STATE_HOME="$DEV_STATE"
export GSETTINGS_BACKEND="keyfile"

printf 'Starting isolated GNOME Shell 51 nested session for %s\n' "$UUID"
printf '  Staging dir:  %s\n' "$DEV_ROOT"
printf '  Dev shortcut: %s (override with LUMON_DEV_SHORTCUT=...)\n' "$DEV_SHORTCUT"
printf '  Shell theme:  %s (override with LUMON_DEV_THEME=...)\n' "${DEV_THEME:-default (Adwaita)}"
printf '  Close the nested window or press Ctrl+C to exit.\n\n'

# Run nested compositor inside its own isolated D-Bus session
exec dbus-run-session -- sh -c '
    UUID="$1"
    THEME_UUID="$2"
    SHELL_PID=""
    HELPER_PID=""

    stop_session() {
        if [ -n "$HELPER_PID" ]; then
            kill "$HELPER_PID" 2>/dev/null || true
        fi
        if [ -n "$SHELL_PID" ]; then
            kill "$SHELL_PID" 2>/dev/null || true
        fi
    }
    trap stop_session INT TERM

    gnome-shell --devkit --wayland &
    SHELL_PID=$!

    (
        i=0
        while [ "$i" -lt 60 ]; do
            kill -0 "$SHELL_PID" 2>/dev/null || exit 0
            if gdbus call --session \
                --dest org.gnome.Shell.Extensions \
                --object-path /org/gnome/Shell/Extensions \
                --method org.gnome.Shell.Extensions.ListExtensions >/dev/null 2>&1; then
                if [ -n "$THEME_UUID" ]; then
                    gnome-extensions enable "$THEME_UUID" >/dev/null 2>&1 || true
                fi
                gnome-extensions enable "$UUID" >/dev/null 2>&1 || true
                exit 0
            fi
            sleep 0.25
            i=$((i + 1))
        done
    ) &
    HELPER_PID=$!

    wait "$SHELL_PID"
    STATUS=$?
    kill "$HELPER_PID" 2>/dev/null || true
    wait "$HELPER_PID" 2>/dev/null || true
    exit "$STATUS"
' sh "$UUID" "${DEV_THEME:+$USER_THEME_UUID}"
