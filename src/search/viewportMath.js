export const DEFAULT_MAX_VISIBLE_RESULTS = 5;
export const MIN_VISIBLE_RESULTS = 3;
export const MAX_VISIBLE_RESULTS = 12;

/**
 * Clamps a configured visible-result row count to the supported schema range.
 *
 * @param {number} value Requested row count.
 * @returns {number}
 */
export function clampVisibleResults(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return DEFAULT_MAX_VISIBLE_RESULTS;

    return Math.max(
        MIN_VISIBLE_RESULTS,
        Math.min(MAX_VISIBLE_RESULTS, Math.round(value)),
    );
}

/**
 * Computes the desired scroll-view viewport height for up to `maxVisibleRows`
 * rows, clamped to the available monitor work-area height.
 *
 * @param {object} params
 * @param {number[]} params.rowHeights Natural heights of visible rows in order.
 * @param {number} [params.maxVisibleRows=5] Maximum rows shown before scrolling.
 * @param {number} [params.spacing=0] Vertical spacing between consecutive rows.
 * @param {number} [params.verticalPadding=0] Vertical padding inside the list container.
 * @param {number} [params.maxAvailableHeight=Infinity] Work-area height cap.
 * @returns {number}
 */
export function computeViewportHeight({
    rowHeights = [],
    maxVisibleRows = DEFAULT_MAX_VISIBLE_RESULTS,
    spacing = 0,
    verticalPadding = 0,
    maxAvailableHeight = Infinity,
}) {
    const cap = clampVisibleResults(maxVisibleRows);
    const visibleCount = Math.min(rowHeights.length, cap);
    let desired = verticalPadding;

    for (let i = 0; i < visibleCount; i++) {
        desired += Math.max(0, rowHeights[i] ?? 0);
        if (i > 0)
            desired += spacing;
    }

    const boundedAvailable = Number.isFinite(maxAvailableHeight)
        ? Math.max(0, Math.floor(maxAvailableHeight))
        : Infinity;

    return Math.max(0, Math.min(Math.ceil(desired), boundedAvailable));
}

/**
 * Computes the clamped scroll adjustment value needed to keep a row fully
 * visible inside the viewport, or null when it is already visible.
 *
 * @param {object} params
 * @param {number} params.current Effective viewport start offset.
 * @param {number} params.pageSize Viewport height.
 * @param {number} params.upper Total scrollable content height.
 * @param {number} params.itemTop Row top coordinate.
 * @param {number} params.itemBottom Row bottom coordinate.
 * @returns {number|null}
 */
export function computeScrollTarget({current, pageSize, upper, itemTop, itemBottom}) {
    if (pageSize <= 0 || itemBottom <= itemTop)
        return null;

    if (itemTop >= current && itemBottom <= current + pageSize)
        return null;

    let target = current;
    if (itemTop < current)
        target = itemTop;
    else if (itemBottom > current + pageSize)
        target = itemBottom - pageSize;

    const maxScroll = Math.max(0, upper - pageSize);
    return Math.max(0, Math.min(target, maxScroll));
}

/**
 * Computes the next logical result index for a visual Up or Down key press,
 * accounting for reversed visual row order when expanding upward.
 *
 * - 'down' expansion: visual top→bottom is logical 0..count-1.
 * - 'up' expansion:   visual top→bottom is logical count-1..0 (logical 0 sits
 *                     closest to the search entry at the bottom).
 *
 * @param {object} params
 * @param {number} params.currentIndex Current logical index (-1 if none).
 * @param {number} params.count Total actionable result count.
 * @param {'up'|'down'} params.direction Visual arrow direction pressed.
 * @param {'up'|'down'} [params.expandDirection='down'] Result expansion direction.
 * @returns {number} Next logical index, or -1 if count <= 0.
 */
export function computeNextLogicalIndex({
    currentIndex = -1,
    count = 0,
    direction = 'down',
    expandDirection = 'down',
} = {}) {
    if (count <= 0)
        return -1;

    const advanceLogical = expandDirection === 'up'
        ? direction === 'up'
        : direction === 'down';

    if (advanceLogical)
        return (currentIndex + 1) % count;

    return currentIndex <= 0 ? count - 1 : currentIndex - 1;
}

/**
 * Returns the default vertical scroll offset for the configured expansion direction.
 *
 * @param {object} params
 * @param {'up'|'down'} [params.expandDirection='down']
 * @param {number} [params.upper=0] Total scrollable content height.
 * @param {number} [params.pageSize=0] Visible viewport height.
 * @returns {number}
 */
export function computeDefaultScrollValue({
    expandDirection = 'down',
    upper = 0,
    pageSize = 0,
} = {}) {
    if (expandDirection === 'up')
        return Math.max(0, upper - pageSize);

    return 0;
}

/**
 * Checks whether pointer coordinates moved beyond `threshold` relative to the
 * last accepted baseline, accumulating sub-threshold motion instead of
 * advancing the baseline on rejected events.
 *
 * @param {number|null} lastX Previous accepted X coordinate (or null before first event).
 * @param {number|null} lastY Previous accepted Y coordinate (or null before first event).
 * @param {number} x Current X coordinate.
 * @param {number} y Current Y coordinate.
 * @param {number} [threshold=1] Movement threshold in pixels.
 * @returns {{moved: boolean, nextX: number, nextY: number}}
 */
export function checkPointerMoved(lastX, lastY, x, y, threshold = 1) {
    if (lastX === null || lastY === null)
        return {moved: false, nextX: x, nextY: y};

    const moved =
        Math.abs(x - lastX) > threshold ||
        Math.abs(y - lastY) > threshold;

    return moved
        ? {moved: true, nextX: x, nextY: y}
        : {moved: false, nextX: lastX, nextY: lastY};
}
