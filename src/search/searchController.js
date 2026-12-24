import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {parseSearchQuery} from './queryParser.js';

const DEFAULT_REMOTE_DEBOUNCE_MS = 75;
const DEFAULT_REMOTE_AGGREGATE_MS = 35;
const NO_PROVIDERS_MESSAGE = 'No search providers enabled';

function buildSnapshotSignature(query, querySeq, isPending, items, statusMessage = '') {
    const entries = items.map(item => [
        item.key ?? `${item.providerId ?? ''}:${item.id ?? ''}`,
        item.name ?? '',
        item.description ?? '',
        item.clipboardText ?? '',
    ]);
    return JSON.stringify([query, querySeq, Boolean(isPending), statusMessage, entries]);
}

/**
 * Coordinates progressive asynchronous search across local and remote providers.
 *
 * - Local providers run immediately and publish as soon as ready.
 * - Remote providers share a lightweight debounce to reduce D-Bus traffic and a
 *   bounded aggregation window to coalesce closely spaced visual updates.
 * - Provider results are published incrementally in deterministic provider order.
 * - Every async callback validates query sequence, cancellation, and provider
 *   instance identity so replaced/destroyed adapters cannot publish stale results.
 */
export class SearchController {
    constructor(
        providers,
        callbacks = {},
        {
            remoteDebounceMs = DEFAULT_REMOTE_DEBOUNCE_MS,
            remoteAggregateMs = DEFAULT_REMOTE_AGGREGATE_MS,
            enableSearchPrefixes = false,
            localCapabilities = {searchApplications: true, searchSystemActions: true},
            onError = null,
        } = {},
    ) {
        this._providers = Array.isArray(providers) ? [...providers] : [];
        this._activeProviders = new Map(this._providers.map(p => [p.id, p]));
        this._callbacks = callbacks;
        this._remoteDebounceMs = remoteDebounceMs;
        this._remoteAggregateMs = remoteAggregateMs;
        this._enableSearchPrefixes = Boolean(enableSearchPrefixes);
        this._localCapabilities = {
            searchApplications: localCapabilities?.searchApplications !== false,
            searchSystemActions: localCapabilities?.searchSystemActions !== false,
        };
        this._onError = onError;

        this._querySeq = 0;
        this._currentRawQuery = '';
        this._currentQuery = '';
        this._currentSemanticKey = '';
        this._currentStatusMessage = '';
        this._lastCategoryKey = 'global';
        this._hasPublishedForCurrentQuery = false;
        this._lastPublishedSignature = null;

        this._currentResults = new Map();
        this._cancellables = new Map();
        this._pendingProviders = new Set();
        this._providerStates = new Map();

        this._debounceSourceId = 0;
        this._flushSourceId = 0;
        this._destroyed = false;
    }

    get currentQuerySeq() {
        return this._querySeq;
    }

    setEnableSearchPrefixes(enabled) {
        const next = Boolean(enabled);
        if (this._enableSearchPrefixes === next)
            return;

        this._enableSearchPrefixes = next;
        this._providerStates.clear();

        if (!this._destroyed && this._currentRawQuery)
            this.search(this._currentRawQuery, {force: true});
    }

    setLocalCapabilities(capabilities) {
        if (!capabilities)
            return;

        this._localCapabilities = {
            searchApplications: capabilities.searchApplications !== false,
            searchSystemActions: capabilities.searchSystemActions !== false,
        };
    }

    /**
     * Replaces the active provider list at runtime (e.g. when GNOME or Lumon
     * search settings change), cancelling removed or replaced provider instances
     * and dropping their obsolete results and subsearch state immediately.
     *
     * @param {Array<object>} providers Ordered provider instances.
     * @param {{needsRequery?: boolean, localCapabilities?: object|null}} [options={}]
     */
    setProviders(providers, {needsRequery = false, localCapabilities = null} = {}) {
        if (this._destroyed)
            return;

        if (localCapabilities)
            this.setLocalCapabilities(localCapabilities);

        const nextProviders = Array.isArray(providers) ? [...providers] : [];
        const nextMap = new Map(nextProviders.map(p => [p.id, p]));
        const orderChanged =
            this._providers.length !== nextProviders.length ||
            this._providers.some((provider, idx) => provider.id !== nextProviders[idx].id);

        let changedActive = orderChanged;

        for (const [id, prevProvider] of this._activeProviders.entries()) {
            const nextProvider = nextMap.get(id);
            if (nextProvider === prevProvider)
                continue;

            const cancellable = this._cancellables.get(id);
            if (cancellable) {
                cancellable.cancel();
                this._cancellables.delete(id);
            }

            if (this._currentResults.delete(id))
                changedActive = true;

            if (this._pendingProviders.delete(id))
                changedActive = true;

            this._providerStates.delete(id);
        }

        // Also drop orphaned keys if any existed outside _activeProviders.
        for (const [id, cancellable] of this._cancellables.entries()) {
            if (!nextMap.has(id)) {
                cancellable.cancel();
                this._cancellables.delete(id);
            }
        }

        this._providers = nextProviders;
        this._activeProviders = nextMap;

        if (changedActive || needsRequery)
            this._lastPublishedSignature = null;

        if (this._currentRawQuery) {
            if (needsRequery) {
                this._providerStates.clear();
                this.search(this._currentRawQuery, {force: true});
            } else if (changedActive && !this._currentStatusMessage) {
                this._clearFlushSource();
                this._publish();
            }
        }
    }

