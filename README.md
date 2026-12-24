# Lumon

Lightweight, keyboard-driven GNOME Shell runner overlay inspired by KDE Plasma's KRunner, with native GNOME styling designed for Ubuntu's Yaru-dark theme.

- **Extension UUID:** `lumon@jhakuzi`
- **GSettings schema:** `org.gnome.shell.extensions.lumon`
- **Target environment:** Fedora 45, GNOME Shell 51.2, Wayland, Yaru-dark

## Current Capabilities (Phase 1 + Phase 2)

### Phase 1 — Native Runner Overlay
- Extension lifecycle (`enable()` / `disable()`) with complete cleanup of actors, signals, keybindings, transitions, cancellables, and modal grabs.
- Global shortcut (`<Super>f` by default) registered via `Main.wm.addKeybinding()` and stored in GSettings.
- Minimal single-line `St.Entry` overlay with search icon (`edit-find-symbolic`), `Search…` placeholder, no chrome, no panel indicator, no dimming, and no Overview interaction.
- Monitor-aware, scale-aware positioning with negative-coordinate handling, clamping, and work-area support.
- Modal keyboard grabbing validated via `Clutter.Grab.is_revoked()` and `notify::revoked`, Escape and outside-click dismissal, input clearing after close animation completes, safe previous-focus restoration, and subtle native animations respecting `enable-animations` and GNOME's `slow_down_factor`.

### Phase 2 — Native Application Search
- Isolated adapter around GNOME Shell 51's `AppDisplay.AppSearchProvider`, `Shell.AppSystem`, and `SystemActions.getDefault()` — reusing native search, ranking, Flatpak support, visibility/parental-control filtering, and system actions with no separate index.
- Asynchronous `SearchController` with subsearch support, query trimming, `Gio.Cancellable` cancellation, and sequence-based stale-result discarding. Designed to accept additional providers in Phase 3.
- Scrollable `ResultList` rendered directly below the search entry inside the same overlay container:
  - Native 32px application/system-action icons, titles, and optional descriptions.
  - Up to 8 visible rows with scrolling for additional results and a `No results` label when appropriate.
  - Widget reuse when consecutive results match.
  - Automatic first-result selection, keyboard navigation (`Up`/`Down`), `Enter` activation, mouse wheel scrolling, left-click activation, and movement-gated pointer hover selection.
  - Dynamic downward expansion that keeps the search entry vertically anchored, collapsing back to Phase 1 dimensions when cleared.
- Safe native activation: releases Lumon's modal grab and closes immediately before calling `app.activate()` or `SystemActions.activateAction(id)` — never calls `createResultObject()` or touches `Main.overview`.

### Phase 2.1 — Visual & Motion Polish
- Rounded-rectangle search entry (`9px` radius scoped strictly to `.lumon-container .lumon-search-entry` across normal, hover, focus, and insensitive states) matching GNOME Settings while preserving native Yaru-dark focus borders and colors.
- Reserved scrollbar gutter (`padding-right: 14px` LTR / `padding-left: 14px` RTL) with `overlay_scrollbars: true` so the scrollbar never overlaps highlighted rows or shifts row alignment.
- Removed excessive `vfade` edge fading and disabled `St.Button` hover tracking on result rows so exactly one row is highlighted at a time (driven by keyboard navigation or real pointer movement).
- Smooth, interruptible native Clutter/St transitions respecting `enable-animations` and `slow_down_factor`:
  - Overlay open: `150ms` `EASE_OUT_CUBIC` fade + subtle slide.
  - Overlay close: `120ms` `EASE_OUT_QUAD` preserving visible content until completion (guarded by sequence counter against rapid reopening).
  - Result container expansion/contraction: `160ms` / `135ms` `EASE_OUT_CUBIC` from current displayed height with `clip_to_allocation`.
  - Keyboard scroll-into-view: `120ms` `EASE_OUT_CUBIC` via `St.Adjustment.prototype.ease()`.

