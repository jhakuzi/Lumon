/**
 * GI-free state machine managing RunnerOverlay's logical open/close state,
 * modal grab ownership, input acceptance, and animation generation guarding.
 *
 * Focus restoration is delegated strictly to GNOME Shell 51's native
 * Main.pushModal() / Main.popModal() modal focus stack so closing or destroying
 * Lumon never overrides a higher-priority modal's focus.
 */
export class OverlayState {
    constructor() {
        this._isOpen = false;
        this._openSeq = 0;
        this._grab = null;
        this._grabRevokedId = 0;
        this._acceptInput = false;
    }

    get isOpen() {
        return this._isOpen;
    }

    get openSeq() {
        return this._openSeq;
    }

    get grab() {
        return this._grab;
    }

    get acceptInput() {
        return this._acceptInput;
    }

    _isGrabValid(grab) {
        if (!grab)
            return false;

        if (typeof grab.is_revoked === 'function' && grab.is_revoked())
            return false;

        return true;
    }

    _setAcceptInput(enabled, onSetInteractive) {
        const next = Boolean(enabled);
        this._acceptInput = next;
        onSetInteractive?.(next);
    }

    releaseGrab({onReleaseGrab, onDisconnectRevoked} = {}) {
        const grab = this._grab;
        const revokedId = this._grabRevokedId;
        this._grab = null;
        this._grabRevokedId = 0;

        if (!grab)
            return {released: false, wasRevoked: false};

        if (revokedId)
            onDisconnectRevoked?.(grab, revokedId);

        const wasRevoked = typeof grab.is_revoked === 'function' && grab.is_revoked();
        onReleaseGrab?.(grab);
        return {released: true, wasRevoked};
    }

    open({
        onReset = null,
        onSetInteractive = null,
        onPrepareLayout = null,
        onAcquireGrab = null,
        onReleaseGrab = null,
        onBindRevoked = null,
        onFocusEntry = null,
        onStartOpenAnim = null,
        onAbort = null,
    } = {}) {
        if (this._isOpen)
            return true;

        // Invalidate any unfinished close animation callback from a prior generation.
        this._openSeq++;
        onReset?.();
        this._setAcceptInput(true, onSetInteractive);

        let layoutResult;
        try {
            layoutResult = onPrepareLayout ? onPrepareLayout() : true;
        } catch (e) {
            this._setAcceptInput(false, onSetInteractive);
            onAbort?.();
            throw e;
        }

        if (!layoutResult) {
            this._setAcceptInput(false, onSetInteractive);
            onAbort?.();
            return false;
        }

        let grab = null;
        try {
            grab = onAcquireGrab ? onAcquireGrab() : null;
        } catch {
            grab = null;
        }

        if (!this._isGrabValid(grab)) {
            if (grab)
                onReleaseGrab?.(grab);
            this._setAcceptInput(false, onSetInteractive);
            onAbort?.();
            return false;
        }

        this._grab = grab;
        if (typeof onBindRevoked === 'function') {
            this._grabRevokedId = onBindRevoked(grab, () => {
                if (this._grab === grab &&
                    typeof grab.is_revoked === 'function' &&
                    grab.is_revoked()) {
                    // Caller invokes close(true) via its own callback wiring.
                    return true;
                }
                return false;
            }) ?? 0;
        }

        this._isOpen = true;
        onFocusEntry?.();
        onStartOpenAnim?.(layoutResult);
        return true;
    }

    close({
        immediate = false,
        animateEnabled = true,
        onSetInteractive = null,
        onClearMonitorLock = null,
        onCancelSearch = null,
        onReleaseGrab = null,
        onDisconnectRevoked = null,
        onImmediateFinish = null,
        onStartCloseAnim = null,
        onCompleteCloseAnim = null,
    } = {}) {
        onClearMonitorLock?.();

        if (!this._isOpen) {
            if (immediate) {
                this._openSeq++;
                this._setAcceptInput(false, onSetInteractive);
                onImmediateFinish?.();
            }
            return;
        }

        // Separate logical dismissal from visual dismissal: immediately mark
        // closed, invalidate prior callbacks, disable input picking, cancel
        // searches, and release the owned modal grab before starting any fade.
        const closeSeq = ++this._openSeq;
        this._isOpen = false;
        this._setAcceptInput(false, onSetInteractive);

        onCancelSearch?.();
        this.releaseGrab({onReleaseGrab, onDisconnectRevoked});

        if (immediate || !animateEnabled || typeof onStartCloseAnim !== 'function') {
            onImmediateFinish?.();
            return;
        }

        onStartCloseAnim(() => {
            if (this._isOpen || closeSeq !== this._openSeq)
                return;
            onCompleteCloseAnim?.();
        });
    }

    handleOutsidePointer({closeOnOutsideClick, onClose, onRefocusEntry} = {}) {
        if (!this._isOpen)
            return false;

        if (closeOnOutsideClick)
            onClose?.();
        else
            onRefocusEntry?.();

        return true;
    }
}
