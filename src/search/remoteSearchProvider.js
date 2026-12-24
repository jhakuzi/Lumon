import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {
    DEFAULT_MAX_RESULTS_PER_PROVIDER,
    clampMaxResultsPerProvider,
} from './providerConfig.js';
import {makeResultKey} from './reconciler.js';

const REQUEST_TIMEOUT_MS = 2500;

function sanitizeSingleLine(value) {
    if (value === null || value === undefined)
        return '';

    return String(value).replace(/\s*\r?\n+\s*/g, ' ').trim();
}

/**
 * Isolated adapter around a GNOME Shell 51 RemoteSearchProvider /
 * RemoteSearchProvider2 instance with bounded timeouts, safe metadata
 * validation, icon fallbacks, and clipboardText handling on activation.
 */
export class RemoteSearchProviderAdapter {
    constructor(rawProvider, {maxResults = DEFAULT_MAX_RESULTS_PER_PROVIDER} = {}) {
        this._raw = rawProvider;
        this.id = String(rawProvider?.id ?? '');
        this.displayName = sanitizeSingleLine(rawProvider?.appInfo?.get_name?.()) || this.id;
        this.defaultEnabled = rawProvider?.defaultEnabled !== false;
        this.isRemote = true;
        this._maxResults = clampMaxResultsPerProvider(maxResults);
        this._loggedFailure = false;
    }

    get maxResults() {
        return this._maxResults;
    }

    setMaxResults(limit) {
        this._maxResults = clampMaxResultsPerProvider(limit);
    }

    /**
     * Queries the underlying remote provider asynchronously.
     *
     * @param {string[]} terms Tokenized search terms.
     * @param {Gio.Cancellable|null} cancellable Parent cancellation handle.
     * @param {string[]|null} [previousIds=null] Full previous ID list for subsearch.
     * @returns {Promise<{ids: string[], items: object[], ok: boolean}>}
     */
    async search(terms, cancellable, previousIds = null) {
        if (!this._raw || !Array.isArray(terms) || terms.length === 0 ||
            cancellable?.is_cancelled()) {
            return {ids: [], items: [], ok: false};
        }

        const localCancellable = new Gio.Cancellable();
        let parentCancelId = 0;
        let timeoutId = 0;
        let timedOut = false;

        if (cancellable) {
            parentCancelId = cancellable.connect(() => {
                localCancellable.cancel();
            });
        }

        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REQUEST_TIMEOUT_MS, () => {
            timeoutId = 0;
            timedOut = true;
            localCancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });

        try {
            const useSubsearch = Array.isArray(previousIds) &&
                previousIds.length > 0 &&
                typeof this._raw.getSubsearchResultSet === 'function';

            const rawIds = useSubsearch
                ? await this._raw.getSubsearchResultSet(previousIds, terms, localCancellable)
                : await this._raw.getInitialResultSet(terms, localCancellable);

            if (localCancellable.is_cancelled() || timedOut)
                return {ids: [], items: [], ok: false};

            if (!Array.isArray(rawIds) || rawIds.length === 0) {
                this._loggedFailure = false;
                return {ids: [], items: [], ok: true};
            }

            const fullIds = rawIds.filter(id => typeof id === 'string' && id.length > 0);
            if (fullIds.length === 0)
                return {ids: [], items: [], ok: true};

            const displayIds = typeof this._raw.filterResults === 'function'
                ? this._raw.filterResults(fullIds, this._maxResults)
                : fullIds.slice(0, this._maxResults);

            const validDisplayIds = Array.isArray(displayIds)
                ? displayIds.filter(id => typeof id === 'string' && id.length > 0)
                : [];

            if (validDisplayIds.length === 0)
                return {ids: fullIds, items: [], ok: true};

            const metas = await this._raw.getResultMetas(validDisplayIds, localCancellable);
            if (localCancellable.is_cancelled() || timedOut)
                return {ids: [], items: [], ok: false};

            if (!Array.isArray(metas))
                return {ids: fullIds, items: [], ok: true};

            const capturedTerms = [...terms];
            const items = [];

            for (const meta of metas) {
                if (!meta || typeof meta.id !== 'string' || meta.id.length === 0)
                    continue;

                const name = sanitizeSingleLine(meta.name);
                if (!name)
                    continue;

                let description = sanitizeSingleLine(meta.description);
                if (!description && this.displayName && this.displayName !== name)
                    description = this.displayName;

                const clipboardText = typeof meta.clipboardText === 'string' &&
                    meta.clipboardText.length > 0
                    ? meta.clipboardText
                    : null;

                const key = makeResultKey(this.id, meta.id);

                items.push({
                    key,
                    id: meta.id,
                    providerId: this.id,
                    name,
                    description,
                    clipboardText,
                    iconSignature: `remote:${this.id}:${meta.id}`,
                    createIcon: size => this._createIcon(meta, size),
                    activate: () => this._activateResult(meta.id, capturedTerms, clipboardText),
                });
            }

            this._loggedFailure = false;
            return {ids: fullIds, items, ok: true};
        } catch (e) {
            const cancelled = localCancellable.is_cancelled() ||
                (typeof e?.matches === 'function' &&
                    e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));

            if (!cancelled && !this._loggedFailure) {
                this._loggedFailure = true;
                console.warn(`[Lumon] Remote search provider "${this.id}" failed: ${e}`);
            }

            return {ids: [], items: [], ok: false};
        } finally {
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            if (parentCancelId && cancellable)
                cancellable.disconnect(parentCancelId);
        }
    }

    _createIcon(meta, size) {
        try {
            const icon = meta.createIcon?.(size);
            if (icon)
                return icon;
        } catch {
            // Fall through to app/symbolic fallback.
        }

        const appGIcon = this._raw?.appInfo?.get_icon?.();
        if (appGIcon) {
            return new St.Icon({
                gicon: appGIcon,
                icon_size: size,
                style_class: 'lumon-result-icon',
            });
        }

        return new St.Icon({
            icon_name: 'system-search-symbolic',
            icon_size: size,
            style_class: 'lumon-result-icon',
        });
    }

    _activateResult(id, terms, clipboardText) {
        if (!this._raw) {
            console.warn(`[Lumon] Remote provider "${this.id}" is no longer available`);
            return false;
        }

        let activated = false;
        try {
            this._raw.activateResult(id, terms);
            activated = true;
        } catch (e) {
            console.error(`[Lumon] Failed to activate result from "${this.id}": ${e}`);
        }

        if (clipboardText) {
            try {
                St.Clipboard.get_default().set_text(
                    St.ClipboardType.CLIPBOARD,
                    clipboardText,
                );
            } catch (e) {
                console.warn(`[Lumon] Failed to copy result clipboard text: ${e}`);
            }
        }

        return activated;
    }

    destroy() {
        this._raw = null;
    }
}
