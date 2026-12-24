import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as ParentalControlsManager from 'resource:///org/gnome/shell/misc/parentalControlsManager.js';
import * as RemoteSearch from 'resource:///org/gnome/shell/ui/remoteSearch.js';

import {AppSearchProvider} from './appSearchProvider.js';
import {
    DEFAULT_MAX_RESULTS_PER_PROVIDER,
    clampMaxResultsPerProvider,
    resolveRemoteProviderPlan,
} from './providerConfig.js';
import {RemoteSearchProviderAdapter} from './remoteSearchProvider.js';

const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const WATCHED_GNOME_KEYS = [
    'disable-external',
    'disabled',
    'enabled',
    'sort-order',
];
const WATCHED_LUMON_KEYS = [
    'follow-gnome-search-settings',
    'search-applications',
    'search-system-actions',
    'disabled-providers',
    'provider-order',
    'max-results-per-provider',
];

/**
 * Discovers and manages Lumon's search providers: the local AppSearchProvider
 * (with independent application / system-action filtering) followed by enabled
 * GNOME Shell remote search providers filtered and ordered according to GNOME
 * privacy rules and optional Lumon custom settings.
 */
export class ProviderRegistry {
    constructor({settings = null, onProvidersChanged = null} = {}) {
        this._settings = settings;
        this._onProvidersChanged = onProvidersChanged;
        this._appProvider = null;
        this._gnomeRemotePool = new Map();
        this._effectiveProviders = [];
        this._searchSettings = null;
        this._appSystem = null;
        this._parentalControls = null;
        this._gnomeSignalIds = [];
        this._lumonSignalIds = [];
        this._installedChangedId = 0;
        this._appFilterChangedId = 0;
        this._reloadIdleId = 0;
        this._pendingReloadGnome = false;
        this._pendingNeedsRequery = false;

        try {
            this._appProvider = new AppSearchProvider();
            this._searchSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
            this._appSystem = Shell.AppSystem.get_default();
            this._parentalControls = ParentalControlsManager.getDefault();

            for (const key of WATCHED_GNOME_KEYS) {
                const id = this._searchSettings.connect(
                    `changed::${key}`,
                    () => this._scheduleApply({
                        reloadGnome: key !== 'sort-order',
                        needsRequery: key !== 'sort-order',
                    }),
                );
                this._gnomeSignalIds.push(id);
            }

            if (this._settings) {
                const customOnlyKeys = new Set([
                    'search-applications',
                    'search-system-actions',
                    'disabled-providers',
                    'provider-order',
                ]);
                for (const key of WATCHED_LUMON_KEYS) {
                    const id = this._settings.connect(
                        `changed::${key}`,
                        () => {
                            if (customOnlyKeys.has(key) &&
                                this._settings.get_boolean('follow-gnome-search-settings')) {
                                return;
                            }
                            this._scheduleApply({
                                reloadGnome: false,
                                needsRequery: key !== 'provider-order',
                            });
                        },
                    );
                    this._lumonSignalIds.push(id);
                }
            }

            this._installedChangedId = this._appSystem.connect(
                'installed-changed',
                () => this._scheduleApply({reloadGnome: true, needsRequery: true}),
            );

            this._appFilterChangedId = this._parentalControls.connect(
                'app-filter-changed',
                () => this._scheduleApply({reloadGnome: true, needsRequery: true}),
            );

            this._reloadGnomePool();
            this._recomputeEffectiveProviders({notify: false, needsRequery: false});
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _scheduleApply({reloadGnome = false, needsRequery = false} = {}) {
        this._pendingReloadGnome = this._pendingReloadGnome || reloadGnome;
        this._pendingNeedsRequery = this._pendingNeedsRequery || needsRequery;

        if (this._reloadIdleId)
            return;

        this._reloadIdleId = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
            this._reloadIdleId = 0;
            const doReloadGnome = this._pendingReloadGnome;
            const doRequery = this._pendingNeedsRequery;
            this._pendingReloadGnome = false;
            this._pendingNeedsRequery = false;

            if (doReloadGnome)
                this._reloadGnomePool();
            this._recomputeEffectiveProviders({notify: true, needsRequery: doRequery});
            return GLib.SOURCE_REMOVE;
        });
    }

    _getMaxResultsPerProvider() {
        return this._settings
            ? clampMaxResultsPerProvider(this._settings.get_int('max-results-per-provider'))
            : DEFAULT_MAX_RESULTS_PER_PROVIDER;
    }

    _reloadGnomePool() {
        if (!this._searchSettings)
            return;

        for (const adapter of this._gnomeRemotePool.values())
            adapter.destroy();
        this._gnomeRemotePool.clear();

        let loaded = [];
        try {
            loaded = RemoteSearch.loadRemoteSearchProviders(this._searchSettings);
        } catch (e) {
            console.error(`[Lumon] Failed to load remote search providers: ${e}`);
            loaded = [];
        }

        const maxResults = this._getMaxResultsPerProvider();
        const seenIds = new Set([this._appProvider?.id]);

        for (const rawProvider of loaded) {
            if (!rawProvider?.id || seenIds.has(rawProvider.id))
                continue;

            if (rawProvider.appInfo &&
                this._parentalControls &&
                !this._parentalControls.shouldShowApp(rawProvider.appInfo)) {
                continue;
            }

            seenIds.add(rawProvider.id);
            this._gnomeRemotePool.set(
                rawProvider.id,
                new RemoteSearchProviderAdapter(rawProvider, {maxResults}),
            );
        }
    }

