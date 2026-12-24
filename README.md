<p align="center">
  <img src="icons/hicolor/scalable/apps/uk.nachten.Lumon.svg" alt="Lumon" width="96">
</p>

<h1 align="center">Lumon</h1>

<p align="center">Lightweight, keyboard-driven GNOME Shell runner overlay inspired by KDE Plasma's KRunner, with native GNOME styling designed for Ubuntu's Yaru-dark theme.</p>

- **Extension UUID:** `lumon@jhakuzi`
- **GSettings schema:** `org.gnome.shell.extensions.lumon`
- **Target environment:** Fedora 45, GNOME Shell 51.2, Wayland, Yaru-dark

## Current Capabilities (Phase 1 – Phase 5.1)

### Phase 1 — Native Runner Overlay
- Extension lifecycle (`enable()` / `disable()`) with complete cleanup of actors, signals, keybindings, transitions, cancellables, timers, and modal grabs.
- Global shortcut (`<Super>f` by default) registered via `Main.wm.addKeybinding()` and stored in GSettings.
- Minimal single-line `St.Entry` overlay with search icon (`edit-find-symbolic`), `Search…` placeholder, no chrome, no panel indicator, no dimming, and no Overview interaction.
- Monitor-aware, scale-aware positioning with negative-coordinate handling, clamping, and work-area support.
- Modal keyboard grabbing validated via `Clutter.Grab.is_revoked()` and `notify::revoked`, Escape and outside-click dismissal, input clearing after close animation completes, safe previous-focus restoration, and subtle native animations respecting `enable-animations` and GNOME's `slow_down_factor`.

### Phase 2 — Native Application Search
- Isolated adapter around GNOME Shell 51's `AppDisplay.AppSearchProvider`, `Shell.AppSystem`, and `SystemActions.getDefault()` — reusing native search, ranking, Flatpak support, visibility/parental-control filtering, and system actions with no separate index.
- Safe native activation ([activation.js](src/search/activation.js)): connects natively to `St.Entry`'s `clutter_text` `activate` signal (matching GNOME Shell 51's `searchController.js` so `Return`, `KP_Enter`, and `ISO_Enter` work reliably while preserving IME composition and text editing), validates the active query generation (`querySeq`), prevents duplicate/re-entrant activation, releases Lumon's modal grab and closes first, and then invokes `app.activate()`, `SystemActions.activateAction(id)`, or `RemoteSearchProvider.activateResult()` without ever calling `createResultObject()` or touching `Main.overview`.

### Phase 2.1 — Visual & Motion Polish
- Rounded-rectangle search entry (`9px` radius scoped strictly to `.lumon-container .lumon-search-entry` across normal, hover, focus, and insensitive states) matching GNOME Settings while preserving native Yaru-dark focus borders and colors.
- Reserved scrollbar gutter (`padding-right: 14px` LTR / `padding-left: 14px` RTL) with `overlay_scrollbars: true` so the scrollbar never overlaps highlighted rows or shifts row alignment.
- Interaction-driven native overlay scrollbar ([scrollbarController.js](src/search/scrollbarController.js)): hidden by default (`opacity: 0`) during opening, typing, provider updates, reconciliation, and height animations; fades in (`110ms`) on mouse wheel/touchpad scrolling, keyboard scrolling beyond the viewport, deliberate pointer proximity to the LTR/RTL gutter, or scrollbar dragging; fades out (`175ms`) after `800ms` of inactivity; respects `org.gnome.desktop.interface overlay-scrolling`.
- Unclipped outer `box-shadow` with inner `ResultList` content clipping (`clip_to_allocation: true` only on `ResultList.actor`).
- Removed excessive `vfade` edge fading and disabled `St.Button` hover tracking on result rows so exactly one row is highlighted at a time.
- Smooth, interruptible native Clutter/St transitions respecting `enable-animations` and `slow_down_factor`:
  - Overlay open: `150ms` `EASE_OUT_CUBIC` fade + subtle slide.
  - Overlay close: `120ms` `EASE_OUT_QUAD` preserving visible content until completion (guarded by sequence counter against rapid reopening).
  - Result container expansion/contraction: `160ms` / `135ms` `EASE_OUT_CUBIC` from current displayed height, avoiding redundant restarts when already targeting the same height.
  - Keyboard scroll-into-view: `120ms` `EASE_OUT_CUBIC` via `St.Adjustment.prototype.ease()`, cancelled immediately on manual scrolling.

