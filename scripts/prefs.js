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

import {createGeneralPage} from '../src/preferences/generalPage.js';
import {createPositionPage} from '../src/preferences/positionPage.js';
import {presentPositionPreviewDialog} from '../src/preferences/positionPreviewDialog.js';

const SCHEMA_ID = 'org.gnome.shell.extensions.lumon';
const PAGE_BUILDERS = [
    params => createGeneralPage(params),
    params => createPositionPage({...params, allowLivePreview: false}),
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

function buildWindow({app, settings}) {
    const window = new Adw.PreferencesWindow({
        application: app,
        title: 'Lumon — Preferences (Dev)',
        default_width: 580,
        default_height: 620,
    });

    const cleanups = [];
    for (const buildPage of PAGE_BUILDERS) {
        const {page, cleanup} = buildPage({
            settings,
            window,
            gettext: text => text,
        });
        window.add(page);
        if (typeof cleanup === 'function')
            cleanups.push(cleanup);
    }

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

function getRepoSchemaDir() {
    const modulePath = GLib.filename_from_uri(import.meta.url)[0];
    const scriptsDir = GLib.path_get_dirname(modulePath);
    const repoRoot = GLib.path_get_dirname(scriptsDir);
    return GLib.build_filenamev([repoRoot, 'schemas']);
}

const isSmokeTest = ARGV.includes('--smoke-test');
const schemaDir = getRepoSchemaDir();
const settings = createIsolatedSettings(schemaDir);

const app = new Adw.Application({
    application_id: 'org.gnome.shell.extensions.lumon.PrefsDev',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});

app.connect('activate', () => {
    const {window, runCleanup} = buildWindow({app, settings});
    window.present();

    if (isSmokeTest) {
        const previewDialog = presentPositionPreviewDialog({
            parentWindow: window,
            settings,
            getSelectedMonitorInfo: () => ({width: 2560, height: 1440, label: 'Test Monitor'}),
            gettext: text => text,
        });

        const context = GLib.MainContext.default();
        while (context.pending())
            context.iteration(false);

        previewDialog.force_close();
        while (context.pending())
            context.iteration(false);

        runCleanup();
        window.destroy();
        print('Preferences preview smoke test passed');
        app.quit();
    }
});

app.run([]);
