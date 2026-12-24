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

const _promisifiedProtos = new WeakSet();

function defaultImportMalcontent() {
    return import('gi://Malcontent?version=0').then(mod => mod.default);
}

function defaultGetSystemBus(cancellable) {
    return new Promise((resolve, reject) => {
        Gio.DBus.get(Gio.BusType.SYSTEM, cancellable, (_src, res) => {
            try {
                resolve(Gio.DBus.get_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function isCancelledError(error) {
    return Boolean(
        error &&
        typeof error.matches === 'function' &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED),
    );
}

function isMalcontentUnavailableError(error) {
    if (!error)
        return false;

    const name = String(error.name ?? '');
    const message = String(error.message ?? '');
    return name === 'ImportError' ||
        /Typelib file for namespace ['"]?Malcontent/i.test(message) ||
        /Requiring Malcontent/i.test(message) ||
        /No module named ['"]?gi:\/\/Malcontent/i.test(message);
}

function isMalcontentDisabledError(Malcontent, error) {
    return Boolean(
        Malcontent?.ManagerError &&
        typeof error?.matches === 'function' &&
        error.matches(Malcontent.ManagerError, Malcontent.ManagerError.DISABLED),
    );
}

function ensureGetAppFilterPromisified(Malcontent) {
    const proto = Malcontent?.Manager?.prototype;
    if (!proto || _promisifiedProtos.has(proto))
        return;

    if (typeof proto.get_app_filter_async === 'function' &&
        typeof proto.get_app_filter_finish === 'function') {
        try {
            Gio._promisify(proto, 'get_app_filter_async', 'get_app_filter_finish');
        } catch {
            // Already promisified externally or mock provides a Promise directly.
        }
    }
    _promisifiedProtos.add(proto);
}

/**
 * Returns the current Unix user ID as a non-negative integer safe for guint32
 * D-Bus/Malcontent APIs, or null if unavailable.
 *
 * @returns {number|null}
 */
export function getCurrentUid() {
    try {
        const uid = new Gio.Credentials().get_unix_user();
        if (Number.isInteger(uid) && uid >= 0)
            return uid;
    } catch {
        // Fall through to null.
    }
    return null;
}

/**
 * Asynchronously loads, caches, and watches optional Malcontent parental
 * controls for the current user without blocking the GTK main thread.
 *
 * Fails closed (`isAppAllowed() === false`) while pending, on service errors,
 * or on per-application evaluation errors. Remains permissive only when
 * Malcontent is genuinely absent or parental controls are explicitly disabled.
 */
export class ParentalControlsClient {
    constructor({
        importMalcontent = defaultImportMalcontent,
        getUid = getCurrentUid,
        getSystemBus = defaultGetSystemBus,
        onChanged = null,
        onWarn = message => console.warn(message),
    } = {}) {
        this._importMalcontent = importMalcontent;
        this._getUid = getUid;
        this._getSystemBus = getSystemBus;
        this._onChanged = onChanged;
        this._onWarn = onWarn;

        this._malcontent = null;
        this._manager = null;
        this._appFilter = null;
        this._uid = null;
        this._status = 'pending';
        this._started = false;
        this._destroyed = false;
        this._requestSeq = 0;
        this._cancellable = null;
        this._filterChangedId = 0;
        this._lastErrorKey = null;
        this._evalWarned = false;
    }

    get status() {
        return this._status;
    }

    get uid() {
        return this._uid;
    }

    _warnOnce(key, message) {
        if (this._lastErrorKey === key)
            return;
        this._lastErrorKey = key;
        this._onWarn?.(message);
    }

    _isActiveRequest(reqSeq, cancellable) {
        return !this._destroyed &&
            reqSeq === this._requestSeq &&
            (!cancellable || !cancellable.is_cancelled());
    }

    _setState(status, appFilter = null) {
        const changed = this._status !== status || this._appFilter !== appFilter;
        this._status = status;
        this._appFilter = appFilter;
        if (status === 'ready' || status === 'disabled' || status === 'unavailable') {
            this._lastErrorKey = null;
            this._evalWarned = false;
        }
        if (changed && !this._destroyed)
            this._onChanged?.(status);
    }

    _cancelInFlight() {
        this._requestSeq++;
        const cancellable = this._cancellable;
        this._cancellable = null;
        if (cancellable) {
            try {
                cancellable.cancel();
            } catch {
                // Ignore cancellation errors.
            }
        }
    }

    async start() {
        if (this._destroyed || this._started)
            return;
        this._started = true;

        const uid = this._getUid();
        if (!Number.isInteger(uid) || uid < 0) {
            this._warnOnce('invalid-uid', '[Lumon] Failed to determine current user ID for parental controls.');
            this._setState('error', null);
            return;
        }
        this._uid = uid;

        const reqSeq = ++this._requestSeq;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        let Malcontent;
        try {
            Malcontent = await this._importMalcontent();
        } catch (e) {
            if (!this._isActiveRequest(reqSeq, cancellable))
                return;
            this._cancellable = null;
            if (isMalcontentUnavailableError(e)) {
                this._setState('unavailable', null);
                return;
            }
            this._warnOnce('import-error', `[Lumon] Failed to load parental controls module: ${e}`);
            this._setState('error', null);
            return;
        }

        if (!this._isActiveRequest(reqSeq, cancellable))
            return;

        if (!Malcontent || typeof Malcontent.Manager !== 'function') {
            this._cancellable = null;
            this._setState('unavailable', null);
            return;
        }

        this._malcontent = Malcontent;
        ensureGetAppFilterPromisified(Malcontent);

        let connection;
        try {
            connection = await this._getSystemBus(cancellable);
        } catch (e) {
            if (!this._isActiveRequest(reqSeq, cancellable) || isCancelledError(e))
                return;
            this._cancellable = null;
            this._warnOnce('dbus-error', '[Lumon] Failed to connect to system D-Bus for parental controls.');
            this._setState('error', null);
            return;
        }

        if (!this._isActiveRequest(reqSeq, cancellable))
            return;

        try {
            this._manager = new Malcontent.Manager({connection});
            if (typeof this._manager.connect === 'function') {
                this._filterChangedId = this._manager.connect(
                    'app-filter-changed',
                    (_mgr, changedUid) => {
                        if (!this._destroyed && changedUid === this._uid)
                            this.refresh();
                    },
                );
            }
        } catch (e) {
            this._cancellable = null;
            this._warnOnce('manager-error', '[Lumon] Failed to initialize parental controls manager.');
            this._setState('error', null);
            return;
        }

        this._cancellable = null;
        await this._fetchFilter();
    }

    async refresh() {
        if (this._destroyed || !this._manager || !this._malcontent || !Number.isInteger(this._uid))
            return;

        this._cancelInFlight();
        await this._fetchFilter();
    }

    async _fetchFilter() {
        const reqSeq = ++this._requestSeq;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        const flags = this._malcontent.ManagerGetValueFlags?.NONE ?? 0;

        try {
            const filter = await this._manager.get_app_filter_async(
                this._uid,
                flags,
                cancellable,
            );
            if (!this._isActiveRequest(reqSeq, cancellable))
                return;
            this._cancellable = null;
            if (!filter || typeof filter.is_appinfo_allowed !== 'function') {
                this._warnOnce('invalid-filter', '[Lumon] Received invalid parental controls filter.');
                this._setState('error', null);
                return;
            }
            this._setState('ready', filter);
        } catch (e) {
            if (!this._isActiveRequest(reqSeq, cancellable) || isCancelledError(e))
                return;
            this._cancellable = null;

            if (isMalcontentDisabledError(this._malcontent, e)) {
                this._setState('disabled', null);
                return;
            }

            const errCode = e?.code ?? 'unknown';
            this._warnOnce(
                `fetch-error:${errCode}`,
                '[Lumon] Failed to retrieve parental control restrictions.',
            );
            this._setState('error', null);
        }
    }

    isAppAllowed(appInfo) {
        if (this._status === 'unavailable' || this._status === 'disabled')
            return true;

        if (this._status !== 'ready' || !this._appFilter)
            return false;

        try {
            return Boolean(this._appFilter.is_appinfo_allowed(appInfo));
        } catch {
            if (!this._evalWarned) {
                this._evalWarned = true;
                this._onWarn?.('[Lumon] Failed to evaluate parental control restriction for an application.');
            }
            return false;
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancelInFlight();

        const manager = this._manager;
        const filterChangedId = this._filterChangedId;
        this._manager = null;
        this._filterChangedId = 0;
        if (filterChangedId && manager && typeof manager.disconnect === 'function') {
            try {
                manager.disconnect(filterChangedId);
            } catch {
                // Ignore disconnect errors on teardown.
            }
        }

        this._appFilter = null;
        this._malcontent = null;
        this._onChanged = null;
        this._onWarn = null;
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
 * Scans installed GNOME Shell search-provider `.ini` descriptors strictly
 * read-only, mirroring GNOME Shell 51's ui/remoteSearch.js discovery rules.
 *
 * @param {object} [options={}]
 * @param {ParentalControlsClient|null} [options.parentalControls=null]
 * @param {string[]|null} [options.providerDirs=null]
 * @param {Function} [options.lookupAppInfo]
 * @returns {Array<object>}
 */
export function scanRemoteProviders({
    parentalControls = null,
    providerDirs = null,
    lookupAppInfo = desktopId => GioUnix.DesktopAppInfo.new(desktopId),
} = {}) {
    const seenObjectPaths = new Set();
    const seenIds = new Set();
    const discovered = [];
    const dirs = Array.isArray(providerDirs) ? providerDirs : getSearchProviderDirs();

    for (const dirPath of dirs) {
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

        try {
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
                    const busName = keyfile.get_string(KEY_FILE_GROUP, 'BusName').trim();
                    if (!busName)
                        continue;

                    const objectPath = keyfile.get_string(KEY_FILE_GROUP, 'ObjectPath');
                    if (seenObjectPaths.has(objectPath))
                        continue;

                    const desktopId = keyfile.get_string(KEY_FILE_GROUP, 'DesktopId');
                    const appInfo = lookupAppInfo(desktopId);
                    if (!appInfo || !appInfo.should_show())
                        continue;

                    const appId = appInfo.get_id();
                    if (!appId || seenIds.has(appId))
                        continue;

                    // Omit restricted application providers entirely so neither
                    // their names nor icons are exposed through Preferences.
                    if (parentalControls && !parentalControls.isAppAllowed(appInfo))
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
                        parentalAllowed: true,
                    });
                } catch {
                    continue;
                }
            }
        } finally {
            try {
                enumerator.close(null);
            } catch {
                // Ignore enumerator close errors.
            }
        }
    }

    return discovered;
}

/**
 * Discovers installed GNOME Shell search providers strictly read-only,
 * mirroring GNOME Shell 51's ui/remoteSearch.js discovery rules.
 *
 * When a `parentalControls` client is provided, returns an empty result list
 * while pending or on verification errors so potentially restricted provider
 * metadata is never temporarily exposed, and omits restricted providers
 * completely once a filter is active.
 *
 * Strictly GTK/Gio only — never imports Shell runtime modules.
 *
 * @param {object} lumonSettings Gio.Settings instance for Lumon.
 * @param {{parentalControls?: ParentalControlsClient|null, providerDirs?: string[]|null, lookupAppInfo?: Function|null, scannedProviders?: Array<object>|null}} [options={}]
 * @returns {{all: Array<object>, activeIds: string[], status: string}}
 */
export function discoverRemoteProviders(
    lumonSettings,
    {
        parentalControls = null,
        providerDirs = null,
        lookupAppInfo = desktopId => GioUnix.DesktopAppInfo.new(desktopId),
        scannedProviders = null,
    } = {},
) {
    const status = parentalControls ? parentalControls.status : 'unavailable';
    if (status === 'pending' || status === 'error')
        return {all: [], activeIds: [], status};

    const discovered = Array.isArray(scannedProviders)
        ? scannedProviders
        : scanRemoteProviders({parentalControls, providerDirs, lookupAppInfo});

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

    const plan = resolveRemoteProviderPlan({
        discoveredProviders: discovered,
        gnomeSettings,
        lumonSettings: {
            followGnome: lumonSettings.get_boolean('follow-gnome-search-settings'),
            disabledProviders: lumonSettings.get_strv('disabled-providers'),
            providerOrder: lumonSettings.get_strv('provider-order'),
        },
    });

    return {
        ...plan,
        status,
    };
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
