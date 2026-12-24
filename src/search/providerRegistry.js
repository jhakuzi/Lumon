import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import * as ParentalControlsManager from 'resource:///org/gnome/shell/misc/parentalControlsManager.js';
import * as RemoteSearch from 'resource:///org/gnome/shell/ui/remoteSearch.js';

import {AppSearchProvider} from './appSearchProvider.js';
import {RemoteSearchProviderAdapter} from './remoteSearchProvider.js';

const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const WATCHED_SETTINGS_KEYS = [
    'disable-external',
    'disabled',
    'enabled',
    'sort-order',
];

/**
 * Discovers and manages Lumon's search providers: the local AppSearchProvider
 * followed by enabled GNOME Shell remote search providers in the order
 * configured in org.gnome.desktop.search-providers.
 */
export class ProviderRegistry {
    constructor({onProvidersChanged} = {}) {
        this._onProvidersChanged = onProvidersChanged ?? null;
        this._appProvider = new AppSearchProvider();
        this._remoteProviders = [];
        this._searchSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        this._appSystem = Shell.AppSystem.get_default();
        this._parentalControls = ParentalControlsManager.getDefault();
        this._settingsSignalIds = [];

        for (const key of WATCHED_SETTINGS_KEYS) {
            const id = this._searchSettings.connect(
                `changed::${key}`,
                () => this._reloadRemoteProviders(),
            );
            this._settingsSignalIds.push(id);
        }

        this._installedChangedId = this._appSystem.connect(
            'installed-changed',
            () => this._reloadRemoteProviders(),
        );

        this._appFilterChangedId = this._parentalControls.connect(
            'app-filter-changed',
            () => this._reloadRemoteProviders(),
        );

        this._reloadRemoteProviders(false);
    }

    _reloadRemoteProviders(notify = true) {
        if (!this._searchSettings)
            return;

        for (const adapter of this._remoteProviders)
            adapter.destroy();
        this._remoteProviders = [];

        let loaded = [];
        try {
            loaded = RemoteSearch.loadRemoteSearchProviders(this._searchSettings);
        } catch (e) {
            console.error(`[Lumon] Failed to load remote search providers: ${e}`);
            loaded = [];
        }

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
            this._remoteProviders.push(new RemoteSearchProviderAdapter(rawProvider));
        }

        if (notify)
            this._onProvidersChanged?.(this.getProviders());
    }

    getProviders() {
        const list = [];
        if (this._appProvider)
            list.push(this._appProvider);

        for (const provider of this._remoteProviders)
            list.push(provider);

        return list;
    }

    destroy() {
        if (this._searchSettings) {
            for (const id of this._settingsSignalIds)
                this._searchSettings.disconnect(id);
        }
        this._settingsSignalIds = [];

        if (this._installedChangedId && this._appSystem) {
            this._appSystem.disconnect(this._installedChangedId);
            this._installedChangedId = 0;
        }

        if (this._appFilterChangedId && this._parentalControls) {
            this._parentalControls.disconnect(this._appFilterChangedId);
            this._appFilterChangedId = 0;
        }

        for (const adapter of this._remoteProviders)
            adapter.destroy();
        this._remoteProviders = [];

        if (this._appProvider) {
            this._appProvider.destroy();
            this._appProvider = null;
        }

        this._searchSettings = null;
        this._appSystem = null;
        this._parentalControls = null;
        this._onProvidersChanged = null;
    }
}