    _recomputeEffectiveProviders({notify = true, needsRequery = false} = {}) {
        const followGnome = this._settings
            ? this._settings.get_boolean('follow-gnome-search-settings')
            : true;
        const maxResults = this._getMaxResultsPerProvider();

        const searchApplications = followGnome || !this._settings
            ? true
            : this._settings.get_boolean('search-applications');
        const searchSystemActions = followGnome || !this._settings
            ? true
            : this._settings.get_boolean('search-system-actions');

        this._appProvider?.setOptions({searchApplications, searchSystemActions});

        const disabledProviders = this._settings
            ? this._settings.get_strv('disabled-providers')
            : [];
        const providerOrder = this._settings
            ? this._settings.get_strv('provider-order')
            : [];

        const discovered = [];
        for (const adapter of this._gnomeRemotePool.values()) {
            adapter.setMaxResults(maxResults);
            discovered.push({
                id: adapter.id,
                name: adapter.displayName,
                defaultEnabled: adapter.defaultEnabled,
                parentalAllowed: true,
            });
        }

        // Pool adapters are already filtered by RemoteSearch.loadRemoteSearchProviders
        // and ParentalControlsManager; pass empty disabled/enabled lists here so we
        // apply Lumon's subordinate custom filtering & ordering deterministically.
        const gnomeSortOrder = this._searchSettings
            ? this._searchSettings.get_strv('sort-order')
            : [];
        const gnomeDisableExternal = this._searchSettings
            ? this._searchSettings.get_boolean('disable-external')
            : false;

        const plan = resolveRemoteProviderPlan({
            discoveredProviders: discovered,
            gnomeSettings: {
                disableExternal: gnomeDisableExternal,
                disabled: [],
                enabled: Array.from(this._gnomeRemotePool.keys()),
                sortOrder: gnomeSortOrder,
            },
            lumonSettings: {
                followGnome,
                disabledProviders,
                providerOrder,
            },
        });

        const nextEffective = [];
        if (this._appProvider && (searchApplications || searchSystemActions))
            nextEffective.push(this._appProvider);

        for (const id of plan.activeIds) {
            const adapter = this._gnomeRemotePool.get(id);
            if (adapter)
                nextEffective.push(adapter);
        }

        this._effectiveProviders = nextEffective;

        if (notify) {
            this._onProvidersChanged?.(this.getProviders(), {
                localCapabilities: this.getLocalCapabilities(),
                needsRequery,
            });
        }
    }

    getLocalCapabilities() {
        return {
            searchApplications: Boolean(this._appProvider?.searchApplications),
            searchSystemActions: Boolean(this._appProvider?.searchSystemActions),
        };
    }

    getProviders() {
        return [...this._effectiveProviders];
    }

    destroy() {
        const reloadIdleId = this._reloadIdleId;
        this._reloadIdleId = 0;
        if (reloadIdleId) {
            try {
                GLib.source_remove(reloadIdleId);
            } catch (e) {
                console.warn(`[Lumon] Failed to remove provider registry idle source: ${e}`);
            }
        }

        const gnomeSignalIds = this._gnomeSignalIds;
        this._gnomeSignalIds = [];
        const searchSettings = this._searchSettings;
        if (searchSettings) {
            for (const id of gnomeSignalIds) {
                try {
                    searchSettings.disconnect(id);
                } catch (e) {
                    console.warn(`[Lumon] Failed to disconnect GNOME search signal: ${e}`);
                }
            }
        }

        const lumonSignalIds = this._lumonSignalIds;
        this._lumonSignalIds = [];
        const settings = this._settings;
        if (settings) {
            for (const id of lumonSignalIds) {
                try {
                    settings.disconnect(id);
                } catch (e) {
                    console.warn(`[Lumon] Failed to disconnect Lumon search signal: ${e}`);
                }
            }
        }

        const installedChangedId = this._installedChangedId;
        this._installedChangedId = 0;
        if (installedChangedId && this._appSystem) {
            try {
                this._appSystem.disconnect(installedChangedId);
            } catch (e) {
                console.warn(`[Lumon] Failed to disconnect installed-changed: ${e}`);
            }
        }

        const appFilterChangedId = this._appFilterChangedId;
        this._appFilterChangedId = 0;
        if (appFilterChangedId && this._parentalControls) {
            try {
                this._parentalControls.disconnect(appFilterChangedId);
            } catch (e) {
                console.warn(`[Lumon] Failed to disconnect app-filter-changed: ${e}`);
            }
        }

        for (const adapter of this._gnomeRemotePool.values()) {
            try {
                adapter.destroy();
            } catch (e) {
                console.warn(`[Lumon] Failed to destroy remote provider adapter: ${e}`);
            }
        }
        this._gnomeRemotePool.clear();
        this._effectiveProviders = [];

        const appProvider = this._appProvider;
        this._appProvider = null;
        if (appProvider) {
            try {
                appProvider.destroy();
            } catch (e) {
                console.warn(`[Lumon] Failed to destroy app search provider: ${e}`);
            }
        }

        this._searchSettings = null;
        this._settings = null;
        this._appSystem = null;
        this._parentalControls = null;
        this._onProvidersChanged = null;
    }
}
