import GLib from 'gi://GLib';

export const SCROLLBAR_FADE_IN_MS = 110;
export const SCROLLBAR_FADE_OUT_MS = 175;
export const SCROLLBAR_INACTIVITY_MS = 800;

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
 * Pure visibility and inactivity state machine for an overlay vertical
 * scrollbar.
 *
 * Keeps the scrollbar hidden by default and reveals it only in response to
 * genuine user scrolling, keyboard-driven viewport scrolling, deliberate
 * pointer proximity to the scrollbar gutter, or active scrollbar dragging.
 * Layout updates, provider responses, and programmatic scroll resets never
 * reveal it.
 */
export class ScrollbarVisibilityController {
    constructor({
        inactivityDelayMs = SCROLLBAR_INACTIVITY_MS,
        alwaysVisible = false,
        onVisibilityChange = null,
        scheduleTimeout = defaultScheduleTimeout,
        clearTimeout = defaultClearTimeout,
    } = {}) {
        this._inactivityDelayMs = inactivityDelayMs;
        this._alwaysVisible = Boolean(alwaysVisible);
        this._onVisibilityChange = onVisibilityChange;
        this._scheduleTimeout = scheduleTimeout;
        this._clearTimeout = clearTimeout;

        this._scrollable = false;
        this._dragging = false;
        this._pointerInZone = false;
        this._visible = false;
        this._hideTimerId = 0;
        this._destroyed = false;
    }

    get visible() {
        return this._visible;
    }

    get scrollable() {
        return this._scrollable;
    }

    get dragging() {
        return this._dragging;
    }

    get pointerInZone() {
        return this._pointerInZone;
    }

    /**
     * Updates whether the viewport is currently scrollable. Becoming
     * scrollable never reveals the scrollbar unless alwaysVisible is enabled;
     * becoming non-scrollable hides it immediately.
     *
     * @param {boolean} scrollable
     */
    setScrollable(scrollable) {
        if (this._destroyed)
            return;

        const next = Boolean(scrollable);
        this._scrollable = next;

        if (!next) {
            this._cancelHideTimer();
            this._dragging = false;
            this._pointerInZone = false;
            this._setVisible(false, false);
            return;
        }

        if (this._alwaysVisible) {
            this._cancelHideTimer();
            this._setVisible(true, false);
        }
    }

    /**
     * Respects org.gnome.desktop.interface overlay-scrolling.
     *
     * @param {boolean} alwaysVisible True when overlay-scrolling is disabled.
     */
    setAlwaysVisible(alwaysVisible) {
        if (this._destroyed)
            return;

        this._alwaysVisible = Boolean(alwaysVisible);

        if (this._alwaysVisible) {
            this._cancelHideTimer();
            if (this._scrollable)
                this._setVisible(true, false);
            return;
        }

        if (this._visible && !this._dragging && !this._pointerInZone)
            this._scheduleHide();
    }

    onUserScroll() {
        if (this._destroyed || !this._scrollable)
            return;

        this._setVisible(true, true);

        if (!this._alwaysVisible && !this._dragging && !this._pointerInZone)
            this._scheduleHide();
    }

    onPointerEnterZone() {
        if (this._destroyed || !this._scrollable)
            return;

        this._pointerInZone = true;
        this._cancelHideTimer();
        this._setVisible(true, true);
    }

    onPointerLeaveZone() {
        if (this._destroyed)
            return;

        this._pointerInZone = false;
        if (this._visible && !this._alwaysVisible && !this._dragging)
            this._scheduleHide();
    }

    onDragStart() {
        if (this._destroyed || !this._scrollable)
            return;

        this._dragging = true;
        this._cancelHideTimer();
        this._setVisible(true, true);
    }

    onDragEnd() {
        if (this._destroyed)
            return;

        this._dragging = false;
        if (this._visible && !this._alwaysVisible && !this._pointerInZone)
            this._scheduleHide();
    }

    /**
     * Dismisses scrolling-triggered visibility when a new query begins,
     * unless an active drag or pointer gutter interaction requires keeping it.
     */
    onNewQuery() {
        if (this._destroyed)
            return;

        if (this._visible && !this._alwaysVisible && !this._dragging && !this._pointerInZone) {
            this._cancelHideTimer();
            this._setVisible(false, true);
        }
    }

    _setVisible(visible, animate) {
        if (this._visible === visible)
            return;

        this._visible = visible;
        this._onVisibilityChange?.({visible, animate});
    }

    _scheduleHide() {
        this._cancelHideTimer();

        if (this._inactivityDelayMs <= 0) {
            this._setVisible(false, true);
            return;
        }

        this._hideTimerId = this._scheduleTimeout(this._inactivityDelayMs, () => {
            this._hideTimerId = 0;
            if (this._destroyed || this._alwaysVisible || this._dragging || this._pointerInZone)
                return;

            this._setVisible(false, true);
        });
    }

    _cancelHideTimer() {
        if (this._hideTimerId) {
            const id = this._hideTimerId;
            this._hideTimerId = 0;
            this._clearTimeout(id);
        }
    }

    reset() {
        this._cancelHideTimer();
        this._scrollable = false;
        this._dragging = false;
        this._pointerInZone = false;
        this._setVisible(false, false);
    }

    destroy() {
        this._destroyed = true;
        this._cancelHideTimer();
        this._onVisibilityChange = null;
    }
}
