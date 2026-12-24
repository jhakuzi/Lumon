import Gio from 'gi://Gio';

/**
 * Coordinates asynchronous search across one or more registered providers,
 * cancelling and discarding stale requests when newer queries arrive.
 */
export class SearchController {
    constructor(providers, callbacks = {}) {
        this._providers = Array.isArray(providers) ? [...providers] : [];
        this._callbacks = callbacks;
        this._requestSeq = 0;
        this._cancellable = null;
        this._lastQuery = '';
        this._lastProviderIds = new Map();
        this._destroyed = false;
    }

    /**
     * Executes a search for the given input string. Empty/whitespace-only
     * input cancels any in-flight request and notifies onCleared.
     *
     * @param {string} rawQuery Raw text from the search entry.
     */
    search(rawQuery) {
        if (this._destroyed)
            return;

        this._cancelInFlight();

        const query = (rawQuery ?? '').trim();
        if (!query) {
            this._requestSeq++;
            this._lastQuery = '';
            this._lastProviderIds.clear();
            this._callbacks?.onCleared?.();
            return;
        }

        const terms = query.split(/\s+/).filter(Boolean);
        const seq = ++this._requestSeq;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        const isSubsearch = Boolean(
            this._lastQuery &&
            query.toLowerCase().startsWith(this._lastQuery.toLowerCase()),
        );

        const tasks = this._providers.map(async provider => {
            const previousIds = isSubsearch
                ? (this._lastProviderIds.get(provider.id) ?? null)
                : null;

            try {
                const result = await provider.search(terms, cancellable, previousIds);
                return {
                    providerId: provider.id,
                    ids: Array.isArray(result?.ids) ? result.ids : [],
                    items: Array.isArray(result?.items) ? result.items : [],
                };
            } catch (e) {
                if (!cancellable.is_cancelled())
                    console.error(`[Lumon] Search provider "${provider.id}" failed: ${e}`);
                return {providerId: provider.id, ids: [], items: []};
            }
        });

        Promise.all(tasks).then(providerResults => {
            if (this._destroyed || seq !== this._requestSeq || cancellable.is_cancelled())
                return;

            if (this._cancellable === cancellable)
                this._cancellable = null;

            const nextProviderIds = new Map();
            const items = [];
            for (const res of providerResults) {
                nextProviderIds.set(res.providerId, res.ids);
                for (const item of res.items)
                    items.push(item);
            }

            this._lastQuery = query;
            this._lastProviderIds = nextProviderIds;
            this._callbacks?.onResults?.(query, items);
        }).catch(e => {
            if (!this._destroyed && seq === this._requestSeq && !cancellable.is_cancelled())
                console.error(`[Lumon] Search dispatch failed: ${e}`);
        });
    }

    _cancelInFlight() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    cancel() {
        this._requestSeq++;
        this._cancelInFlight();
        this._lastQuery = '';
        this._lastProviderIds.clear();
    }

    destroy() {
        this._destroyed = true;
        this.cancel();
        this._providers = [];
        this._callbacks = null;
    }
}
