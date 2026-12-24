import GLib from 'gi://GLib';

import {dedupeItemsByKey} from './reconciler.js';
import {
    DEFAULT_MAX_VISIBLE_RESULTS,
    clampVisibleResults,
} from './viewportMath.js';

export const DEFAULT_HANDOVER_TIMEOUT_MS = 200;
export const DEFAULT_SHRINK_HOLD_MS = 120;

function defaultNow() {
    return GLib.get_monotonic_time() / 1000;
}

function defaultScheduleTimeout(delayMs, callback) {
    return GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        Math.max(1, Math.round(delayMs)),
        () => {
            callback();
            return GLib.SOURCE_REMOVE;
        },
    );
}

function defaultClearTimeout(sourceId) {
    if (sourceId)
        GLib.source_remove(sourceId);
}

/**
 * Explicit presentation state machine separating asynchronous search state
 * from the visible result snapshot and container geometry.
 *
 * Modes:
 * - 'idle'       : Empty input / entry-only runner.
 * - 'results'    : Actionable current-query results (optionally holding a
 *                  non-interactive tail while remote providers settle).
 * - 'handover'   : Brief bounded visual retention of previous rows (all
 *                  non-interactive) while a new query has no results yet.
 * - 'pending'    : Compact single-row "Searching…" state for slow searches.
 * - 'no-results' : Compact single-row "No results" state after completion.
 */
export class PresentationController {
    constructor({
        handoverTimeoutMs = DEFAULT_HANDOVER_TIMEOUT_MS,
        shrinkHoldMs = DEFAULT_SHRINK_HOLD_MS,
        maxVisibleRows = DEFAULT_MAX_VISIBLE_RESULTS,
        onPresent = null,
        now = defaultNow,
        scheduleTimeout = defaultScheduleTimeout,
        clearTimeout = defaultClearTimeout,
    } = {}) {
        this._handoverTimeoutMs = handoverTimeoutMs;
        this._shrinkHoldMs = shrinkHoldMs;
        this._maxVisibleRows = clampVisibleResults(maxVisibleRows);
        this._onPresent = onPresent;
        this._now = now;
        this._scheduleTimeout = scheduleTimeout;
        this._clearTimeout = clearTimeout;

        this._mode = 'idle';
        this._wasExpanded = false;
        this._query = '';
        this._querySeq = 0;
        this._lastIsPending = false;

        this._actionableItems = [];
        this._displayItems = [];
        this._shrinkTailItems = [];

        this._handoverTimerId = 0;
        this._handoverDeadlineMs = null;
        this._shrinkTimerId = 0;
        this._shrinkDeadlineMs = null;
        this._destroyed = false;
    }

    get mode() {
        return this._mode;
    }

    get wasExpanded() {
        return this._wasExpanded;
    }

    get actionableItems() {
        return this._actionableItems;
    }

    get displayItems() {
        return this._displayItems;
    }

    setMaxVisibleRows(count) {
        this._maxVisibleRows = clampVisibleResults(count);
    }

