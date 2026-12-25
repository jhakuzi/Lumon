#!/usr/bin/env python3
"""Headless GNOME Shell 51 regression test for mouse activation of search results.

Stages the repository's Lumon extension and an ephemeral test harness extension
into a temporary directory under /tmp, launches an isolated headless GNOME Shell
session (never touching .build/, ~/.local/share/gnome-shell/extensions, or host
dconf), and sends real virtual pointer/keyboard input through Mutter/Clutter.
"""

import os
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import textwrap
import threading
import time

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
UUID = "lumon@jhakuzi"
HARNESS_UUID = "lumon-click-test@test"
TIMEOUT_SECONDS = 30

HARNESS_JS = textwrap.dedent("""\
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

function wait(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function centerOf(actor) {
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [Math.round(x + w / 2), Math.round(y + h / 2)];
}

export default class ClickTestExtension extends Extension {
    enable() {
        const start = () => {
            Main.overview.hide();
            this._startId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                this._startId = 0;
                this._run();
                return GLib.SOURCE_REMOVE;
            });
        };

        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                start();
            });
        } else {
            start();
        }
    }

    disable() {
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        if (this._startId) {
            GLib.source_remove(this._startId);
            this._startId = 0;
        }
    }

    async _run() {
        let passed = 0;
        let failed = 0;

        const record = (name, ok, detail = '') => {
            if (ok) {
                passed++;
                print(`PASS: ${name}`);
            } else {
                failed++;
                print(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
            }
        };

        const runCase = async (name, fn) => {
            try {
                await fn();
                record(name, true);
            } catch (e) {
                record(name, false, e.message ?? String(e));
            }
        };

        const assert = (cond, msg) => {
            if (!cond)
                throw new Error(msg);
        };

        try {
            const ext = Main.extensionManager.lookup('lumon@jhakuzi');
            const overlay = ext?.stateObj?._lifecycle?._overlay;
            assert(overlay, 'Lumon RunnerOverlay instance not found');

            const seat = global.stage.get_context().get_backend().get_default_seat();
            const ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            const kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

            const moveTo = async (x, y, waitMs = 50) => {
                ptr.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
                await wait(waitMs);
                const [px, py] = global.get_pointer();
                if (Math.abs(px - x) > 2 || Math.abs(py - y) > 2) {
                    ptr.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
                    await wait(waitMs);
                }
            };

            const clickAt = async (x, y, {button = Clutter.BUTTON_PRIMARY, holdMs = 50, settleMs = 100, moveWaitMs = 50} = {}) => {
                await moveTo(x, y, moveWaitMs);
                ptr.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.PRESSED);
                await wait(holdMs);
                ptr.notify_button(GLib.get_monotonic_time(), button, Clutter.ButtonState.RELEASED);
                await wait(settleMs);
            };

            const pressKey = async (keyval, settleMs = 50) => {
                kbd.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.PRESSED);
                await wait(30);
                kbd.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.RELEASED);
                await wait(settleMs);
            };

            const openWithItems = async (activations, {mode = 'results', seqOffset = 0, waitMs = 200} = {}) => {
                overlay._settings.set_boolean('close-on-outside-click', true);
                overlay.close(true);
                await wait(40);
                const opened = overlay.open();
                assert(opened && overlay.isOpen, 'overlay.open() failed');
                const seq = overlay._searchController ? overlay._searchController.currentQuerySeq : 0;
                const itemSeq = seq + seqOffset;
                const items = [
                    {
                        key: 'test:item1',
                        id: 'item1',
                        providerId: 'applications',
                        name: 'Alpha Test App',
                        description: 'First result description',
                        querySeq: itemSeq,
                        activate: () => {
                            activations.push('item1');
                            return true;
                        },
                    },
                    {
                        key: 'test:item2',
                        id: 'item2',
                        providerId: 'applications',
                        name: 'Beta Test App',
                        description: 'Second result description',
                        querySeq: itemSeq,
                        activate: () => {
                            activations.push('item2');
                            return true;
                        },
                    },
                    {
                        key: 'test:item3',
                        id: 'item3',
                        providerId: 'applications',
                        name: 'Gamma Test App',
                        description: 'Third result description',
                        querySeq: itemSeq,
                        activate: () => {
                            activations.push('item3');
                            return true;
                        },
                    },
                ];
                overlay.setSearchResults({
                    query: 'test',
                    querySeq: seq,
                    items,
                    isNewQuery: true,
                    isPending: false,
                });
                if (mode === 'handover') {
                    overlay.setSearchResults({
                        query: 'test-handover',
                        querySeq: seq + 1,
                        items: [],
                        isNewQuery: true,
                        isPending: true,
                    });
                }
                overlay._updateResultListHeight({animate: false});
                await wait(waitMs);
                return overlay._resultList;
            };

            // Warm up virtual pointer so both axes are initialized before tests.
            ptr.notify_absolute_motion(GLib.get_monotonic_time(), 10, 10);
            await wait(50);
            ptr.notify_absolute_motion(GLib.get_monotonic_time(), 20, 20);
            await wait(50);

            // 1. Left-click title label of first result
            await runCase('left-click title label of first result closes and activates once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [x, y] = centerOf(rl._records[0].titleLabel);
                await clickAt(x, y);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item1"]', `expected ["item1"], got ${JSON.stringify(acts)}`);
            });

            // 2. Left-click description label of first result
            await runCase('left-click description label of first result closes and activates once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                assert(rl._records[0].descriptionLabel, 'expected descriptionLabel on first row');
                const [x, y] = centerOf(rl._records[0].descriptionLabel);
                await clickAt(x, y);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item1"]', `expected ["item1"], got ${JSON.stringify(acts)}`);
            });

            // 3. Left-click empty row area of first result
            await runCase('left-click empty row area of first result closes and activates once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [rx, ry] = rl._records[0].row.get_transformed_position();
                const [rw, rh] = rl._records[0].row.get_transformed_size();
                await clickAt(Math.round(rx + rw - 30), Math.round(ry + rh / 2));
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item1"]', `expected ["item1"], got ${JSON.stringify(acts)}`);
            });

            // 4. Left-click title label of subsequent (second) result
            await runCase('left-click title label of second result closes and activates once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [x, y] = centerOf(rl._records[1].titleLabel);
                await clickAt(x, y);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item2"]', `expected ["item2"], got ${JSON.stringify(acts)}`);
            });

            // 5. Left-click empty row area of subsequent (third) result
            await runCase('left-click empty row area of third result closes and activates once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [rx, ry] = rl._records[2].row.get_transformed_position();
                const [rw, rh] = rl._records[2].row.get_transformed_size();
                await clickAt(Math.round(rx + rw - 30), Math.round(ry + rh / 2));
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item3"]', `expected ["item3"], got ${JSON.stringify(acts)}`);
            });

            // 6. Pointer motion updates selection before click
            await runCase('pointer motion selects second row and clicking activates it once', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [rx, ry] = rl._records[1].row.get_transformed_position();
                const [rw, rh] = rl._records[1].row.get_transformed_size();
                const y = Math.round(ry + rh / 2);
                await moveTo(Math.round(rx + 40), y);
                await moveTo(Math.round(rx + 60), y);
                assert(rl._selectedKey === 'test:item2', `expected _selectedKey=test:item2, got ${rl._selectedKey}`);
                await clickAt(Math.round(rx + Math.min(80, rw - 20)), y);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item2"]', `expected ["item2"], got ${JSON.stringify(acts)}`);
            });

            // 7. Right-click does not activate or close
            await runCase('right-click on result row does not activate or close', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const [x, y] = centerOf(rl._records[1].row);
                await clickAt(x, y, {button: Clutter.BUTTON_SECONDARY});
                assert(overlay.isOpen === true, `expected open, got isOpen=${overlay.isOpen}`);
                assert(acts.length === 0, `expected no activations, got ${JSON.stringify(acts)}`);
            });

            // 8. Left-click inside container padding does not dismiss or activate
            await runCase('left-click inside container padding does not dismiss or activate', async () => {
                const acts = [];
                await openWithItems(acts);
                const [cx, cy] = overlay._container.get_transformed_position();
                await clickAt(Math.round(cx + 5), Math.round(cy + 5));
                assert(overlay.isOpen === true, `expected open, got isOpen=${overlay.isOpen}`);
                assert(acts.length === 0, `expected no activations, got ${JSON.stringify(acts)}`);
            });

            // 9. Outside click dismisses when close-on-outside-click=true
            await runCase('outside click dismisses when close-on-outside-click is true', async () => {
                const acts = [];
                await openWithItems(acts);
                await clickAt(20, 20);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(acts.length === 0, `expected no activations, got ${JSON.stringify(acts)}`);
            });

            // 10. Outside click with close-on-outside-click=false keeps open and refocused, then row click works
            await runCase('outside click with close-on-outside-click false keeps open/focused and row click still activates', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                overlay._settings.set_boolean('close-on-outside-click', false);
                try {
                    await clickAt(20, 20);
                    assert(overlay.isOpen === true, `expected open after outside click, got isOpen=${overlay.isOpen}`);
                    assert(overlay._entry.clutter_text.has_key_focus(), 'expected search entry to keep key focus');
                    assert(acts.length === 0, `expected no activations on outside click, got ${JSON.stringify(acts)}`);

                    const [x, y] = centerOf(rl._records[1].row);
                    await clickAt(x, y);
                    assert(overlay.isOpen === false, `expected closed after row click, got isOpen=${overlay.isOpen}`);
                    assert(JSON.stringify(acts) === '["item2"]', `expected ["item2"], got ${JSON.stringify(acts)}`);
                } finally {
                    overlay._settings.set_boolean('close-on-outside-click', true);
                }
            });

            // 11. Stale handover row click does not activate (before 200ms handover timeout)
            await runCase('clicking retained handover row does not activate', async () => {
                const acts = [];
                const rl = await openWithItems(acts, {mode: 'handover', waitMs: 30});
                assert(rl._records.length > 0, 'expected retained handover rows');
                const [x, y] = centerOf(rl._records[0].row);
                await clickAt(x, y, {moveWaitMs: 20, holdMs: 20, settleMs: 40});
                assert(overlay.isOpen === true, `expected open, got isOpen=${overlay.isOpen}`);
                assert(acts.length === 0, `expected no activations, got ${JSON.stringify(acts)}`);
            });

            // 12. Stale querySeq click is rejected
            await runCase('clicking result with stale querySeq does not activate', async () => {
                const acts = [];
                const rl = await openWithItems(acts, {seqOffset: -1});
                const [x, y] = centerOf(rl._records[0].row);
                await clickAt(x, y);
                assert(overlay.isOpen === true, `expected open, got isOpen=${overlay.isOpen}`);
                assert(acts.length === 0, `expected no activations, got ${JSON.stringify(acts)}`);
            });

            // 13. Keyboard navigation + Enter activates selected result once
            await runCase('keyboard Down and Enter closes and activates second result once', async () => {
                const acts = [];
                await openWithItems(acts);
                await pressKey(Clutter.KEY_Down, 60);
                await pressKey(Clutter.KEY_Return, 120);
                assert(overlay.isOpen === false, `expected closed, got isOpen=${overlay.isOpen}`);
                assert(JSON.stringify(acts) === '["item2"]', `expected ["item2"], got ${JSON.stringify(acts)}`);
            });

            // 14. Close-fade input pass-through (LUM-017)
            await runCase('picking hits row while open and bypasses backdrop during close fade', async () => {
                const acts = [];
                const rl = await openWithItems(acts);
                const row0 = rl._records[0].row;
                const [x, y] = centerOf(row0);
                const pickedOpen = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
                assert(pickedOpen === row0, `expected pickedOpen to be row0, got ${pickedOpen}`);
                overlay.close(false);
                const pickedClosing = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
                assert(
                    !pickedClosing || !overlay._backdrop.contains(pickedClosing),
                    `expected backdrop bypassed during close fade, got ${pickedClosing}`,
                );
            });

            print(`SUMMARY: ${passed} passed, ${failed} failed`);
        } catch (e) {
            print(`FAIL: harness error — ${e.stack ?? e}`);
            print('SUMMARY: 0 passed, 1 failed');
        } finally {
            print('TEST_DONE');
        }
    }
}
""")


