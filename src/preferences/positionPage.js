import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ANCHORS,
    POSITION_SETTING_KEYS,
    formatMonitorLabel,
    getAnchorAxes,
    isPositionDefault,
    normalizeAnchor,
    resetPositionSettings,
    runBatchedSettings,
} from '../positionMath.js';
import {presentPositionPreviewDialog} from './positionPreviewDialog.js';

const PREVIEW_DBUS_NAME = 'org.gnome.Shell';
const PREVIEW_DBUS_PATH = '/org/gnome/Shell/Extensions/Lumon';
const PREVIEW_DBUS_INTERFACE = 'org.gnome.Shell.Extensions.Lumon';

const ANCHOR_META = [
    {id: 'top-left', col: 0, row: 0, label: 'Top Left', halign: Gtk.Align.START, valign: Gtk.Align.START},
    {id: 'top-center', col: 1, row: 0, label: 'Top Center', halign: Gtk.Align.CENTER, valign: Gtk.Align.START},
    {id: 'top-right', col: 2, row: 0, label: 'Top Right', halign: Gtk.Align.END, valign: Gtk.Align.START},
    {id: 'center-left', col: 0, row: 1, label: 'Center Left', halign: Gtk.Align.START, valign: Gtk.Align.CENTER},
    {id: 'center', col: 1, row: 1, label: 'Center', halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER},
    {id: 'center-right', col: 2, row: 1, label: 'Center Right', halign: Gtk.Align.END, valign: Gtk.Align.CENTER},
    {id: 'bottom-left', col: 0, row: 2, label: 'Bottom Left', halign: Gtk.Align.START, valign: Gtk.Align.END},
    {id: 'bottom-center', col: 1, row: 2, label: 'Bottom Center', halign: Gtk.Align.CENTER, valign: Gtk.Align.END},
    {id: 'bottom-right', col: 2, row: 2, label: 'Bottom Right', halign: Gtk.Align.END, valign: Gtk.Align.END},
];

function enumerateConnectedMonitors() {
    const display = Gdk.Display.get_default();
    const listModel = display?.get_monitors?.() ?? null;
    if (!listModel)
        return {listModel: null, monitors: []};

    const raw = [];
    const nItems = listModel.get_n_items();
    for (let i = 0; i < nItems; i++) {
        const mon = listModel.get_item(i);
        if (!mon || (typeof mon.is_valid === 'function' && !mon.is_valid()))
            continue;

        const geo = mon.get_geometry();
        raw.push({
            index: i,
            connector: mon.get_connector?.() ?? '',
            manufacturer: mon.get_manufacturer?.() ?? '',
            model: mon.get_model?.() ?? '',
            description: mon.get_description?.() ?? '',
            width: geo?.width ?? 0,
            height: geo?.height ?? 0,
            scale: mon.get_scale?.() ?? mon.get_scale_factor?.() ?? 1,
        });
    }

    // Disambiguate identical display names by appending resolution when needed.
    const baseCounts = new Map();
    for (const item of raw) {
        const base = formatMonitorLabel({
            manufacturer: item.manufacturer,
            model: item.model,
            description: item.description,
            connector: item.connector,
            index: item.index,
        });
        baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }

    const monitors = raw.map(item => {
        const base = formatMonitorLabel({
            manufacturer: item.manufacturer,
            model: item.model,
            description: item.description,
            connector: item.connector,
            index: item.index,
        });
        return {
            ...item,
            label: formatMonitorLabel({
                ...item,
                duplicateBaseName: (baseCounts.get(base) ?? 0) > 1,
            }),
        };
    });

    return {listModel, monitors};
}

function bindIntSpinRow(settings, key, row, signalCleanups) {
    let syncing = false;
    const syncFromSettings = () => {
        const value = settings.get_int(key);
        if (Math.round(row.get_value()) !== value) {
            syncing = true;
            try {
                row.set_value(value);
            } finally {
                syncing = false;
            }
        }
    };

    const rowChangedId = row.connect('notify::value', () => {
        if (syncing)
            return;
        const value = Math.round(row.get_value());
        if (settings.get_int(key) !== value)
            settings.set_int(key, value);
    });

    const settingsChangedId = settings.connect(`changed::${key}`, syncFromSettings);
    syncFromSettings();

    signalCleanups.push(() => {
        row.disconnect(rowChangedId);
        settings.disconnect(settingsChangedId);
    });
}

