/**
 * Pure, GI-free activation guard enforcing Lumon's activation sequence:
 *
 * 1. Validate overlay state, duplicate-activation guard, and result callback.
 * 2. Validate originating query generation when provided.
 * 3. Capture the activation callback before closing/cancelling.
 * 4. Mark activation in progress and close/release modal grab.
 * 5. Invoke the native activation callback exactly once.
 *
 * @param {object} params
 * @param {object|null} params.item Selected or clicked result item.
 * @param {boolean} params.isOpen Whether the overlay is currently open.
 * @param {boolean} params.isActivating Whether an activation is already running.
 * @param {number|null} [params.expectedQuerySeq=null] Active search query sequence ID.
 * @param {Function} [params.onBeforeClose] Called to mark activation in progress.
 * @param {Function} [params.onClose] Called to release modal grab and close overlay.
 * @param {Function} [params.onAfterActivate] Called in finally to clear activation flag.
 * @param {Function} [params.onError] Called if the activation callback throws.
 * @returns {boolean} True when a valid activation was executed.
 */
export function executeActivation({
    item,
    isOpen,
    isActivating = false,
    expectedQuerySeq = null,
    onBeforeClose = null,
    onClose = null,
    onAfterActivate = null,
    onError = null,
}) {
    if (!isOpen || isActivating || !item || typeof item.activate !== 'function')
        return false;

    if (expectedQuerySeq !== null &&
        item.querySeq !== undefined &&
        item.querySeq !== expectedQuerySeq) {
        return false;
    }

    const activateFn = item.activate;

    onBeforeClose?.();
    try {
        onClose?.();
        activateFn();
        return true;
    } catch (e) {
        onError?.(e);
        return false;
    } finally {
        onAfterActivate?.();
    }
}