def stage_extensions(root: str) -> dict[str, str]:
    data = os.path.join(root, "data")
    config = os.path.join(root, "config")
    cache = os.path.join(root, "cache")
    state = os.path.join(root, "state")
    lumon_dir = os.path.join(data, "gnome-shell", "extensions", UUID)
    harness_dir = os.path.join(data, "gnome-shell", "extensions", HARNESS_UUID)

    os.makedirs(os.path.join(lumon_dir, "src", "search"))
    os.makedirs(os.path.join(lumon_dir, "src", "preferences"))
    os.makedirs(os.path.join(lumon_dir, "schemas"))
    os.makedirs(os.path.join(lumon_dir, "icons", "hicolor", "scalable", "apps"))
    os.makedirs(harness_dir)
    os.makedirs(os.path.join(config, "glib-2.0", "settings"))
    os.makedirs(cache)
    os.makedirs(state)

    for name in ("metadata.json", "extension.js", "prefs.js", "stylesheet.css"):
        shutil.copy2(os.path.join(REPO_ROOT, name), lumon_dir)
    for sub in ("src", "src/search", "src/preferences"):
        src_dir = os.path.join(REPO_ROOT, sub)
        for filename in os.listdir(src_dir):
            if filename.endswith(".js"):
                shutil.copy2(os.path.join(src_dir, filename), os.path.join(lumon_dir, sub))
    shutil.copy2(
        os.path.join(REPO_ROOT, "schemas", "org.gnome.shell.extensions.lumon.gschema.xml"),
        os.path.join(lumon_dir, "schemas"),
    )
    shutil.copy2(
        os.path.join(REPO_ROOT, "schemas", "gschemas.compiled"),
        os.path.join(lumon_dir, "schemas"),
    )
    shutil.copy2(
        os.path.join(REPO_ROOT, "icons", "hicolor", "scalable", "apps", "uk.nachten.Lumon.svg"),
        os.path.join(lumon_dir, "icons", "hicolor", "scalable", "apps"),
    )

    with open(os.path.join(harness_dir, "metadata.json"), "w", encoding="utf-8") as f:
        f.write(
            '{"uuid":"'
            + HARNESS_UUID
            + '","name":"Lumon Click Test","description":"Ephemeral click test harness","shell-version":["51"]}\n'
        )
    with open(os.path.join(harness_dir, "extension.js"), "w", encoding="utf-8") as f:
        f.write(HARNESS_JS)

    keyfile = os.path.join(config, "glib-2.0", "settings", "keyfile")
    with open(keyfile, "w", encoding="utf-8") as f:
        f.write(
            "[org/gnome/shell]\n"
            "disable-user-extensions=false\n"
            f"enabled-extensions=['{UUID}', '{HARNESS_UUID}']\n"
        )

    env = os.environ.copy()
    env.pop("DISPLAY", None)
    env.pop("WAYLAND_DISPLAY", None)
    env["XDG_DATA_HOME"] = data
    env["XDG_CONFIG_HOME"] = config
    env["XDG_CACHE_HOME"] = cache
    env["XDG_STATE_HOME"] = state
    env["GSETTINGS_BACKEND"] = "keyfile"
    return env