function callLivePreview(callback) {
    Gio.DBus.session.call(
        PREVIEW_DBUS_NAME,
        PREVIEW_DBUS_PATH,
        PREVIEW_DBUS_INTERFACE,
        'PreviewPosition',
        null,
        new GLib.VariantType('(b)'),
        Gio.DBusCallFlags.NO_AUTO_START,
        1000,
        null,
        (conn, res) => {
            try {
                const reply = conn.call_finish(res);
                const [shown] = reply.deep_unpack();
                callback({ok: true, shown: Boolean(shown)});
            } catch (e) {
                callback({ok: false, error: e});
            }
        },
    );
}

/**
 * Builds Lumon's native Libadwaita Position preferences page.
 *
 * Strictly GTK4/GDK4/Libadwaita/Gio only — never imports GNOME Shell runtime modules.
 */
export function createPositionPage({
    settings,
    window,
    gettext: _,
    allowLivePreview = true,
}) {
    const signalCleanups = [];
    let destroyed = false;

    const page = new Adw.PreferencesPage({
        title: _('Position'),
        icon_name: 'video-display-symbolic',
    });

    // 1. Display group
    const displayGroup = new Adw.PreferencesGroup({
        title: _('Display'),
    });

    const monitorRow = new Adw.ComboRow({
        title: _('Monitor'),
        subtitle: _('Choose where Lumon appears'),
    });
    displayGroup.add(monitorRow);
    page.add(displayGroup);

    let monitorEntries = [];
    let connectedMonitors = [];
    let syncingMonitor = false;

    const rebuildMonitorModel = () => {
        syncingMonitor = true;
        try {
            const {monitors} = enumerateConnectedMonitors();
            connectedMonitors = monitors;

            const savedMode = settings.get_string('monitor-mode');
            const savedConnector = settings.get_string('monitor-connector');
            const savedIndex = settings.get_int('monitor-index');

            monitorEntries = [
                {mode: 'current', connector: '', index: -1, label: _('Current Monitor')},
                {mode: 'primary', connector: '', index: -1, label: _('Primary Monitor')},
            ];

            for (const mon of monitors) {
                monitorEntries.push({
                    mode: mon.connector ? 'connector' : 'index',
                    connector: mon.connector,
                    index: mon.index,
                    width: mon.width,
                    height: mon.height,
                    label: mon.label,
                });
            }

            let selectedIdx = 0;
            if (savedMode === 'primary') {
                selectedIdx = 1;
            } else if (savedMode === 'connector' && savedConnector) {
                const foundIdx = monitorEntries.findIndex(
                    e => e.mode === 'connector' && e.connector === savedConnector,
                );
                if (foundIdx >= 0) {
                    selectedIdx = foundIdx;
                } else {
                    selectedIdx = monitorEntries.length;
                    monitorEntries.push({
                        mode: 'connector',
                        connector: savedConnector,
                        index: -1,
                        label: `${savedConnector} (${_('Disconnected')})`,
                    });
                }
            } else if (savedMode === 'index') {
                const foundIdx = monitorEntries.findIndex(
                    e => (e.mode === 'index' || e.mode === 'connector') && e.index === savedIndex,
                );
                if (foundIdx >= 0) {
                    selectedIdx = foundIdx;
                } else {
                    selectedIdx = monitorEntries.length;
                    monitorEntries.push({
                        mode: 'index',
                        connector: '',
                        index: savedIndex,
                        label: `${_('Display')} ${savedIndex + 1} (${_('Disconnected')})`,
                    });
                }
            }

            const model = Gtk.StringList.new(monitorEntries.map(e => e.label));
            monitorRow.set_model(model);
            monitorRow.set_selected(selectedIdx);
        } finally {
            syncingMonitor = false;
        }
    };

    const monitorSelectedId = monitorRow.connect('notify::selected', () => {
        if (syncingMonitor)
            return;

        const entry = monitorEntries[monitorRow.get_selected()];
        if (!entry)
            return;

        runBatchedSettings(settings, target => {
            target.set_string('monitor-mode', entry.mode);
            if (entry.mode === 'connector')
                target.set_string('monitor-connector', entry.connector);
            else if (entry.mode === 'index')
                target.set_int('monitor-index', Math.max(0, entry.index));
        });
    });
    signalCleanups.push(() => monitorRow.disconnect(monitorSelectedId));

    const {listModel: monitorListModel} = enumerateConnectedMonitors();
    if (monitorListModel) {
        const itemsChangedId = monitorListModel.connect('items-changed', () => {
            rebuildMonitorModel();
        });
        signalCleanups.push(() => monitorListModel.disconnect(itemsChangedId));
    }

    for (const key of ['monitor-mode', 'monitor-connector', 'monitor-index']) {
        const id = settings.connect(`changed::${key}`, rebuildMonitorModel);
        signalCleanups.push(() => settings.disconnect(id));
    }
    rebuildMonitorModel();

    const getSelectedMonitorInfo = () => {
        const savedMode = settings.get_string('monitor-mode');
        const savedConnector = settings.get_string('monitor-connector');
        const savedIndex = settings.get_int('monitor-index');

        let mon = null;
        if (savedMode === 'connector' && savedConnector)
            mon = connectedMonitors.find(m => m.connector === savedConnector) ?? null;
        else if (savedMode === 'index')
            mon = connectedMonitors.find(m => m.index === savedIndex) ?? null;

        if (!mon)
            mon = connectedMonitors[0] ?? null;

        if (mon)
            return {width: mon.width, height: mon.height, label: mon.label};

        return {
            width: 1920,
            height: 1080,
            label: savedMode === 'primary' ? _('Primary Monitor') : _('Current Monitor'),
        };
    };

    // 2. Position group
    const positionGroup = new Adw.PreferencesGroup({
        title: _('Position'),
    });

    const anchorRow = new Adw.PreferencesRow({
        activatable: false,
        focusable: false,
    });

    const anchorOuter = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 10,
        margin_top: 12,
        margin_bottom: 12,
        margin_start: 12,
        margin_end: 12,
        halign: Gtk.Align.CENTER,
    });

    const monitorFrame = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        css_classes: ['card'],
        halign: Gtk.Align.CENTER,
    });

    const grid = new Gtk.Grid({
        row_homogeneous: true,
        column_homogeneous: true,
        row_spacing: 6,
        column_spacing: 6,
        margin_top: 10,
        margin_bottom: 10,
        margin_start: 10,
        margin_end: 10,
        accessible_role: Gtk.AccessibleRole.GROUP,
    });
    // Anchor buttons represent physical screen corners/edges even in RTL locales.
    grid.set_direction(Gtk.TextDirection.LTR);
    grid.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Screen Anchor')],
    );

    const anchorButtons = new Map();
    let firstButton = null;
    let syncingAnchors = false;

    for (const meta of ANCHOR_META) {
        const button = new Gtk.ToggleButton({
            width_request: 76,
            height_request: 40,
            tooltip_text: _(meta.label),
            css_classes: ['flat'],
        });
        button.set_direction(Gtk.TextDirection.LTR);
        button.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_(meta.label)],
        );

        // Use a subtle symbolic glyph aligned to each cell so button color
        // automatically follows light, dark, high-contrast, and accent styles.
        const glyph = new Gtk.Label({
            label: '▬',
            halign: meta.halign,
            valign: meta.valign,
            margin_top: 2,
            margin_bottom: 2,
            margin_start: 4,
            margin_end: 4,
            accessible_role: Gtk.AccessibleRole.PRESENTATION,
        });
        glyph.set_direction(Gtk.TextDirection.LTR);
        button.set_child(glyph);

        if (firstButton)
            button.set_group(firstButton);
        else
            firstButton = button;

        const toggledId = button.connect('toggled', () => {
            if (button.get_active()) {
                button.remove_css_class('flat');
                button.add_css_class('suggested-action');
            } else {
                button.remove_css_class('suggested-action');
                button.add_css_class('flat');
            }

            if (!syncingAnchors && button.get_active()) {
                if (settings.get_string('position-preset') !== meta.id)
                    settings.set_string('position-preset', meta.id);
            }
        });
        const clickedId = button.connect('clicked', () => {
            // Clicking the already-active Top Center button exits legacy 'custom'.
            if (!syncingAnchors &&
                button.get_active() &&
                settings.get_string('position-preset') === 'custom') {
                settings.set_string('position-preset', meta.id);
            }
        });

        signalCleanups.push(() => {
            button.disconnect(toggledId);
            button.disconnect(clickedId);
        });
        anchorButtons.set(meta.id, button);
        grid.attach(button, meta.col, meta.row, 1, 1);
    }

    const anchorCaption = new Gtk.Label({
        css_classes: ['dim-label', 'caption'],
        halign: Gtk.Align.CENTER,
    });
    grid.update_relation(
        [Gtk.AccessibleRelation.DESCRIBED_BY],
        [Gtk.AccessibleList.new_from_list([anchorCaption])],
    );

    monitorFrame.append(grid);
    anchorOuter.append(monitorFrame);
    anchorOuter.append(anchorCaption);
    anchorRow.set_child(anchorOuter);
    positionGroup.add(anchorRow);

    let syncingEdge = false;
    const edgeAdjustment = new Gtk.Adjustment({
        lower: 0,
        upper: 80,
        step_increment: 1,
        page_increment: 5,
        value: settings.get_int('top-margin-percent'),
    });

    const edgeDistanceRow = new Adw.SpinRow({
        title: _('Distance From Edge'),
        subtitle: _('Vertical distance from the selected screen edge'),
        adjustment: edgeAdjustment,
        digits: 0,
        numeric: false,
    });

    const edgeOutputId = edgeDistanceRow.connect('output', row => {
        row.set_text(`${Math.round(row.get_value())}%`);
        return true;
    });
    const edgeInputId = edgeDistanceRow.connect('input', row => {
        const raw = row.get_text().trim().replace(/%$/, '').trim();
        const val = Number(raw);
        if (raw === '' || !Number.isFinite(val))
            return [Gtk.INPUT_ERROR, 0];
        return [1, val];
    });
    const edgeValueChangedId = edgeDistanceRow.connect('notify::value', () => {
        if (syncingEdge)
            return;
        const value = Math.round(edgeDistanceRow.get_value());
        if (settings.get_string('position-preset') === 'custom') {
            runBatchedSettings(settings, target => {
                target.set_string('position-preset', 'top-center');
                target.set_int('top-margin-percent', value);
            });
        } else if (settings.get_int('top-margin-percent') !== value) {
            settings.set_int('top-margin-percent', value);
        }
    });
    const edgeSettingsChangedId = settings.connect('changed::top-margin-percent', () => {
        if (settings.get_string('position-preset') === 'custom')
            return;
        const value = settings.get_int('top-margin-percent');
        if (Math.round(edgeDistanceRow.get_value()) !== value) {
            syncingEdge = true;
            try {
                edgeDistanceRow.set_value(value);
            } finally {
                syncingEdge = false;
            }
        }
    });
    signalCleanups.push(() => {
        edgeDistanceRow.disconnect(edgeOutputId);
        edgeDistanceRow.disconnect(edgeInputId);
        edgeDistanceRow.disconnect(edgeValueChangedId);
        settings.disconnect(edgeSettingsChangedId);
    });

    positionGroup.add(edgeDistanceRow);
    page.add(positionGroup);

    const syncAnchorControls = () => {
        const rawPreset = settings.get_string('position-preset');
        const axes = getAnchorAxes(rawPreset);
        const canonical = normalizeAnchor(rawPreset);

        syncingAnchors = true;
        try {
            for (const id of ANCHORS) {
                const btn = anchorButtons.get(id);
                if (btn && btn.get_active() !== (id === canonical))
                    btn.set_active(id === canonical);
            }
        } finally {
            syncingAnchors = false;
        }

        const meta = ANCHOR_META.find(m => m.id === canonical);
        const directionText = axes.expandDirection === 'up'
            ? _('Expands upward')
            : _('Expands downward');
        const labelText = _(meta?.label ?? 'Top Center');
        anchorCaption.set_text(
            axes.isLegacyCustom
                ? `${labelText} (${_('Custom')}) — ${directionText}`
                : `${labelText} — ${directionText}`,
        );
        edgeDistanceRow.set_sensitive(axes.usesEdgeDistance);

        // Reflect effective 0% margin for legacy 'custom' without overwriting GSettings.
        const effectiveMargin = axes.isLegacyCustom
            ? 0
            : settings.get_int('top-margin-percent');
        if (Math.round(edgeDistanceRow.get_value()) !== effectiveMargin) {
            syncingEdge = true;
            try {
                edgeDistanceRow.set_value(effectiveMargin);
            } finally {
                syncingEdge = false;
            }
        }
    };

    const presetChangedId = settings.connect('changed::position-preset', syncAnchorControls);
    signalCleanups.push(() => settings.disconnect(presetChangedId));
    syncAnchorControls();

    // 3. Fine Tuning group
    const fineTuningGroup = new Adw.PreferencesGroup();
    const fineTuningRow = new Adw.ExpanderRow({
        title: _('Fine Tuning'),
        subtitle: _('Adjust the exact position of the runner'),
        expanded: false,
    });

    const offsetXAdjustment = new Gtk.Adjustment({
        lower: -2000,
        upper: 2000,
        step_increment: 1,
        page_increment: 10,
        value: settings.get_int('offset-x'),
    });
    const offsetXRow = new Adw.SpinRow({
        title: _('Horizontal Offset'),
        subtitle: _('Logical pixels (positive moves right, negative moves left)'),
        adjustment: offsetXAdjustment,
        digits: 0,
        numeric: true,
    });
    bindIntSpinRow(settings, 'offset-x', offsetXRow, signalCleanups);
    fineTuningRow.add_row(offsetXRow);

    const offsetYAdjustment = new Gtk.Adjustment({
        lower: -2000,
        upper: 2000,
        step_increment: 1,
        page_increment: 10,
        value: settings.get_int('offset-y'),
    });
    const offsetYRow = new Adw.SpinRow({
        title: _('Vertical Offset'),
        subtitle: _('Logical pixels (positive moves down, negative moves up)'),
        adjustment: offsetYAdjustment,
        digits: 0,
        numeric: true,
    });
    bindIntSpinRow(settings, 'offset-y', offsetYRow, signalCleanups);
    fineTuningRow.add_row(offsetYRow);

    fineTuningGroup.add(fineTuningRow);
    page.add(fineTuningGroup);

    // 4. Preview and Reset Actions group
    const actionsGroup = new Adw.PreferencesGroup();

    const previewRow = new Adw.ButtonRow({
        title: _('Preview Position'),
        start_icon_name: 'view-reveal-symbolic',
        tooltip_text: _('Preview Position'),
    });
    previewRow.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Preview Position')],
    );

    const previewActivatedId = previewRow.connect('activated', () => {
        if (!allowLivePreview) {
            presentPositionPreviewDialog({
                parentWindow: window,
                settings,
                getSelectedMonitorInfo,
                gettext: _,
            });
            return;
        }

        callLivePreview(({ok, shown}) => {
            if (destroyed)
                return;

            if (ok && shown)
                return;

            if (ok && !shown) {
                if (typeof window?.add_toast === 'function') {
                    window.add_toast(new Adw.Toast({
                        title: _('Lumon is already open'),
                        timeout: 2,
                    }));
                }
                return;
            }

            // Extension D-Bus preview unavailable (disabled/not yet reloaded):
            // fall back cleanly to the in-window schematic preview.
            presentPositionPreviewDialog({
                parentWindow: window,
                settings,
                getSelectedMonitorInfo,
                gettext: _,
            });
        });
    });
    signalCleanups.push(() => previewRow.disconnect(previewActivatedId));
    actionsGroup.add(previewRow);

    const resetRow = new Adw.ActionRow({
        title: _('Reset Position'),
        subtitle: _('Restore monitor, anchor, edge distance, and offsets to defaults'),
        activatable: false,
    });
    const resetButton = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
        tooltip_text: _('Reset Position'),
    });
    resetButton.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Reset Position')],
    );
    resetRow.add_suffix(resetButton);
    resetRow.set_activatable_widget(resetButton);
    // Keep clicking the row working while exposing a single Tab stop on resetButton.
    resetRow.set_focusable(false);

    const updateResetSensitivity = () => {
        const sensitive = !isPositionDefault(settings);
        resetButton.set_sensitive(sensitive);
        resetRow.set_sensitive(sensitive);
    };
    const performReset = () => {
        resetPositionSettings(settings);
    };

    const resetClickedId = resetButton.connect('clicked', performReset);
    signalCleanups.push(() => {
        resetButton.disconnect(resetClickedId);
    });

    for (const key of POSITION_SETTING_KEYS) {
        const id = settings.connect(`changed::${key}`, updateResetSensitivity);
        signalCleanups.push(() => settings.disconnect(id));
    }
    updateResetSensitivity();

    actionsGroup.add(resetRow);
    page.add(actionsGroup);

    const cleanup = () => {
        destroyed = true;
        for (const fn of signalCleanups)
            fn();
        signalCleanups.length = 0;
    };

    return {page, cleanup};
}
