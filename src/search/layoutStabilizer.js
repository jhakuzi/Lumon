import GLib from 'gi://GLib';

export const DEFAULT_CONTRACTION_DELAY_MS = 120;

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
 * Asymmetric height stabilizer for the search result container.
 *
 * - Expansions apply immediately so useful results are never delayed.
 * - Contractions while providers are still pending are briefly deferred within
 *   a bounded deadline so continuous typing cannot postpone settling forever.
 * - Once providers settle (isPending = false) or an immediate layout correction
 *   is requested, the final height applies right away.
 */
export class LayoutStabilizer {
    constructor({
        contractionDelayMs = DEFAULT_CONTRACTION_DELAY_MS,
        onApplyHeight = null,
        now = defaultNow,
        scheduleTimeout = defaultScheduleTimeout,
        clearTimeout = defaultClearTimeout,
    } = {}) {
        this._contractionDelayMs = contractionDelayMs;
        this._onApplyHeight = onApplyHeight;
        this._now = now;
        this._scheduleTimeout = scheduleTimeout;
        this._clearTimeout = clearTimeout;

        this._currentHeight = 0;
        this._pendingTarget = null;
        this._deadlineMs = null;
        this._timerId = 0;
        this._destroyed = false;
    }

    get currentHeight() {
        return this._currentHeight;
    }

    get hasPendingContraction() {
        return this._pendingTarget !== null;
    }

    requestHeight({desiredHeight, isPending = false, immediate = false} = {}) {
        if (this._destroyed)
            return;

        const target = Math.max(0, desiredHeight ?? 0);

        if (immediate) {
            this._cancelTimer();
            this._pendingTarget = null;
            this._deadlineMs = null;
            this._currentHeight = target;
            this._onApplyHeight?.(target, {animate: false});
            return;
        }

        // Expansion applies immediately and cancels any deferred contraction.
        if (target > this._currentHeight) {
            this._cancelTimer();
            this._pendingTarget = null;
            this._deadlineMs = null;
            this._currentHeight = target;
            this._onApplyHeight?.(target, {animate: true});
            return;
        }

        // Target matches the active height — cancel any deferred contraction.
        if (Math.abs(target - this._currentHeight) < 1) {
            this._cancelTimer();
            this._pendingTarget = null;
            this._deadlineMs = null;
            return;
        }

        // Contraction with settled providers applies promptly.
        if (!isPending || this._contractionDelayMs <= 0) {
            this._cancelTimer();
            this._pendingTarget = null;
            this._deadlineMs = null;
            this._currentHeight = target;
            this._onApplyHeight?.(target, {animate: true});
            return;
        }

        // Defer contraction while providers are still pending within a bounded deadline.
        this._pendingTarget = target;
        const nowMs = this._now();
        if (this._deadlineMs === null)
            this._deadlineMs = nowMs + this._contractionDelayMs;

        const remaining = Math.max(0, this._deadlineMs - nowMs);
        if (remaining <= 0) {
            this._commitPendingContraction();
            return;
        }

        if (!this._timerId) {
            this._timerId = this._scheduleTimeout(remaining, () => {
                this._timerId = 0;
                if (!this._destroyed && this._pendingTarget !== null)
                    this._commitPendingContraction();
            });
        }
    }

    _commitPendingContraction() {
        this._cancelTimer();
        const target = this._pendingTarget;
        this._pendingTarget = null;
        this._deadlineMs = null;

        if (target === null || this._destroyed)
            return;

        this._currentHeight = target;
        this._onApplyHeight?.(target, {animate: true});
    }

    _cancelTimer() {
        if (this._timerId) {
            const id = this._timerId;
            this._timerId = 0;
            this._clearTimeout(id);
        }
    }

    cancel() {
        this._cancelTimer();
        this._pendingTarget = null;
        this._deadlineMs = null;
    }

    reset(height = 0) {
        this.cancel();
        this._currentHeight = Math.max(0, height);
    }

    destroy() {
        this._destroyed = true;
        this.cancel();
        this._onApplyHeight = null;
    }
}
