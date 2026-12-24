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
