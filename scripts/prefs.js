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

    window.connect('close-request', () => {
        runCleanup();
        return false;
    });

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

        runCleanup();
        window.destroy();
        print('Preferences preview smoke test passed');
        app.quit();
    }
});

app.run([]);
