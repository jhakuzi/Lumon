import Shell from 'gi://Shell';
import St from 'gi://St';

import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';

const MAX_RESULTS = 50;

/**
 * Isolated adapter around GNOME Shell 51's native AppSearchProvider,
 * Shell.AppSystem, and SystemActions.
 *
 * Avoids AppSearchProvider.createResultObject() so result activation never
 * touches Main.overview.
 */
export class AppSearchProvider {
    constructor() {
        this.id = 'applications';
        this._provider = new AppDisplay.AppSearchProvider();
        this._appSys = Shell.AppSystem.get_default();
        this._systemActions = SystemActions.getDefault();
    }

    /**
     * Searches installed applications (including Flatpaks) and native system actions.
     *
     * @param {string[]} terms Tokenized search terms.
     * @param {Gio.Cancellable} cancellable Cancellation handle for the request.
     * @param {string[]|null} [previousIds=null] Previous IDs for subsearch refinement.
     * @returns {Promise<{ids: string[], items: object[]}>}
     */
    async search(terms, cancellable, previousIds = null) {
        if (!this._provider || !this._appSys || !this._systemActions ||
            cancellable?.is_cancelled()) {
            return {ids: [], items: []};
        }

        const rawIds = previousIds
            ? await this._provider.getSubsearchResultSet(previousIds, terms, cancellable)
            : await this._provider.getInitialResultSet(terms, cancellable);

        if (cancellable?.is_cancelled() || !Array.isArray(rawIds) || rawIds.length === 0)
            return {ids: [], items: []};

        // Guard AppSearchProvider.getResultMetas() against stale desktop IDs.
        const validIds = rawIds
            .slice(0, MAX_RESULTS)
            .filter(id => !id.endsWith('.desktop') || this._appSys.lookup_app(id) !== null);

        if (validIds.length === 0)
            return {ids: [], items: []};

        const metas = await this._provider.getResultMetas(validIds, cancellable);
        if (cancellable?.is_cancelled() || !Array.isArray(metas))
            return {ids: [], items: []};

        const items = [];
        for (const meta of metas) {
            if (!meta?.id)
                continue;

            if (meta.id.endsWith('.desktop')) {
                const app = this._appSys.lookup_app(meta.id);
                if (!app)
                    continue;

                const rawDesc = app.get_description()?.trim() ?? '';
                const description = rawDesc && rawDesc !== meta.name ? rawDesc : '';

                items.push({
                    id: meta.id,
                    providerId: this.id,
                    name: meta.name ?? app.get_name(),
                    description,
                    createIcon: size => app.create_icon_texture(size),
                    activate: () => this._activateApp(meta.id),
                });
            } else {
                const iconName = this._systemActions.getIconName(meta.id);
                items.push({
                    id: meta.id,
                    providerId: this.id,
                    name: meta.name ?? this._systemActions.getName(meta.id),
                    description: '',
                    createIcon: size => new St.Icon({
                        icon_name: iconName,
                        icon_size: size,
                        style_class: 'lumon-result-icon',
                    }),
                    activate: () => this._activateSystemAction(meta.id),
                });
            }
        }

        return {ids: validIds, items};
    }

    _activateApp(id) {
        try {
            const app = this._appSys?.lookup_app(id);
            if (!app) {
                console.warn(`[Lumon] Application not found for activation: ${id}`);
                return false;
            }

            app.activate();
            return true;
        } catch (e) {
            console.error(`[Lumon] Failed to activate application "${id}": ${e}`);
            return false;
        }
    }

    _activateSystemAction(id) {
        try {
            if (!this._systemActions) {
                console.warn(`[Lumon] SystemActions unavailable for activation: ${id}`);
                return false;
            }

            this._systemActions.activateAction(id);
            return true;
        } catch (e) {
            console.error(`[Lumon] Failed to activate system action "${id}": ${e}`);
            return false;
        }
    }

    destroy() {
        this._provider = null;
        this._appSys = null;
        this._systemActions = null;
    }
}
