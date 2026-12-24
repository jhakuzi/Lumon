import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

import {resolveRemoteProviderPlan} from '../search/providerConfig.js';

const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const KEY_FILE_GROUP = 'Shell Search Provider';
const WATCHED_GNOME_KEYS = [
    'disable-external',
    'disabled',
    'enabled',
    'sort-order',
];

function createParentalFilter() {
    try {
        const Malcontent = imports.gi.Malcontent;
        const manager = new Malcontent.Manager({
            connection: Gio.DBus.system,
        });
        const appFilter = manager.get_app_filter(
            -1,
            Malcontent.ManagerGetValueFlags.NONE,
            null,
        );
        return appInfo => {
            try {
                return appFilter.is_appinfo_allowed(appInfo);
            } catch {
                return true;
            }
        };
    } catch {
        return () => true;
    }
}

function getSearchProviderDirs() {
    const dirs = [];
    const seen = new Set();
    for (const dataDir of GLib.get_system_data_dirs()) {
        const path = GLib.build_filenamev([dataDir, 'gnome-shell', 'search-providers']);
        if (seen.has(path))
            continue;
        seen.add(path);
        dirs.push(path);
    }
    return dirs;
}

/**
 * Discovers installed GNOME Shell search providers strictly read-only,
 * mirroring GNOME Shell 51's ui/remoteSearch.js discovery rules.
 *
 * Strictly GTK/Gio only — never imports Shell runtime modules.
 *
 * @param {object} lumonSettings Gio.Settings instance for Lumon.
 * @returns {{all: Array<object>, activeIds: string[]}}
 */
export function discoverRemoteProviders(lumonSettings) {
    const seenObjectPaths = new Set();
    const seenIds = new Set();
    const discovered = [];
    const isParentalAllowed = createParentalFilter();

    for (const dirPath of getSearchProviderDirs()) {
        const dir = Gio.File.new_for_path(dirPath);
        let enumerator;
        try {
            enumerator = dir.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                null,
            );
        } catch {
            continue;
        }

        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name || !name.endsWith('.ini'))
                continue;

            const filePath = GLib.build_filenamev([dirPath, name]);
            const keyfile = new GLib.KeyFile();
            try {
                keyfile.load_from_file(filePath, GLib.KeyFileFlags.NONE);
            } catch {
                continue;
            }

            if (!keyfile.has_group(KEY_FILE_GROUP))
                continue;

            try {
                const objectPath = keyfile.get_string(KEY_FILE_GROUP, 'ObjectPath');
                if (seenObjectPaths.has(objectPath))
                    continue;

                const desktopId = keyfile.get_string(KEY_FILE_GROUP, 'DesktopId');
                const appInfo = GioUnix.DesktopAppInfo.new(desktopId);
                if (!appInfo || !appInfo.should_show())
                    continue;

                const appId = appInfo.get_id();
                if (!appId || seenIds.has(appId))
                    continue;

                let defaultEnabled = true;
                try {
                    defaultEnabled = !keyfile.get_boolean(KEY_FILE_GROUP, 'DefaultDisabled');
                } catch {
                    // Key is optional; defaults to true (matching GNOME Shell).
                }

                seenObjectPaths.add(objectPath);
                seenIds.add(appId);
                discovered.push({
                    id: appId,
                    name: appInfo.get_name() || appId,
                    icon: appInfo.get_icon?.() ?? null,
                    defaultEnabled,
                    parentalAllowed: isParentalAllowed(appInfo),
                });
            } catch {
                continue;
            }
        }
    }

    let gnomeSettings = {
        disableExternal: false,
        disabled: [],
        enabled: [],
        sortOrder: [],
    };
    try {
        const gs = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        gnomeSettings = {
            disableExternal: gs.get_boolean('disable-external'),
            disabled: gs.get_strv('disabled'),
            enabled: gs.get_strv('enabled'),
            sortOrder: gs.get_strv('sort-order'),
        };
    } catch {
        // Fallback to empty GNOME settings if schema is unavailable.
    }

    return resolveRemoteProviderPlan({
        discoveredProviders: discovered,
        gnomeSettings,
        lumonSettings: {
            followGnome: lumonSettings.get_boolean('follow-gnome-search-settings'),
            disabledProviders: lumonSettings.get_strv('disabled-providers'),
            providerOrder: lumonSettings.get_strv('provider-order'),
        },
    });
}

/**
 * Watches GNOME search settings, installed applications, and search-provider
 * directories for live updates inside preferences.
 *
 * @param {Function} onChanged Callback invoked when provider sources change.
 * @returns {Function} Cleanup function disconnecting all listeners and monitors.
 */
export function watchProviderSources(onChanged) {
    const cleanups = [];

    try {
        const gnomeSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        const ids = WATCHED_GNOME_KEYS.map(key =>
            gnomeSettings.connect(`changed::${key}`, () => onChanged()),
        );
        cleanups.push(() => {
            for (const id of ids)
                gnomeSettings.disconnect(id);
        });
    } catch {
        // Ignore if schema missing.
    }

    try {
        const monitor = Gio.AppInfoMonitor.get();
        const id = monitor.connect('changed', () => onChanged());
        cleanups.push(() => monitor.disconnect(id));
    } catch {
        // Ignore if unavailable.
    }

    for (const dirPath of getSearchProviderDirs()) {
        const dir = Gio.File.new_for_path(dirPath);
        if (!dir.query_exists(null))
            continue;

        try {
            const fileMonitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            const id = fileMonitor.connect('changed', () => onChanged());
            cleanups.push(() => {
                fileMonitor.disconnect(id);
                fileMonitor.cancel();
            });
        } catch {
            // Ignore unreadable directories.
        }
    }

    return () => {
        for (const fn of cleanups)
            fn();
        cleanups.length = 0;
    };
}
