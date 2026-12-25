#!/usr/bin/env -S gjs -m
/**
 * Standalone development preview launcher for Lumon's GTK4/Libadwaita preferences UI.
 *
 * Reuses the real preferences page builders directly from the repository source
 * with an isolated in-memory GSettings backend so host settings are never modified.
 *
 * Not included in the distributed extension package.
 */
import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

import {
    APPROVED_EASTER_EGG,
    LUMON_ICON_NAME,
    attachPreferencesMenu,
    presentAboutDialog,
    presentResetDefaultsDialog,
    registerExtensionIcons,
} from '../src/preferences/aboutDialog.js';
import {createGeneralPage} from '../src/preferences/generalPage.js';
import {createPositionPage} from '../src/preferences/positionPage.js';
import {presentPositionPreviewDialog} from '../src/preferences/positionPreviewDialog.js';
import {createProviderRow} from '../src/preferences/providerRow.js';
import {createSearchPage} from '../src/preferences/searchPage.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.lumon';
const PAGE_BUILDERS = [
    params => createGeneralPage(params),
    params => createPositionPage({...params, allowLivePreview: false}),
    params => createSearchPage(params),
];

function createIsolatedSettings(schemaDir) {
    const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
        schemaDir,
        Gio.SettingsSchemaSource.get_default(),
        false,
    );
    const schema = schemaSource.lookup(SCHEMA_ID, false);
    if (!schema)
        throw new Error(`Could not find schema "${SCHEMA_ID}" in ${schemaDir}`);

    const backend = Gio.memory_settings_backend_new();
    return Gio.Settings.new_full(schema, backend, null);
}

function loadRepoMetadata(repoRoot) {
    try {
        const path = GLib.build_filenamev([repoRoot, 'metadata.json']);
        const [ok, bytes] = GLib.file_get_contents(path);
        if (ok)
            return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        // Fallback below.
    }
    return {name: 'Lumon', version: 1, url: 'https://github.com/jhakuzi/Lumon'};
}

function buildWindow({app, settings, metadata, extensionDir}) {
    const window = new Adw.PreferencesWindow({
        application: app,
        title: 'Lumon — Preferences (Dev)',
        default_width: 580,
        default_height: 620,
    });

    const cleanups = [];
    let firstPage = null;
    for (const buildPage of PAGE_BUILDERS) {
        const {page, cleanup} = buildPage({
            settings,
            window,
            gettext: text => text,
        });
        if (!firstPage)
            firstPage = page;
        window.add(page);
        if (typeof cleanup === 'function')
            cleanups.push(cleanup);
    }

    const cleanupMenu = attachPreferencesMenu({
        window,
        settings,
        metadata,
        extensionDir,
        gettext: text => text,
        fallbackPage: firstPage,
    });
    cleanups.push(cleanupMenu);

    let cleanedUp = false;
    const runCleanup = () => {
        if (cleanedUp)
            return;
        cleanedUp = true;
        for (const fn of cleanups)
            fn();
        cleanups.length = 0;
    };

    window.connect('destroy', runCleanup);

    return {window, runCleanup};
}

function getRepoRoot() {
    const modulePath = GLib.filename_from_uri(import.meta.url)[0];
    const scriptsDir = GLib.path_get_dirname(modulePath);
    return GLib.path_get_dirname(scriptsDir);
}

const isSmokeTest = ARGV.includes('--smoke-test');
const repoRoot = getRepoRoot();
const schemaDir = GLib.build_filenamev([repoRoot, 'schemas']);
const metadata = loadRepoMetadata(repoRoot);
const settings = createIsolatedSettings(schemaDir);