    onSearchUpdate({
        query = '',
        querySeq = 0,
        items = [],
        isNewQuery = false,
        isPending = false,
        statusMessage = '',
        categoryChanged = false,
    } = {}) {
        if (this._destroyed)
            return;

        const nextActionable = dedupeItemsByKey(items);
        const nowMs = this._now();
        this._query = query;
        this._querySeq = querySeq;
        this._lastIsPending = Boolean(isPending);
        const emitNewQuery = Boolean(isNewQuery);

        // Case 0: Explicit contextual status (prefix hint, unavailable provider,
        // or no providers enabled). Never show stale rows or "No results".
        if (statusMessage && nextActionable.length === 0 && !isPending) {
            this._cancelHandover();
            this._cancelShrink();
            this._mode = 'status';
            this._wasExpanded = true;
            this._actionableItems = [];
            this._displayItems = [];
            this._shrinkTailItems = [];
            this._emit(statusMessage, emitNewQuery);
            return;
        }

        // Case 1: Current query has usable results.
        if (nextActionable.length > 0) {
            this._cancelHandover();

            const prevDisplay = categoryChanged ? [] : this._displayItems;
            const sameTop = prevDisplay.length > 0 &&
                nextActionable[0].key === prevDisplay[0].key;

            let nextDisplay = nextActionable;
            let nextTail = [];

            if (isPending && prevDisplay.length > nextActionable.length && sameTop) {
                if (this._shrinkDeadlineMs === null)
                    this._shrinkDeadlineMs = nowMs + this._shrinkHoldMs;

                const remaining = Math.max(0, this._shrinkDeadlineMs - nowMs);
                if (remaining > 0) {
                    const actionableKeys = new Set(nextActionable.map(item => item.key));
                    const maxTotal = Math.min(prevDisplay.length, this._maxVisibleRows);
                    const allowedTail = Math.max(0, maxTotal - nextActionable.length);

                    if (allowedTail > 0) {
                        for (const prevItem of prevDisplay) {
                            if (nextTail.length >= allowedTail)
                                break;
                            if (!actionableKeys.has(prevItem.key))
                                nextTail.push(prevItem);
                        }
                    }

                    if (nextTail.length > 0) {
                        nextDisplay = [...nextActionable, ...nextTail];
                        this._scheduleShrinkCommit(remaining);
                    } else {
                        this._cancelShrink();
                    }
                } else {
                    this._cancelShrink();
                }
            } else {
                this._cancelShrink();
            }

            this._mode = 'results';
            this._wasExpanded = true;
            this._actionableItems = nextActionable;
            this._shrinkTailItems = nextTail;
            this._displayItems = nextDisplay;
            this._emit('', emitNewQuery);
            return;
        }

        // Case 2: Temporarily empty while providers are still pending.
        if (isPending) {
            this._cancelShrink();
            this._shrinkTailItems = [];
            this._actionableItems = [];

            if (categoryChanged) {
                this._displayItems = [];
                this._cancelHandover();
                this._mode = 'pending';
                this._wasExpanded = true;
                this._emit('Searching…', emitNewQuery);
                return;
            }

            if (this._handoverDeadlineMs === null)
                this._handoverDeadlineMs = nowMs + this._handoverTimeoutMs;

            const remaining = Math.max(0, this._handoverDeadlineMs - nowMs);

            if (!this._wasExpanded) {
                this._mode = 'idle';
                this._displayItems = [];
                if (remaining <= 0) {
                    this._commitPendingState();
                } else {
                    this._scheduleHandoverTimeout(remaining);
                }
                return;
            }

            if (this._displayItems.length > 0) {
                if (remaining <= 0) {
                    this._commitPendingState();
                    return;
                }

                this._mode = 'handover';
                this._emit('', emitNewQuery);
                this._scheduleHandoverTimeout(remaining);
                return;
            }

            // Already expanded in 'pending' or 'no-results' — show compact pending.
            this._cancelHandover();
            this._mode = 'pending';
            this._emit('Searching…', emitNewQuery);
            return;
        }

        // Case 3: Completed search with no results.
        this._cancelHandover();
        this._cancelShrink();
        this._mode = 'no-results';
        this._wasExpanded = true;
        this._actionableItems = [];
        this._displayItems = [];
        this._shrinkTailItems = [];
        this._emit('No results', emitNewQuery);
    }

    onCleared() {
        if (this._destroyed)
            return;

        this._cancelHandover();
        this._cancelShrink();
        this._mode = 'idle';
        this._wasExpanded = false;
        this._query = '';
        this._querySeq = 0;
        this._lastIsPending = false;
        this._actionableItems = [];
        this._displayItems = [];
        this._shrinkTailItems = [];
        this._emit('');
    }