### Phase 3 — Native GNOME Search Integration & Flicker Elimination
- **Keyed incremental reconciliation** ([reconciler.js](src/search/reconciler.js), [resultList.js](src/resultList.js)):
  - Composite collision-safe identity `JSON.stringify([providerId, id])` per row.
  - Reuses existing row actors, icons, and labels for unchanged results across keystrokes (`f → fi → fir → fi → f`).
  - Creates only new rows, destroys only removed rows, and updates changed metadata/order in place without rebuilding the list or flashing selection backgrounds.
  - Closures bind to the row record instead of array indices, eliminating stale click targets.
- **Stable identity-based selection:**
  - Automatically selects the highest-ranked item for new queries.
  - Preserves explicit manual selection by identity when late provider results arrive or reorder the list, choosing the nearest fallback if a selected item disappears.
  - Keeps scroll position stable across incremental updates.
- **Progressive asynchronous search controller** ([searchController.js](src/search/searchController.js)):
  - Local application search runs immediately with zero debounce and publishes right away.
  - Remote D-Bus providers share a lightweight `75ms` debounce (`GLib.timeout_add`) and a bounded `35ms` aggregation window (`GLib.timeout_add`) to coalesce closely spaced provider completions while flushing immediately once all providers settle.
  - Duplicate identical result snapshots are suppressed.
  - Per-provider result buckets maintain deterministic ordering (`applications` first, then GNOME's configured `sort-order`) regardless of arrival order.
  - Per-provider `Gio.Cancellable`, query sequence checks, provider-instance identity checks (safe across `ProviderRegistry` reloads with unchanged provider IDs), and subsearch tracking using full unclipped ID lists.
  - Avoids flashing `"No results"` or collapsing height while remote providers are still pending.
- **Explicit presentation controller & stable geometry** ([presentationController.js](src/search/presentationController.js), [resultList.js](src/resultList.js)):
  - Separates asynchronous search state from visible presentation across explicit modes: `idle`, `results`, `handover`, `pending`, and `no-results`.
  - Expansions apply immediately (`155ms` `EASE_OUT_CUBIC`).
  - When a pending refinement matches the same top result with fewer rows, a bounded `120ms` shrink-hold retains the non-interactive tail briefly so rapid updates do not shrink-and-re-expand. When contracting, outgoing rows remain clipped behind `ResultList.actor`'s rising `clip_to_allocation` edge during the `135ms` ease instead of exposing an empty void.
  - When a new query has zero local results while remote providers are still running on an already-expanded runner, previous rows remain non-interactive during a bounded `200ms` handover before transitioning smoothly to a compact single-row `Searching…` state (or `No results` once settled).
  - Explicitly clearing the input collapses smoothly back to the entry-only `idle` geometry; non-empty searches never collapse to `0px`.
  - Disabled/replaced providers are immediately pruned from any retained handover or shrink-hold snapshot.
  - Manual selection pushed out of view by higher-priority results is scrolled smoothly into view (`120ms` `EASE_OUT_CUBIC`).
- **Dynamic GNOME search provider discovery** ([providerRegistry.js](src/search/providerRegistry.js), [remoteSearchProvider.js](src/search/remoteSearchProvider.js)):
  - Reuses `RemoteSearch.loadRemoteSearchProviders(searchSettings)` from GNOME Shell 51 without hardcoding provider lists.
  - Dynamically respects `org.gnome.desktop.search-providers` (`disable-external`, `disabled`, `enabled`, `sort-order`), `DefaultDisabled`, `AutoStart`, `installed-changed`, and `ParentalControlsManager`.
  - Supports installed SearchProvider2 providers automatically (Settings, Files/Nautilus via LocalSearch, Calculator with `clipboardText` copy on activation, Calendar, Contacts, Characters, Software, Boxes, Clocks, Seahorse, Firefox, and others when enabled).
  - Bounded `2500ms` per-provider timeout, error isolation, icon fallbacks, and single-line plain-text metadata sanitization.

### Phase 4.0 — Native Preferences & General Settings
- Native GTK4 / Libadwaita preferences window (`prefs.js`) strictly separated from the GNOME Shell process via GSettings.
- Accessible via `gnome-extensions prefs lumon@jhakuzi` or Extension Manager, with immediate-apply behavior and system light/dark appearance support.
- **General** page groups:
  - **Keyboard:** `Keyboard Shortcut` row (`toggle-shortcut`, default `Super + F`) with native modal `Adw.Dialog` recorder (`Set Shortcut`), inline validation, best-effort GNOME shortcut conflict detection, multi-binding notice, and `edit-undo-symbolic` reset button.
  - **Appearance:** `Runner Width` (`width`, default `640`, UI range `400–1200`), `Maximum Visible Results` (`max-visible-results`, default `5`, range `3–12` — viewport height only, never truncates search results), and `Show Result Descriptions` (`show-result-descriptions`, default `true` — updates rows in place while keeping accessible metadata).
  - **Behavior:** `Close When Clicking Outside` (`close-on-outside-click`, default `true`; Escape, shortcut toggle, activation, lock screen, and grab revocation always continue to dismiss Lumon).

### Phase 4.1 — Monitor Selection & Positioning
- Native **Position** preferences page (`positionPage.js`, `video-display-symbolic`) with immediate-apply GSettings controls and zero custom CSS:
  - **Display:** `Monitor` combo row offering `Current Monitor` (default — locks to the monitor selected when Lumon opens so moving the pointer does not shift an open runner), `Primary Monitor`, and connected individual monitors formatted by manufacturer/model, connector, and resolution when disambiguation is needed (e.g. `MSI MAG 273Q X24 (DP-1)`). Persists explicit selections by connector (`monitor-connector`) with legacy `monitor-index` backward compatibility and live hotplug fallback without overwriting saved preferences when a preferred display is temporarily disconnected.
  - **Position:** Interactive 3×3 native GTK4 monitor anchor selector (`Top Left`, `Top Center`, `Top Right`, `Center Left`, `Center`, `Center Right`, `Bottom Left`, `Bottom Center`, `Bottom Right`; default `Top Center`) using grouped toggle buttons and the system accent color. Includes `Distance From Edge` (`top-margin-percent`, `0–40%` in UI, default `15%`, disabled for centered vertical anchors).
  - **Fine Tuning:** Collapsed-by-default `Adw.ExpanderRow` with `Horizontal Offset` (`offset-x`) and `Vertical Offset` (`offset-y`) in logical pixels (`-2000..2000`, step `1`). Offsets apply after anchor and edge-distance calculations and are clamped to the usable work area without erasing stored values.
  - **Preview Position:** In the installed extension, calls Lumon's narrowly scoped session D-Bus method (`org.gnome.Shell.Extensions.Lumon.PreviewPosition` at `/org/gnome/Shell/Extensions/Lumon`) to open the real runner at the configured position without interfering with an active search. If unavailable (e.g. standalone `make prefs` preview or extension not yet reloaded), opens a native in-window schematic preview dialog (`positionPreviewDialog.js`) driven by the shared pure geometry model (`src/positionMath.js`).
  - **Reset Position:** Resets only the 7 positioning keys (`monitor-mode`, `monitor-index`, `monitor-connector`, `position-preset`, `top-margin-percent`, `offset-x`, `offset-y`) in a batched `delay()`/`apply()` transaction without touching shortcut, width, visible result count, description visibility, outside-click behavior, or search settings.
- **Anchor geometry & upward expansion** ([positionMath.js](src/positionMath.js), [positioning.js](src/positioning.js), [overlay.js](src/overlay.js), [resultList.js](src/resultList.js)):
  - Anchor calculations use the collapsed entry-only height so the search entry stays stationary while results expand or contract.
  - `top-*` and `center-*` anchors expand downward; `bottom-*` anchors expand upward using a Clutter `St.Bin` anchor box (`y_align: END`) with zero per-frame JS coordinate updates.
  - For upward expansion, results render in reversed visual order above the entry so the highest-ranked result sits closest to the input, logical provider arrays are never mutated, `Up`/`Down` move visually with wrap-around, and `Enter`/click always activate the exact highlighted result.
  - Legacy `position-preset` values `'top'` (→ `top-center`), `'center'`, and `'custom'` (top-centered with effective `0%` edge margin + offsets) remain valid in GSettings and map cleanly without resetting user configs.

### Phase 4.2 — Search Providers, Search Prefixes, About & Reset
- Native **Search** preferences page (`searchPage.js`, `system-search-symbolic`) completing the three-page Libadwaita preferences window (**General**, **Position**, **Search**) with immediate-apply GSettings and zero custom CSS:
  - **Search Providers:** `Follow GNOME Search Settings` (`follow-gnome-search-settings`, default `true`) keeps Lumon synchronized with GNOME Settings, preserves saved custom choices when active, and links directly to `gnome-control-center search` when available. Disabling it reveals Lumon-only switches for `Applications` (`search-applications`), `System Actions` (`search-system-actions`), and dynamically discovered remote providers (`providerRow.js`, `providerDiscovery.js`) with native drag-and-drop and accessible Move Up / Move Down buttons (`disabled-providers`, `provider-order`). Lumon's custom rules are always subordinate to GNOME's privacy restrictions (`disable-external`, GNOME-disabled providers, and parental controls) and never modify `org.gnome.desktop.search-providers`.
  - **Results:** `Maximum Results per Provider` (`max-results-per-provider`, default `5`, range `1–20`) limits how many results each external provider contributes without truncating raw subsearch IDs. This is independent of `max-visible-results` (viewport height before scrolling).
  - **Search Prefixes:** Optional `Search Prefixes` toggle (`enable-search-prefixes`, default `false`) with a compact expandable reference. When enabled, leading `@` targets applications only (excluding system actions), `/` targets GNOME Files/Nautilus, `=` targets GNOME Calculator (preserving clipboard copy on activation), and `:` targets GNOME Settings. Prefix-only input shows a contextual hint; unavailable/disabled targeted providers show a clear message without leaking queries to unrelated providers. The visible text inside `St.Entry` is never modified.
- **Preferences Menu (`aboutDialog.js`):** Header-bar menu exposing **About Lumon** (`Adw.AboutDialog` — GPL-2.0-or-later, no personal email) and **Restore Default Settings…** (`Adw.AlertDialog` defaulting to Cancel, resetting only Lumon's 19 GSettings keys via a temporary cloned `Gio.Settings` instance so the shared preferences instance stays in immediate-apply mode). In `make dev`, resetting restores the production `<Super>f` binding inside the isolated keyfile; restart `make dev` to restore the `F8` dev override.

### Phase 5.0 — Runner Visual Refinement
- **Concentric GNOME-native geometry (`stylesheet.css`):**
  - Outer container radius: `24px` (matching GNOME Shell 51.2 Adwaita's `.search-section-content` geometry across both Yaru-dark and Adwaita).
  - Inner search entry radius: `12px` across normal, hover, focus, and insensitive states (replaces the earlier `9px` radius and GNOME's pill shape).
  - Inner result highlight radius: `12px` (`padding: 7px 10px`, removing the artificial `min-height: 48px` so description-hidden compact rows tighten naturally).
  - Concentric relationship: `outer radius (24px) = inner radius (12px) + content inset (12px)`.
- **Subtle native elevation:** Uses GNOME Shell 51.2 / Yaru-dark `.popup-menu-content` elevation (`box-shadow: 0 2px 4px 0 rgba(0, 0, 0, 0.2);`) instead of the heavier `0 8px 24px rgba(0, 0, 0, 0.45)` halo.
- **Scrollbar & typography polish:** Adds `padding: 4px 0;` on `.lumon-results-scroll StScrollBar` so scrollbar ends stay clear of the `24px` outer corners while keeping the approved `d4e108b` `12px` trailing outer-padding alignment intact (`2px + 8px + 2px`). Refines `.lumon-result-title` weight to `600` and overrides `.search-statustext`'s large bold Overview heading on `.lumon-empty-label` with compact secondary text (`0.95em`, normal weight).
- **Theme compatibility:** Zero hardcoded theme colors or font families; surface colors, borders, accent focus rings, icons, and fonts continue to come directly from the active Shell theme (Yaru-dark, Adwaita Dark/Light, High Contrast).

### Phase 5.1 — Preferences Refinement & Branding
- **Restructured Search page (`searchPage.js`):** Organized into five clean native `Adw.PreferencesGroup`s (**Search Settings**, **Built-in Providers**, **External Providers**, **Results**, and **Search Prefixes**). Both provider groups hide completely when **Follow GNOME Search Settings** is enabled while preserving saved custom choices. Built-in rows display `view-app-grid-symbolic` and `system-shutdown-symbolic`.
- **Clean, accessible external provider rows (`providerRow.js`):** Leading drag handle positioned before the native application icon, followed by the provider name and switch (no permanent arrow buttons). Reordering works via native GTK4 drag-and-drop, direct `Alt+Up` / `Alt+Down` keyboard shortcuts when focused, or the native context menu (right-click, long-press, `Menu`, or `Shift+F10`), keeping focus on the moved provider.
- **Restricted provider appearance:** Providers blocked by GNOME settings, `disable-external`, or parental controls render insensitive with no drag handle, drop target, context menu, or reordering actions while keeping icons and titles vertically aligned.
- **Prefix presentation:** Switch renamed to **Enable Search Prefixes** to avoid duplicating the group heading; **Available Prefixes** rows use uniform `Gtk.SizeGroup` keycap-style monospace badges aligned cleanly with titles and subdued examples.
- **Official Lumon branding & About dialog (`icons/hicolor/scalable/apps/uk.nachten.Lumon.svg`, `aboutDialog.js`):** Bundled scalable SVG logo registered locally with `Gtk.IconTheme` (without touching system icon themes or caches, with `system-search-symbolic` fallback) and displayed in `Adw.AboutDialog` alongside the exact italicized phrase *Please enjoy each search result equally.*

## Known Limitations & Requirements

- Shortcut conflict detection inspects standard installed GNOME keybinding schemas (`org.gnome.desktop.wm.keybindings`, `org.gnome.shell.keybindings`, `org.gnome.mutter.keybindings`, `org.gnome.mutter.wayland.keybindings`, `org.gnome.settings-daemon.plugins.media-keys`). It cannot detect every third-party application or compositor shortcut under Wayland.

- File and folder search uses GNOME Files / Nautilus's existing SearchProvider2 interface, which relies on GNOME's LocalSearch index and configured indexed locations. Lumon does not run a custom indexer or modify indexing settings.
- Calculator results rely on GNOME Calculator's provider; Lumon does not evaluate expressions locally. `clipboardText` is copied to the clipboard only when the user activates the matching result.
- Providers with `AutoStart=false` or without an active D-Bus owner may return no results (matching GNOME Shell's own Activities Overview behavior).
- On Wayland, GNOME Shell reloads updated extension code only after logging out and back in.
- Multi-monitor hotplug, negative coordinates, and mixed-scale layouts are covered by deterministic unit tests; hardware multi-monitor testing requires physical displays (a single-monitor nested session cannot fully validate multi-monitor placement).
- Lumon is licensed under GPL-2.0-or-later. See [LICENSE](LICENSE).

## Architecture

```text
.
├── extension.js                                          # Extension lifecycle and wiring
├── prefs.js                                              # GTK4/Libadwaita preferences entry point
├── metadata.json                                         # GNOME Shell 51 metadata
├── stylesheet.css                                        # Minimal native theme overrides
├── icons/
│   └── hicolor/scalable/apps/uk.nachten.Lumon.svg        # Official bundled Lumon logo
├── Makefile                                              # Build, test, dev, pack, install helpers
├── scripts/
│   ├── dev.sh                                            # Isolated nested GNOME Shell launcher (not packaged)
│   ├── doctor.sh                                         # Read-only dependency diagnostic (not packaged)
│   ├── logs.sh                                           # Installed extension log follower (not packaged)
│   └── prefs.js                                          # Standalone prefs preview launcher (not packaged)
├── schemas/
│   └── org.gnome.shell.extensions.lumon.gschema.xml      # GSettings schema (19 keys)
├── tests/
│   └── run_tests.js                                      # Automated GJS ESM tests (not packaged)
└── src/
    ├── keybindings.js                                    # Global shortcut management
    ├── overlay.js                                        # St overlay, modal grab, layout, keys
    ├── positioning.js                                    # Monitor/work-area geometry, lock, and live signals
    ├── positionMath.js                                   # Pure shared 9-anchor & monitor helpers
    ├── resultList.js                                     # Keyed reconciliation, scroll, transitions
    ├── preferences/
    │   ├── aboutDialog.js                                # Native About & Restore Defaults dialogs
    │   ├── generalPage.js                                # Native General preferences page
    │   ├── positionPage.js                               # Native Position preferences page
    │   ├── positionPreviewDialog.js                      # In-window schematic position preview dialog
    │   ├── providerDiscovery.js                          # Read-only GNOME provider discovery for prefs
    │   ├── providerRow.js                                # Native provider row with DnD & Move buttons
    │   ├── searchPage.js                                 # Native Search preferences page
    │   ├── shortcutDialog.js                             # Modal Adw.Dialog shortcut recorder
    │   └── shortcutUtils.js                              # Shortcut normalization, validation, conflicts
    └── search/
        ├── activation.js                                 # Query-validated single-shot activation guard
        ├── appSearchProvider.js                          # GNOME 51 AppSearchProvider adapter
        ├── presentationController.js                     # Explicit presentation state machine
        ├── providerConfig.js                             # Pure provider filtering, ordering & reset math
        ├── providerRegistry.js                           # Dynamic GNOME search provider registry
        ├── queryParser.js                                # Pure optional targeted prefix parser
        ├── reconciler.js                                 # Pure key/reconcile/selection helpers
        ├── remoteSearchProvider.js                       # RemoteSearchProvider wrapper & timeouts
        ├── scrollbarController.js                        # Interaction-driven scrollbar visibility
        ├── searchController.js                           # Progressive async search coordinator
        └── viewportMath.js                               # Pure viewport height & scroll math
```

## Development

Use the isolated nested-session workflow to test changes without logging out of your Wayland session or modifying host settings.

### Prerequisites (Fedora 45)

Run `make doctor` to inspect required and optional dependencies. To launch a nested GNOME Shell 51 session (`make dev`), `mutter-devkit` is required:

```bash
sudo dnf install mutter-devkit
```

### Workflow Commands

```bash
# Check build, nested-session, preferences, and optional dependencies
make doctor

# Show all Makefile targets
make help

# Build, check, and launch an isolated nested GNOME Shell with the current source
make dev

# Preview the current preferences UI directly from source (isolated in-memory GSettings)
make prefs

# Follow recent logs for the installed extension and GJS prefs processes (Ctrl+C to exit)
make logs
```

### Notes on the Nested Session (`make dev`)

- **Isolation:** Stages the current repository build into a temporary directory under `.build/dev.XXXXXX` (cleaned up on exit) and runs `dbus-run-session gnome-shell --devkit --wayland` with isolated `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, and `GSETTINGS_BACKEND=keyfile`. Host extensions, host GNOME preferences, and your installed Lumon copy are never touched.
- **Loading updated JavaScript:** Close the nested window and re-run `make dev`. Each run builds and launches a fresh GNOME Shell instance with the latest source.
- **Keyboard shortcut:** To avoid conflicting with your host `<Super>f` binding, the isolated session defaults to `F8`. Override it with `LUMON_DEV_SHORTCUT`:
  ```bash
  LUMON_DEV_SHORTCUT='<Super><Shift>f' make dev
  ```
  Click inside the nested window to send keyboard input to it; move the pointer out or release focus using the devkit window controls to return to the host desktop.
- **Theme appearance:** By default, `make dev` uses the nested session's native Adwaita Shell theme (`color-scheme='prefer-dark'`, `gtk-theme='Yaru-dark'`, `icon-theme='Yaru-dark'`). To test a specific installed GNOME Shell theme (such as `Yaru-dark`) inside the isolated session using the system-installed User Themes extension without touching host settings:
  ```bash
  env LUMON_DEV_THEME=Yaru-dark make dev
  ```
- **Search providers:** Because `make dev` runs inside its own D-Bus session, host D-Bus search providers (for example Nautilus/Files, Calculator, Clocks, or Settings) may not be reachable or already running. Local application search and UI/motion behavior work inside the nested session; verify remote D-Bus providers in your real desktop session after installing.

### Preferences Preview vs. Installed Preferences

- `make prefs` runs `scripts/prefs.js` directly against the current repository's `src/preferences/*` modules (**General**, **Position**, and **Search** pages plus the header-bar menu) and compiled local schema using an in-memory GSettings backend. Preview Position shows the in-window schematic preview. Changes are discarded on exit and do not affect your real settings.
- `gnome-extensions prefs lumon@jhakuzi` opens the *installed* extension's preferences window backed by your real GSettings/dconf database, and uses Lumon's session D-Bus endpoint for live runner preview when active.

## Build, Test, Install, and Manage

The Fedora RPM installs Lumon system-wide as a GNOME Shell extension. After installation, log out and back in if necessary, then enable it with `gnome-extensions enable lumon@jhakuzi`. The default shortcut is Super+F. Avoid installing a user-local ZIP alongside the RPM; a user-local copy can shadow RPM updates.


```bash
# Validate metadata, schema, JS syntax, and run automated GJS tests
make check

# Run only the automated GJS test suite
make test

# Compile GSettings schema
make build

# Install locally to ~/.local/share/gnome-shell/extensions/lumon@jhakuzi
make install

# Create a distributable zip package (excludes tests/)
make pack

# Enable / disable
make enable
make disable

# Uninstall / clean build artifacts
make uninstall
make clean
```

## Preferences & GSettings

Open the native preferences window:

```bash
gnome-extensions prefs lumon@jhakuzi
```

Or inspect and update keys via GSettings:

```bash
SCHEMA_DIR="$HOME/.local/share/gnome-shell/extensions/lumon@jhakuzi/schemas"

# Inspect all Lumon keys
gsettings --schemadir "$SCHEMA_DIR" list-recursively org.gnome.shell.extensions.lumon

# General settings examples
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon toggle-shortcut "['<Super>f']"
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon width 640
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon max-visible-results 5
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon show-result-descriptions true
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon close-on-outside-click true

# Position settings examples
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon monitor-mode "'current'"
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon position-preset "'top-center'"
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon top-margin-percent 15
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon offset-x 0
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon offset-y 0

# Search settings examples
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon follow-gnome-search-settings true
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon max-results-per-provider 5
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.lumon enable-search-prefixes false

# Inspect GNOME search provider settings respected by Lumon
gsettings list-recursively org.gnome.desktop.search-providers
```

Lumon respects your existing `org.gnome.desktop.search-providers` settings (`disable-external`, `disabled`, `enabled`, `sort-order`) at runtime without modifying them.

## Keyboard & Mouse Controls

| Input | Action |
| --- | --- |
| `Super+F` | Toggle Lumon open/closed |
| `Up` / `Down` | Move result selection (wraps around, keeps entry focused) |
| `Enter` | Activate selected result (copies `clipboardText` when provided) |
| `Escape` | Close Lumon and restore previous focus |
| Mouse wheel | Scroll through results beyond the configured visible row count (default 5) |
| Left click | Activate clicked result |
| Click outside | Close Lumon |

## Testing & Debugging

Monitor GNOME Shell logs:

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell
```

Manual Phase 3 verification checklist (after Wayland session reload):
1. Type `f` → `fi` → `fir` → `fi` → `f`: Firefox stays selected without flashing its highlight or icon.
2. Search `batt` and `firefox`: installed apps appear immediately before remote results.
3. Search `bluetooth`: GNOME Settings results appear with descriptions and icons.
4. Search `125*4`: Calculator returns `500`; activating copies `500` to clipboard.
5. Search `battlenet`: Nautilus returns indexed files/folders that open natively on activation.
6. Toggle a provider in GNOME Settings → Search: Lumon updates immediately without duplicate providers or stale results.
7. Move selection down with `Down` while remote results arrive: manual selection is preserved.
8. Rapidly type, backspace, close mid-search, and reopen: no stale results, no flashing `"No results"`, no stuck grabs, and no GNOME Shell errors.

## License

Copyright (C) 2026 Nachten. Lumon is free software: you may redistribute and/or modify it under the terms of the GNU General Public License, version 2 or (at your option) any later version. See [LICENSE](LICENSE) for the full text.