def stop_process_group(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def main() -> int:
    schema_compiled = os.path.join(REPO_ROOT, "schemas", "gschemas.compiled")
    if not os.path.isfile(schema_compiled):
        print("FAIL: schemas/gschemas.compiled missing; run 'make schemas' first.", file=sys.stderr)
        return 1

    tmp_root = tempfile.mkdtemp(prefix="lumon-click-test-")
    proc = None
    saw_done = False
    summary_line = None
    passed_count = 0
    failed_count = 0

    try:
        env = stage_extensions(tmp_root)
        proc = subprocess.Popen(
            [
                "dbus-run-session",
                "--",
                "gnome-shell",
                "--headless",
                "--virtual-monitor",
                "1280x800",
                "--no-x11",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )

        deadline = time.monotonic() + TIMEOUT_SECONDS
        recent_lines = []
        assert proc.stdout is not None
        lines = queue.Queue()

        def read_output():
            try:
                for line in proc.stdout:
                    lines.put(line)
            finally:
                lines.put(None)

        threading.Thread(target=read_output, daemon=True).start()
        while time.monotonic() < deadline:
            try:
                line = lines.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if line is None:
                break
            stripped = line.rstrip("\n")
            recent_lines.append(stripped)
            if len(recent_lines) > 40:
                recent_lines.pop(0)
            if stripped.startswith(("PASS: ", "FAIL: ", "SUMMARY: ")):
                print(stripped, flush=True)
                if stripped.startswith("PASS: "):
                    passed_count += 1
                elif stripped.startswith("FAIL: "):
                    failed_count += 1
                elif stripped.startswith("SUMMARY: "):
                    summary_line = stripped
            if stripped == "TEST_DONE":
                saw_done = True
                break

        if not saw_done:
            print("FAIL: headless GNOME Shell click test timed out or exited early", file=sys.stderr)
            for tail in recent_lines[-15:]:
                print(f"  | {tail}", file=sys.stderr)
            return 1

        if failed_count > 0 or passed_count == 0 or not summary_line or "0 failed" not in summary_line:
            return 1

        return 0
    finally:
        if proc is not None:
            stop_process_group(proc)
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