    _resolveTargetProviders(parsed) {
        if (!parsed.isPrefixed)
            return this._providers;

        const targetIds = new Set(parsed.targetProviderIds ?? []);
        return this._providers.filter(provider => {
            if (!targetIds.has(provider.id))
                return false;
            if (parsed.localFilter === 'apps-only' && provider.id === 'applications')
                return this._localCapabilities.searchApplications;
            return true;
        });
    }

    _emitStatus({seq, query, statusMessage, categoryChanged}) {
        this._currentStatusMessage = statusMessage;
        this._hasPublishedForCurrentQuery = true;
        this._lastPublishedSignature = buildSnapshotSignature(
            query,
            seq,
            false,
            [],
            statusMessage,
        );
        this._callbacks?.onResults?.({
            query,
            querySeq: seq,
            items: [],
            isNewQuery: true,
            isPending: false,
            statusMessage,
            categoryChanged,
        });
    }

    /**
     * Executes a progressive search for the given input string.
     *
     * @param {string} rawQuery Raw text from the search entry.
     * @param {{force?: boolean}} [options={}] Force re-execution even if normalized query matches.
     */
    search(rawQuery, {force = false} = {}) {
        if (this._destroyed)
            return;

        const raw = String(rawQuery ?? '');
        const parsed = parseSearchQuery(raw, {
            enablePrefixes: this._enableSearchPrefixes,
        });
        const normalizedQuery = parsed.terms.join(' ');
        const semanticKey = parsed.isEmpty
            ? ''
            : `${parsed.categoryKey}\0${parsed.isPrefixOnly ? '1' : '0'}\0${normalizedQuery}`;

        if (!force && semanticKey === this._currentSemanticKey) {
            if (!parsed.isEmpty)
                this._currentRawQuery = raw;
            return;
        }

        this._clearDebounceSource();
        this._clearFlushSource();
        this._cancelAllInFlight();

        if (parsed.isEmpty) {
            this._querySeq++;
            this._currentRawQuery = '';
            this._currentQuery = '';
            this._currentSemanticKey = '';
            this._currentStatusMessage = '';
            this._lastCategoryKey = 'global';
            this._hasPublishedForCurrentQuery = false;
            this._lastPublishedSignature = null;
            this._currentResults.clear();
            this._pendingProviders.clear();
            this._providerStates.clear();
            this._callbacks?.onCleared?.();
            return;
        }

        const seq = ++this._querySeq;
        const categoryChanged = this._lastCategoryKey !== parsed.categoryKey;
        if (categoryChanged)
            this._providerStates.clear();

        this._currentRawQuery = raw;
        this._currentQuery = normalizedQuery || parsed.prefix || '';
        this._currentSemanticKey = semanticKey;
        this._currentStatusMessage = '';
        this._lastCategoryKey = parsed.categoryKey;
        this._hasPublishedForCurrentQuery = false;
        this._lastPublishedSignature = null;
        this._currentResults.clear();
        this._pendingProviders.clear();

        const targets = this._resolveTargetProviders(parsed);

        if (parsed.isPrefixOnly) {
            const message = targets.length > 0
                ? parsed.hint
                : parsed.unavailableMessage;
            this._emitStatus({
                seq,
                query: this._currentQuery,
                statusMessage: message,
                categoryChanged,
            });
            return;
        }

        if (parsed.isPrefixed && targets.length === 0) {
            this._emitStatus({
                seq,
                query: this._currentQuery,
                statusMessage: parsed.unavailableMessage,
                categoryChanged,
            });
            return;
        }

        if (!parsed.isPrefixed && targets.length === 0) {
            this._emitStatus({
                seq,
                query: this._currentQuery,
                statusMessage: NO_PROVIDERS_MESSAGE,
                categoryChanged,
            });
            return;
        }

        const localProviders = [];
        const remoteProviders = [];
        const searchOptions = parsed.localFilter ? {localFilter: parsed.localFilter} : {};

        for (const provider of targets) {
            this._pendingProviders.add(provider.id);
            if (provider.isRemote)
                remoteProviders.push(provider);
            else
                localProviders.push(provider);
        }

        for (const provider of localProviders) {
            this._dispatchProvider(
                provider,
                this._currentQuery,
                parsed.terms,
                seq,
                false,
                searchOptions,
                categoryChanged,
            );
        }

        if (remoteProviders.length === 0)
            return;

        // Remote-only queries must publish an initial pending snapshot immediately
        // so previous results do not stay highlighted while waiting for debounce/D-Bus.
        if (localProviders.length === 0)
            this._publish({categoryChanged});

        if (this._remoteDebounceMs <= 0) {
            for (const provider of remoteProviders) {
                this._dispatchProvider(
                    provider,
                    this._currentQuery,
                    parsed.terms,
                    seq,
                    true,
                    searchOptions,
                    categoryChanged,
                );
            }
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
                    if (this._activeProviders.get(provider.id) === provider) {
                        this._dispatchProvider(
                            provider,
                            this._currentQuery,
                            parsed.terms,
                            seq,
                            true,
                            searchOptions,
                            categoryChanged,
                        );
                    }
                }
                return GLib.SOURCE_REMOVE;
            },
        );
    }

    _dispatchProvider(provider, query, terms, seq, coalescePublish, searchOptions = {}, categoryChanged = false) {
        const providerId = provider.id;
        const cancellable = new Gio.Cancellable();
        this._cancellables.set(providerId, cancellable);

        const state = this._providerStates.get(providerId);
        const canSubsearch = Boolean(
            state &&
            state.provider === provider &&
            state.lastCompletedQuery &&
            query.toLowerCase().startsWith(state.lastCompletedQuery.toLowerCase()) &&
            Array.isArray(state.lastFullIds) &&
            state.lastFullIds.length > 0,
        );
        const previousIds = canSubsearch ? state.lastFullIds : null;

        let promise;
        try {
            promise = Promise.resolve(provider.search(terms, cancellable, previousIds, searchOptions));
        } catch (e) {
            promise = Promise.reject(e);
        }

        const isCurrent = () => (
            !this._destroyed &&
            seq === this._querySeq &&
            !cancellable.is_cancelled() &&
            this._activeProviders.get(providerId) === provider
        );

        promise.then(result => {
            if (!isCurrent())
                return;

            if (this._cancellables.get(providerId) === cancellable)
                this._cancellables.delete(providerId);

            this._pendingProviders.delete(providerId);

            const ids = Array.isArray(result?.ids) ? result.ids : [];
            const items = Array.isArray(result?.items) ? result.items : [];
            const ok = result?.ok !== false;

            if (ok) {
                this._providerStates.set(providerId, {
                    provider,
                    lastCompletedQuery: query,
                    lastFullIds: ids,
                });
            }

            this._currentResults.set(providerId, items);

            if (!coalescePublish || this._pendingProviders.size === 0) {
                this._clearFlushSource();
                this._publish({categoryChanged});
            } else {
                this._scheduleFlush(seq, categoryChanged);
            }
        }).catch(e => {
            if (!isCurrent())
                return;

            if (this._cancellables.get(providerId) === cancellable)
                this._cancellables.delete(providerId);

            this._pendingProviders.delete(providerId);
            this._currentResults.set(providerId, []);

            if (this._onError)
                this._onError(providerId, e);
            else
                console.error(`[Lumon] Search provider "${providerId}" failed: ${e}`);

            if (!coalescePublish || this._pendingProviders.size === 0) {
                this._clearFlushSource();
                this._publish({categoryChanged});
            } else {
                this._scheduleFlush(seq, categoryChanged);
            }
        });
    }

    _scheduleFlush(seq, categoryChanged = false) {
        if (this._flushSourceId)
            return;

        const onFlush = () => {
            this._flushSourceId = 0;
            if (this._destroyed || seq !== this._querySeq)
                return GLib.SOURCE_REMOVE;

            this._publish({categoryChanged});
            return GLib.SOURCE_REMOVE;
        };

        if (this._remoteAggregateMs <= 0) {
            this._flushSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, onFlush);
            return;
        }

        this._flushSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            this._remoteAggregateMs,
            onFlush,
        );
    }

    _publish({categoryChanged = false} = {}) {
        if (this._destroyed || !this._currentQuery)
            return;

        const items = [];
        for (const provider of this._providers) {
            const bucket = this._currentResults.get(provider.id);
            if (!bucket)
                continue;

            for (const item of bucket)
                items.push({...item, querySeq: this._querySeq});
        }

        const isPending = this._pendingProviders.size > 0;
        const signature = buildSnapshotSignature(
            this._currentQuery,
            this._querySeq,
            isPending,
            items,
        );
        if (this._hasPublishedForCurrentQuery && signature === this._lastPublishedSignature)
            return;

        const isNewQuery = !this._hasPublishedForCurrentQuery;
        this._hasPublishedForCurrentQuery = true;
        this._lastPublishedSignature = signature;

        this._callbacks?.onResults?.({
            query: this._currentQuery,
            querySeq: this._querySeq,
            items,
            isNewQuery,
            isPending,
            categoryChanged: isNewQuery && categoryChanged,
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
        this._currentRawQuery = '';
        this._currentQuery = '';
        this._currentSemanticKey = '';
        this._currentStatusMessage = '';
        this._lastCategoryKey = 'global';
        this._hasPublishedForCurrentQuery = false;
        this._lastPublishedSignature = null;
        this._currentResults.clear();
        this._pendingProviders.clear();
        this._providerStates.clear();
    }

    destroy() {
        this._destroyed = true;
        this.cancel();
        this._providers = [];
        this._activeProviders.clear();
        this._callbacks = null;
        this._onError = null;
    }
}