External D-Bus search providers, file search, calculator, browser/window search, search history, and preferences UI are deferred to later phases.

## Architecture

```text
.
├── extension.js                                          # Extension lifecycle and wiring
├── metadata.json                                         # GNOME Shell 51 metadata
├── stylesheet.css                                        # Minimal native theme overrides
├── Makefile                                              # Build, check, pack, install helpers
├── schemas/
│   └── org.gnome.shell.extensions.lumon.gschema.xml      # GSettings schema
└── src/
    ├── keybindings.js                                    # Global shortcut management
    ├── overlay.js                                        # St overlay, modal grab, layout, keys
    ├── positioning.js                                    # Monitor/work-area geometry & clamping
    ├── resultList.js                                     # Scrollable native result list
    └── search/
        ├── appSearchProvider.js                          # GNOME 51 AppSearchProvider adapter
        └── searchController.js                           # Async search coordinator
```

## Build, Install, and Manage

```bash
# Validate metadata, schema, and JS modules
make check

# Compile GSettings schema
make build

# Install locally to ~/.local/share/gnome-shell/extensions/lumon@jhakuzi
make install

# Create a distributable zip package
make pack

# Enable / disable (after GNOME Shell discovers the extension)
make enable
make disable

# Uninstall / clean build artifacts
make uninstall
make clean
```

> **Wayland note:** On Wayland, GNOME Shell reloads extension code after logging out and back in (or restarting the session).

## GSettings Configuration

```bash
SCHEMA_DIR="$HOME/.local/share/gnome-shell/extensions/lumon@jhakuzi/schemas"

# Inspect all keys
gsettings --schemadir "$SCHEMA_DIR" list-recursively org.gnome.shell.extensions.lumon

# Change the toggle shortcut
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon toggle-shortcut "['<Super>f']"

# Adjust overlay width (logical pixels, 320–1600)
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon width 640

# Monitor selection: 'current', 'primary', or 'index'
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon monitor-mode 'current'
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon monitor-index 0

# Position preset: 'top', 'center', or 'custom'
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon position-preset 'top'
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon top-margin-percent 15

# Horizontal/vertical offsets (logical pixels, -2000–2000)
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon offset-x 0
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon offset-y 0
```

## Keyboard & Mouse Controls

| Input | Action |
| --- | --- |
| `Super+F` | Toggle Lumon open/closed |
| `Up` / `Down` | Move result selection (wraps around, keeps entry focused) |
| `Enter` | Activate selected application or system action |
| `Escape` | Close Lumon and restore previous focus |
| Mouse wheel | Scroll through results beyond 8 visible rows |
| Left click | Activate clicked result |
| Click outside | Close Lumon |

## Testing & Debugging

Monitor GNOME Shell logs:

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell
```

Check extension status:

```bash
gnome-extensions info lumon@jhakuzi
```

Manual Phase 2 verification checklist:
1. Open Lumon (`Super+F`) with empty input — only the single-line search entry is shown.
2. Search `batt` — both installed Battle.net desktop entries appear if matched by GNOME.
3. Search `firefox` — Firefox appears with its native icon and description.
4. Search a system action (e.g., `lock` or `suspend`) — native system action appears and activates cleanly without touching Overview.
5. Navigate with `Up`/`Down` and confirm stationary pointer hover does not override keyboard selection.
6. Press `Enter` or left-click — Lumon closes first, releases its modal grab, and launches or focuses the app.
7. Rapidly type and backspace — no stale results replace newer ones; clearing input collapses the overlay.
8. Confirm the search entry stays vertically anchored while results appear/disappear.
9. Confirm `Escape`, `Super+F`, outside click, and repeated `disable`/`enable` cycles leave no stuck grabs or errors.

## Planned Future Phases

- Integrate `RemoteSearch.loadRemoteSearchProviders(searchSettings)` behind the `SearchController` provider interface.
- Add a GTK4 / Libadwaita preferences dialog (`prefs.js`).
