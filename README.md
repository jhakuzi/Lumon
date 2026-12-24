# Lumon

Lightweight, keyboard-driven GNOME Shell runner overlay inspired by KDE Plasma's KRunner, with native GNOME styling designed for Ubuntu's Yaru-dark theme.

- **Extension UUID:** `lumon@jhakuzi`
- **GSettings schema:** `org.gnome.shell.extensions.lumon`
- **Target environment:** Fedora 45, GNOME Shell 51.2, Wayland, Yaru-dark

## Phase 1 Scope

Phase 1 implements only the native runner overlay foundation:

- Extension lifecycle (`enable()` / `disable()`) with complete cleanup of actors, signals, keybindings, transitions, and modal grabs.
- Global shortcut (`<Super>f` by default) registered via `Main.wm.addKeybinding()` and stored in GSettings.
- Minimal single-line `St.Entry` overlay with search icon (`edit-find-symbolic`), `Search…` placeholder, no chrome, no panel indicator, no dimming, and no Overview interaction.
- Monitor-aware, scale-aware positioning with negative-coordinate handling, clamping, and work-area support.
- Modal keyboard grabbing, Escape and outside-click dismissal, input clearing on close, previous focus restoration, and subtle ~100ms open/close animations respecting `enable-animations`.
- Native CSS reuse (`.search-section-content`, `.search-entry`, `.search-entry-icon`) so colors, radii, borders, and fonts follow the active GNOME Shell theme.

Application search, remote search providers, preferences UI, and launcher actions are intentionally deferred to later phases.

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
    ├── overlay.js                                        # St overlay, modal grab, animations
    └── positioning.js                                    # Monitor/work-area geometry & clamping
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

> **Wayland note:** On Wayland, GNOME Shell discovers newly installed extensions after logging out and back in (or restarting the session).

## GSettings Configuration

Use the installed schema directory (`~/.local/share/gnome-shell/extensions/lumon@jhakuzi/schemas`) or `gsettings` directly once registered:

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

## Testing & Debugging

Monitor GNOME Shell logs while enabling, toggling, or disabling Lumon:

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell
```

Check extension status:

```bash
gnome-extensions info lumon@jhakuzi
```

Manual Phase 1 verification checklist:
1. Enable Lumon and confirm zero errors in `journalctl`.
2. Press `Super+F` — overlay opens centered at 15% from the top of the current monitor's work area with immediate input focus.
3. Type text and test editing shortcuts (`Ctrl+A`, `Backspace`, arrows, clipboard shortcuts) — nothing reaches the underlying window.
4. Press `Super+F`, `Escape`, or click outside — overlay closes, clears input, and restores focus.
5. Confirm Activities Overview is never opened or altered.
6. Confirm Lumon does not activate on the lock screen or while Overview / system modals are open.
7. Test repeated `gnome-extensions disable` / `enable` cycles and confirm no stuck grabs or errors.
8. Test on multiple monitors and scaling factors (including negative monitor coordinates if configured).

## Planned Future Phases

- Integrate GNOME Shell's `AppDisplay.AppSearchProvider`, `Shell.AppSystem`, `SystemActions.getDefault()`, and `RemoteSearch.loadRemoteSearchProviders(searchSettings)` behind a version-isolated backend.
- Render native search result lists (`.list-search-result`, `.list-search-result-title`, `.list-search-result-description`) without calling `Main.overview.toggle()`.
- Add a GTK4 / Libadwaita preferences dialog (`prefs.js`).