    /**
     * Immediately removes disabled or replaced providers from any retained
     * presentation snapshot (including handover and shrink-hold tails).
     *
     * @param {Iterable<string>} activeProviderIds Currently active provider IDs.
     * @param {{isRequerying?: boolean}} [options={}] True when a requery is pending.
     */
    onProvidersChanged(activeProviderIds, {isRequerying = false} = {}) {
        if (this._destroyed)
            return;

        const activeSet = new Set(activeProviderIds);
        const keep = item => activeSet.has(item.providerId);

        const nextActionable = this._actionableItems.filter(keep);
        const nextDisplay = this._displayItems.filter(keep);
        const nextTail = this._shrinkTailItems.filter(keep);

        const changed =
            nextActionable.length !== this._actionableItems.length ||
            nextDisplay.length !== this._displayItems.length ||
            nextTail.length !== this._shrinkTailItems.length;

        if (!changed)
            return;

        this._actionableItems = nextActionable;
        this._displayItems = nextDisplay;
        this._shrinkTailItems = nextTail;

        if (this._mode === 'handover') {
            if (nextDisplay.length === 0) {
                this._cancelHandover();
                this._mode = 'pending';
                this._emit('Searching…');
            } else {
                this._emit('');
            }
            return;
        }

        if (this._mode === 'results') {
            if (nextTail.length === 0)
                this._cancelShrink();

            if (nextActionable.length === 0) {
                this._cancelShrink();
                this._shrinkTailItems = [];
                const stillPending = this._lastIsPending || Boolean(isRequerying);
                if (isRequerying)
                    this._lastIsPending = true;

                if (stillPending) {
                    if (nextDisplay.length > 0) {
                        const nowMs = this._now();
                        if (this._handoverDeadlineMs === null)
                            this._handoverDeadlineMs = nowMs + this._handoverTimeoutMs;
                        const remaining = Math.max(0, this._handoverDeadlineMs - nowMs);
                        if (remaining <= 0) {
                            this._commitPendingState();
                        } else {
                            this._mode = 'handover';
                            this._emit('');
                            this._scheduleHandoverTimeout(remaining);
                        }
                    } else {
                        this._cancelHandover();
                        this._mode = 'pending';
                        this._emit('Searching…');
                    }
                } else {
                    this._cancelHandover();
                    this._mode = 'no-results';
                    this._displayItems = [];
                    this._emit('No results');
                }
                return;
            }

            this._emit('');
        }
    }

    _scheduleHandoverTimeout(remainingMs) {
        if (this._handoverTimerId)
            return;

        this._handoverTimerId = this._scheduleTimeout(remainingMs, () => {
            this._handoverTimerId = 0;
            if (!this._destroyed && (this._mode === 'handover' ||
                (this._mode === 'idle' && this._lastIsPending && this._query))) {
                this._commitPendingState();
            }
        });
    }

    _commitPendingState() {
        this._cancelHandover();
        this._cancelShrink();
        this._mode = 'pending';
        this._wasExpanded = true;
        this._actionableItems = [];
        this._displayItems = [];
        this._shrinkTailItems = [];
        this._emit('Searching…');
    }

    _scheduleShrinkCommit(remainingMs) {
        if (this._shrinkTimerId)
            return;

        this._shrinkTimerId = this._scheduleTimeout(remainingMs, () => {
            this._shrinkTimerId = 0;
            if (!this._destroyed && this._mode === 'results' && this._shrinkTailItems.length > 0) {
                this._shrinkDeadlineMs = null;
                this._shrinkTailItems = [];
                this._displayItems = [...this._actionableItems];
                this._emit('');
            }
        });
    }

    _cancelHandover() {
        if (this._handoverTimerId) {
            const id = this._handoverTimerId;
            this._handoverTimerId = 0;
            this._clearTimeout(id);
        }
        this._handoverDeadlineMs = null;
    }

    _cancelShrink() {
        if (this._shrinkTimerId) {
            const id = this._shrinkTimerId;
            this._shrinkTimerId = 0;
            this._clearTimeout(id);
        }
        this._shrinkDeadlineMs = null;
    }

    _emit(statusText, isNewQuery = false) {
        if (this._destroyed || !this._onPresent)
            return;

        this._onPresent({
            mode: this._mode,
            query: this._query,
            querySeq: this._querySeq,
            isNewQuery: Boolean(isNewQuery),
            isPending: this._lastIsPending,
            actionableItems: [...this._actionableItems],
            displayItems: [...this._displayItems],
            actionableKeySet: new Set(this._actionableItems.map(item => item.key)),
            statusText,
            wasExpanded: this._wasExpanded,
        });
    }

    reset() {
        this._cancelHandover();
        this._cancelShrink();
        this._mode = 'idle';
        this._wasExpanded = false;
        this._query = '';
        this._querySeq = 0;
        this._lastIsPending = false;
        this._actionableItems = [];
        this._displayItems = [];
        this._shrinkTailItems = [];
    }

    destroy() {
        this._destroyed = true;
        this.reset();
        this._onPresent = null;
    }
}