const app = new Adw.Application({
    application_id: 'org.gnome.shell.extensions.lumon.PrefsDev',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

app.connect('activate', () => {
    const {window, runCleanup} = buildWindow({
        app,
        settings,
        metadata,
        extensionDir: repoRoot,
    });
    window.present();

    if (isSmokeTest) {
        const flush = () => {
            const context = GLib.MainContext.default();
            while (context.pending())
                context.iteration(false);
        };

        // Verify bundled SVG icon registers and resolves cleanly without duplicates.
        const iconCheck = registerExtensionIcons(repoRoot);
        if (!iconCheck.resolved || iconCheck.iconName !== LUMON_ICON_NAME)
            throw new Error(`Expected bundled icon ${LUMON_ICON_NAME} to resolve in ${iconCheck.iconsDir}`);

        // Exercise custom provider groups on the in-memory backend.
        settings.set_int('width', 760);
        settings.set_boolean('follow-gnome-search-settings', false);
        flush();

        // Exercise provider row context-menu construction, plain-text title rendering, and clean unparenting.
        const markupName = 'Files & <Folders> "Test" <b>Bold</b>';
        const testRow = createProviderRow({
            provider: {
                id: 'org.example.Test.desktop',
                name: markupName,
                icon: null,
                gnomeAllowed: true,
                effectiveEnabled: true,
                restrictionReason: null,
            },
            index: 1,
            upTarget: 0,
            downTarget: 2,
            interactive: true,
            gettext: text => text,
        });
        if (!testRow.popover)
            throw new Error('Expected movable provider row to expose a context menu popover');
        if (testRow.row.use_markup !== false || testRow.row.title !== markupName)
            throw new Error('Expected provider row to render external provider name as plain text');
        testRow.cleanup();
        flush();

        // Exercise Position Preview dialog.
        const previewDialog = presentPositionPreviewDialog({
            parentWindow: window,
            settings,
            getSelectedMonitorInfo: () => ({width: 2560, height: 1440, label: 'Test Monitor'}),
            gettext: text => text,
        });
        flush();
        previewDialog.force_close();
        flush();

        // Exercise About dialog icon and approved phrase.
        const aboutDialog = presentAboutDialog({
            parentWindow: window,
            metadata,
            extensionDir: repoRoot,
            gettext: text => text,
        });
        flush();
        if (aboutDialog.application_icon !== LUMON_ICON_NAME)
            throw new Error(`About dialog used unexpected icon: ${aboutDialog.application_icon}`);
        if (!aboutDialog.comments.includes(APPROVED_EASTER_EGG))
            throw new Error('About dialog missing approved phrase');
        aboutDialog.force_close();
        flush();

        // Exercise Reset confirmation cancellation (must NOT reset settings or enable delay mode).
        const resetDialog = presentResetDefaultsDialog({
            parentWindow: window,
            settings,
            gettext: text => text,
        });
        flush();
        resetDialog.force_close();
        flush();

        if (settings.get_int('width') !== 760)
            throw new Error('Cancelled reset dialog unexpectedly modified settings');
        if (settings.delay_apply)
            throw new Error('Shared settings unexpectedly entered delayed-apply mode');

        // LUM-007: Verify schema-valid extremes are accepted and NOT clamped or written back.
        for (const val of [340, 1500]) {
            settings.set_int('width', val);
            flush();
            if (settings.get_int('width') !== val)
                throw new Error(`Expected width=${val} to be preserved without clamping, got ${settings.get_int('width')}`);
        }
        settings.set_int('top-margin-percent', 65);
        flush();
        if (settings.get_int('top-margin-percent') !== 65)
            throw new Error(`Expected top-margin-percent=65 to be preserved, got ${settings.get_int('top-margin-percent')}`);

        // LUM-027: Verify legacy 'custom' shows effective 0% without overwriting top-margin-percent.
        settings.set_int('top-margin-percent', 40);
        settings.set_string('position-preset', 'custom');
        flush();
        if (settings.get_int('top-margin-percent') !== 40)
            throw new Error('Legacy custom preset must not overwrite top-margin-percent');
        const findWidgets = (root, predicate, acc = []) => {
            if (!root)
                return acc;
            if (predicate(root))
                acc.push(root);
            for (let child = root.get_first_child?.(); child; child = child.get_next_sibling?.())
                findWidgets(child, predicate, acc);
            return acc;
        };
        const themeRows = findWidgets(window, w => w instanceof Adw.ComboRow && w.title === 'Launcher Theme');
        if (themeRows.length !== 1 || themeRows[0].selected !== 0 ||
            settings.get_string('theme') !== 'system')
            throw new Error('Expected System theme to be selected by default');
        const themeRow = themeRows[0];
        if (themeRow.model.get_string(0) !== 'System (Default)' || themeRow.model.get_string(1) !== 'Lumon')
            throw new Error('Theme labels must match the persisted theme values');
        themeRow.selected = 1;
        flush();
        if (settings.get_string('theme') !== 'yaru-dark')
            throw new Error('Selecting Lumon must persist the theme preference');
        settings.reset('theme');
        flush();
        if (themeRow.selected !== 0 || settings.get_string('theme') !== 'system')
            throw new Error('Resetting theme must restore System default');
        settings.set_string('theme', 'yaru-dark');
        flush();
        if (themeRow.selected !== 1)
            throw new Error('External GSettings theme change must update the preference');
        themeRow.selected = 0;
        flush();
        if (settings.get_string('theme') !== 'system')
            throw new Error('Selecting default must restore native GNOME styling');

        for (const [title, key, initial, alternative] of [
            ['Search Field Shape', 'search-field-shape', 'pill', 'rounded'],
            ['Outer Corners', 'outer-corner-style', 'compact', 'soft'],
        ]) {
            const rows = findWidgets(window, w => w instanceof Adw.ComboRow && w.title === title);
            if (rows.length !== 1 || rows[0].selected !== 0 || settings.get_string(key) !== initial)
                throw new Error(`Expected default for ${title}`);
            const row = rows[0];
            row.selected = 1;
            flush();
            if (settings.get_string(key) !== alternative)
                throw new Error(`Selection did not persist for ${title}`);
            settings.reset(key);
            flush();
            if (row.selected !== 0 || settings.get_string(key) !== initial)
                throw new Error(`Reset did not update ${title}`);
            settings.set_string(key, alternative);
            flush();
            if (row.selected !== 1)
                throw new Error(`External settings change did not update ${title}`);
            row.selected = 0;
            flush();
            if (settings.get_string(key) !== initial)
                throw new Error(`Default did not persist for ${title}`);
        }

        const edgeRows = findWidgets(window, w => w instanceof Adw.SpinRow && w.title === 'Distance From Edge');
        if (edgeRows.length !== 1 || Math.round(edgeRows[0].get_value()) !== 0)
            throw new Error(`Expected Distance From Edge to show 0 for legacy custom, got ${edgeRows[0]?.get_value?.()}`);
        const customPreview = presentPositionPreviewDialog({
            parentWindow: window,
            settings,
            getSelectedMonitorInfo: () => ({width: 2560, height: 1440, label: 'Test Monitor'}),
            gettext: text => text,
        });
        flush();
        const customSummary = findWidgets(customPreview, w => w instanceof Gtk.Label && w.get_text().includes('Custom'));
        if (customSummary.length === 0 || !customSummary[0].get_text().includes('0%'))
            throw new Error('Expected Position Preview for legacy custom to show (Custom) and 0%');
        const previewAreas = findWidgets(customPreview, w => w instanceof Gtk.DrawingArea);
        if (previewAreas.length !== 1 || previewAreas[0].get_accessible_role() !== Gtk.AccessibleRole.IMG)
            throw new Error('Expected Position Preview DrawingArea to have IMG accessible role');
        customPreview.force_close();
        flush();
        // Clicking the already-active Top Center button exits legacy 'custom'.
        const topCenterButtons = findWidgets(
            window,
            w => w instanceof Gtk.ToggleButton && w.tooltip_text === 'Top Center',
        );
        if (topCenterButtons.length !== 1)
            throw new Error('Expected Top Center toggle button');
        topCenterButtons[0].emit('clicked');
        flush();
        if (settings.get_string('position-preset') !== 'top-center')
            throw new Error(`Expected clicking Top Center to exit legacy custom, got ${settings.get_string('position-preset')}`);

        // LUM-025: Anchor grid is physically LTR and Reset Position has single activatable stop.
        const anchorGrids = findWidgets(
            window,
            w => w instanceof Gtk.Grid && w.get_accessible_role() === Gtk.AccessibleRole.GROUP,
        );
        if (anchorGrids.length !== 1 || anchorGrids[0].get_direction() !== Gtk.TextDirection.LTR)
            throw new Error('Expected anchor grid to have GROUP role and LTR direction');
        const resetPosRows = findWidgets(window, w => w instanceof Adw.ActionRow && w.title === 'Reset Position');
        if (resetPosRows.length !== 1 || resetPosRows[0].focusable !== false)
            throw new Error('Expected Reset Position row to have focusable=false (single Tab stop)');

        // LUM-021: Fallback menu attaches to fallbackPage when no HeaderBar exists and detaches on cleanup.
        const fakeWindow = new Gtk.Window();
        const fallbackPage = new Adw.PreferencesPage({title: 'Fallback'});
        fakeWindow.set_child(fallbackPage);
        const cleanupFallback = attachPreferencesMenu({
            window: fakeWindow,
            settings,
            metadata,
            extensionDir: repoRoot,
            gettext: text => text,
            fallbackPage,
        });
        const fallbackGroups = findWidgets(fallbackPage, w => w instanceof Adw.PreferencesGroup && w.title === 'Lumon');
        if (fallbackGroups.length !== 1)
            throw new Error('Expected fallback PreferencesGroup when header bar is absent');
        cleanupFallback();
        const afterCleanupGroups = findWidgets(fallbackPage, w => w instanceof Adw.PreferencesGroup && w.title === 'Lumon');
        if (afterCleanupGroups.length !== 0)
            throw new Error('Expected fallback PreferencesGroup to be removed on cleanup');
        fakeWindow.destroy();

        runCleanup();
        window.destroy();
        print('Preferences preview smoke test passed');
        app.quit();
    }
});

app.run([]);
