import Shell from 'gi://Shell';
import St from 'gi://St';

import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';

import {makeResultKey} from './reconciler.js';

const MAX_DISPLAY_RESULTS = 10;

function sanitizeSingleLine(value) {
    if (value === null || value === undefined)
        return '';

    return String(value).replace(/\s*\r?\n+\s*/g, ' ').trim();
}

/**
 * Isolated adapter around GNOME Shell 51's native AppSearchProvider,
 * Shell.AppSystem, and SystemActions.
 *
 * Avoids AppSearchProvider.createResultObject() so result activation never
 * touches Main.overview.
 */
export class AppSearchProvider {
    constructor({searchApplications = true, searchSystemActions = true} = {}) {
        this.id = 'applications';
        this.isRemote = false;
        this._searchApplications = Boolean(searchApplications);
        this._searchSystemActions = Boolean(searchSystemActions);
        this._provider = new AppDisplay.AppSearchProvider();
        this._appSys = Shell.AppSystem.get_default();
        this._systemActions = SystemActions.getDefault();
    }

    get searchApplications() {
        return this._searchApplications;
    }

    get searchSystemActions() {
        return this._searchSystemActions;
    }

    setOptions({searchApplications = true, searchSystemActions = true} = {}) {
        this._searchApplications = Boolean(searchApplications);
        this._searchSystemActions = Boolean(searchSystemActions);
    }

    /**
     * Searches installed applications (including Flatpaks) and native system actions.
     * Returns the full valid ID set separately from display-limited items so
     * subsequent subsearch refinements are never truncated prematurely.
     *
     * @param {string[]} terms Tokenized search terms.
     * @param {Gio.Cancellable} cancellable Cancellation handle for the request.
     * @param {string[]|null} [previousIds=null] Previous IDs for subsearch refinement.
     * @param {{localFilter?: string|null}} [options={}] Optional per-query local filter.
     * @returns {Promise<{ids: string[], items: object[]}>}
     */
    async search(terms, cancellable, previousIds = null, options = {}) {
        const allowApps = this._searchApplications;
        const allowActions = options?.localFilter === 'apps-only'
            ? false
            : this._searchSystemActions;

        if (!this._provider || !this._appSys || !this._systemActions ||
            (!allowApps && !allowActions) || cancellable?.is_cancelled()) {
            return {ids: [], items: []};
        }

        const rawIds = previousIds && previousIds.length > 0
            ? await this._provider.getSubsearchResultSet(previousIds, terms, cancellable)
            : await this._provider.getInitialResultSet(terms, cancellable);

        if (cancellable?.is_cancelled() || !Array.isArray(rawIds) || rawIds.length === 0)
            return {ids: [], items: []};

        // Keep full valid ID set for subsearch while filtering disabled local
        // categories BEFORE applying display limits so disabled types never
        // consume visible result slots.
        const fullValidIds = rawIds.filter(
            id => typeof id === 'string' &&
                (!id.endsWith('.desktop') || this._appSys.lookup_app(id) !== null),
        );

        const filteredIds = fullValidIds.filter(id =>
            id.endsWith('.desktop') ? allowApps : allowActions,
        );

        if (filteredIds.length === 0)
            return {ids: fullValidIds, items: []};

        const displayIds = this._provider.filterResults
            ? this._provider.filterResults(filteredIds, MAX_DISPLAY_RESULTS)
            : filteredIds.slice(0, MAX_DISPLAY_RESULTS);

        if (displayIds.length === 0)
            return {ids: fullValidIds, items: []};

        const metas = await this._provider.getResultMetas(displayIds, cancellable);
        if (cancellable?.is_cancelled() || !Array.isArray(metas))
            return {ids: fullValidIds, items: []};

        const items = [];
        for (const meta of metas) {
            if (!meta?.id || typeof meta.id !== 'string')
                continue;

            const key = makeResultKey(this.id, meta.id);

            if (meta.id.endsWith('.desktop')) {
                const app = this._appSys.lookup_app(meta.id);
                if (!app)
                    continue;

                const name = sanitizeSingleLine(meta.name ?? app.get_name()) || meta.id;
                const rawDesc = sanitizeSingleLine(app.get_description());
                const description = rawDesc && rawDesc !== name ? rawDesc : '';

                items.push({
                    key,
                    id: meta.id,
                    providerId: this.id,
                    name,
                    description,
                    iconSignature: `app:${meta.id}`,
                    createIcon: size => app.create_icon_texture(size),
                    activate: () => this._activateApp(meta.id),
                });
            } else {
                const iconName = this._systemActions.getIconName(meta.id) || 'system-run-symbolic';
                const name = sanitizeSingleLine(meta.name ?? this._systemActions.getName(meta.id)) || meta.id;

                items.push({
                    key,
                    id: meta.id,
                    providerId: this.id,
                    name,
                    description: '',
                    iconSignature: `sys:${meta.id}:${iconName}`,
                    createIcon: size => new St.Icon({
                        icon_name: iconName,
                        icon_size: size,
                        style_class: 'lumon-result-icon',
                    }),
                    activate: () => this._activateSystemAction(meta.id),
                });
            }
        }

        return {ids: fullValidIds, items};
    }

    _activateApp(id) {
        try {
            const app = this._appSys?.lookup_app(id);
            if (!app) {
                console.warn('[Lumon] Application not found for activation');
                return false;
            }

            app.activate();
            return true;
        } catch (e) {
            console.error(`[Lumon] Failed to activate application: ${e}`);
            return false;
        }
    }

    _activateSystemAction(id) {
        try {
            if (!this._systemActions) {
                console.warn('[Lumon] SystemActions unavailable for activation');
                return false;
            }

            this._systemActions.activateAction(id);
            return true;
        } catch (e) {
            console.error(`[Lumon] Failed to activate system action: ${e}`);
            return false;
        }
    }

    destroy() {
        this._provider = null;
        this._appSys = null;
        this._systemActions = null;
    }
}
