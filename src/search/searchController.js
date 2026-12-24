import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DEFAULT_REMOTE_DEBOUNCE_MS = 75;

/**
 * Coordinates progressive asynchronous search across local and remote providers.
 *
 * - Local providers run immediately and publish as soon as ready.
 * - Remote providers share a lightweight debounce to reduce D-Bus traffic.
 * - Provider results are published incrementally in deterministic provider order.
 * - Every async callback validates query sequence, cancellation, and registration.
 */
export class SearchController {
    constructor(providers, callbacks = {}, {remoteDebounceMs = DEFAULT_REMOTE_DEBOUNCE_MS} = {}) {
        this._providers = Array.isArray(providers) ? [...providers] : [];
        this._activeProviderIds = new Set(this._providers.map(p => p.id));
        this._callbacks = callbacks;
        this._remoteDebounceMs = remoteDebounceMs;

        this._querySeq = 0;
        this._currentQuery = '';
        this._currentTerms = [];
        this._hasPublishedForCurrentQuery = false;

        this._currentResults = new Map();
        this._cancellables = new Map();
        this._pendingProviders = new Set();
        this._providerStates = new Map();

        this._debounceSourceId = 0;
        this._flushSourceId = 0;
        this._destroyed = false;
    }

    /**
     * Replaces the active provider list at runtime (e.g. when GNOME search
     * settings change), cancelling removed providers and dropping their results.
     *
     * @param {Array<object>} providers Ordered provider instances.
     */
    setProviders(providers) {
        if (this._destroyed)
            return;

        const nextProviders = Array.isArray(providers) ? [...providers] : [];
        const nextIds = new Set(nextProviders.map(p => p.id));
        let changedActive = false;

        for (const [id, cancellable] of this._cancellables.entries()) {
            if (!nextIds.has(id)) {
                cancellable.cancel();
                this._cancellables.delete(id);
            }
        }

        for (const id of [...this._currentResults.keys()]) {
            if (!nextIds.has(id)) {
                this._currentResults.delete(id);
                changedActive = true;
            }
        }

        for (const id of [...this._pendingProviders]) {
            if (!nextIds.has(id)) {
                this._pendingProviders.delete(id);
                changedActive = true;
            }
        }

        for (const id of [...this._providerStates.keys()]) {
            if (!nextIds.has(id))
                this._providerStates.delete(id);
        }

        this._providers = nextProviders;
        this._activeProviderIds = nextIds;

        if (this._currentQuery && changedActive) {
            this._clearFlushSource();
            this._publish();
        }
    }

    /**
     * Executes a progressive search for the given input string.
     *
     * @param {string} rawQuery Raw text from the search entry.
     */
    search(rawQuery) {
        if (this._destroyed)
            return;

        this._clearDebounceSource();
        this._clearFlushSource();
        this._cancelAllInFlight();

        const query = (rawQuery ?? '').trim();
        if (!query) {
            this._querySeq++;
            this._currentQuery = '';
            this._currentTerms = [];
            this._hasPublishedForCurrentQuery = false;
            this._currentResults.clear();
            this._pendingProviders.clear();
            this._providerStates.clear();
            this._callbacks?.onCleared?.();
            return;
        }

        const seq = ++this._querySeq;
        const terms = query.split(/\s+/).filter(Boolean);

        this._currentQuery = query;
        this._currentTerms = terms;
        this._hasPublishedForCurrentQuery = false;
        this._currentResults.clear();
        this._pendingProviders.clear();

        const localProviders = [];
        const remoteProviders = [];

        for (const provider of this._providers) {
            this._pendingProviders.add(provider.id);
            if (provider.isRemote)
                remoteProviders.push(provider);
            else
                localProviders.push(provider);
        }

        for (const provider of localProviders)
            this._dispatchProvider(provider, query, terms, seq, false);

        if (remoteProviders.length === 0)
            return;

        if (this._remoteDebounceMs <= 0) {
            for (const provider of remoteProviders)
                this._dispatchProvider(provider, query, terms, seq, true);
            return;
        }

        this._debounceSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            this._remoteDebounceMs,
            () => {
                this._debounceSourceId = 0;
                if (this._destroyed || seq !== this._querySeq)
                    return GLib.SOURCE_REMOVE;

                for (const provider of remoteProviders) {
                    if (this._activeProviderIds.has(provider.id))
                        this._dispatchProvider(provider, query, terms, seq, true);
                }
                return GLib.SOURCE_REMOVE;
            },
        );
    }

    _dispatchProvider(provider, query, terms, seq, coalescePublish) {
        const providerId = provider.id;
        const cancellable = new Gio.Cancellable();
        this._cancellables.set(providerId, cancellable);

        const state = this._providerStates.get(providerId);
        const canSubsearch = Boolean(
            state &&
            state.lastCompletedQuery &&
            query.toLowerCase().startsWith(state.lastCompletedQuery.toLowerCase()) &&
            Array.isArray(state.lastFullIds) &&
            state.lastFullIds.length > 0,
        );
        const previousIds = canSubsearch ? state.lastFullIds : null;

        let promise;
        try {
            promise = Promise.resolve(provider.search(terms, cancellable, previousIds));
        } catch (e) {
            promise = Promise.reject(e);
        }

        promise.then(result => {
            if (this._destroyed ||
                seq !== this._querySeq ||
                cancellable.is_cancelled() ||
                !this._activeProviderIds.has(providerId)) {
                return;
            }

            if (this._cancellables.get(providerId) === cancellable)
                this._cancellables.delete(providerId);

            this._pendingProviders.delete(providerId);

            const ids = Array.isArray(result?.ids) ? result.ids : [];
            const items = Array.isArray(result?.items) ? result.items : [];
            const ok = result?.ok !== false;

            if (ok) {
                this._providerStates.set(providerId, {
                    lastCompletedQuery: query,
                    lastFullIds: ids,
                });
            }

            this._currentResults.set(providerId, items);

            if (!coalescePublish || this._pendingProviders.size === 0) {
                this._clearFlushSource();
                this._publish();
            } else {
                this._scheduleFlush(seq);
            }
        }).catch(e => {
            if (this._destroyed ||
                seq !== this._querySeq ||
                cancellable.is_cancelled() ||
                !this._activeProviderIds.has(providerId)) {
                return;
            }

            if (this._cancellables.get(providerId) === cancellable)
                this._cancellables.delete(providerId);

            this._pendingProviders.delete(providerId);
            this._currentResults.set(providerId, []);
            console.error(`[Lumon] Search provider "${providerId}" failed: ${e}`);

            if (!coalescePublish || this._pendingProviders.size === 0) {
                this._clearFlushSource();
                this._publish();
            } else {
                this._scheduleFlush(seq);
            }
        });
    }

    _scheduleFlush(seq) {
        if (this._flushSourceId)
            return;

        this._flushSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._flushSourceId = 0;
            if (this._destroyed || seq !== this._querySeq)
                return GLib.SOURCE_REMOVE;

            this._publish();
            return GLib.SOURCE_REMOVE;
        });
    }

    _publish() {
        if (this._destroyed || !this._currentQuery)
            return;

        const items = [];
        for (const provider of this._providers) {
            const bucket = this._currentResults.get(provider.id);
            if (!bucket)
                continue;

            for (const item of bucket)
                items.push(item);
        }

        const isNewQuery = !this._hasPublishedForCurrentQuery;
        const isPending = this._pendingProviders.size > 0;
        this._hasPublishedForCurrentQuery = true;

        this._callbacks?.onResults?.({
            query: this._currentQuery,
            items,
            isNewQuery,
            isPending,
        });
    }

    _clearDebounceSource() {
        if (this._debounceSourceId) {
            GLib.source_remove(this._debounceSourceId);
            this._debounceSourceId = 0;
        }
    }

    _clearFlushSource() {
        if (this._flushSourceId) {
            GLib.source_remove(this._flushSourceId);
            this._flushSourceId = 0;
        }
    }

    _cancelAllInFlight() {
        for (const cancellable of this._cancellables.values())
            cancellable.cancel();
        this._cancellables.clear();
    }

    cancel() {
        this._querySeq++;
        this._clearDebounceSource();
        this._clearFlushSource();
        this._cancelAllInFlight();
        this._currentQuery = '';
        this._currentTerms = [];
        this._hasPublishedForCurrentQuery = false;
        this._currentResults.clear();
        this._pendingProviders.clear();
        this._providerStates.clear();
    }

    destroy() {
        this._destroyed = true;
        this.cancel();
        this._providers = [];
        this._activeProviderIds.clear();
        this._callbacks = null;
    }
}
