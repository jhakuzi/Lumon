/**
 * Pure, GI-free helpers for collision-safe result keys, deduplication,
 * incremental reconciliation planning, and identity-based selection resolution.
 */

/**
 * Collapses line breaks and surrounding whitespace in provider-supplied text
 * so result titles and descriptions remain single-line.
 *
 * @param {*} value Raw string or nullable metadata value.
 * @returns {string}
 */
export function sanitizeSingleLine(value) {
    if (value === null || value === undefined)
        return '';

    return String(value).replace(/\s*\r?\n+\s*/g, ' ').trim();
}

/**
 * Builds a collision-safe composite identity from a provider ID and result ID.
 *
 * @param {string} providerId Provider identifier.
 * @param {string} id Provider-scoped result identifier.
 * @returns {string}
 */
export function makeResultKey(providerId, id) {
    return JSON.stringify([String(providerId ?? ''), String(id ?? '')]);
}

/**
 * Deduplicates items by composite key, preserving first-seen order and ensuring
 * every returned item has a `.key` string.
 *
 * @param {Array<object>} items Incoming result items.
 * @returns {Array<object>}
 */
export function dedupeItemsByKey(items) {
    if (!Array.isArray(items) || items.length === 0)
        return [];

    const seen = new Set();
    const out = [];

    for (const raw of items) {
        if (!raw || raw.id === undefined || raw.id === null)
            continue;

        const key = typeof raw.key === 'string' && raw.key.length > 0
            ? raw.key
            : makeResultKey(raw.providerId, raw.id);

        if (seen.has(key))
            continue;

        seen.add(key);
        out.push(raw.key === key ? raw : {...raw, key});
    }

    return out;
}

/**
 * Computes which keys should be removed, created, and kept in final order.
 *
 * @param {Iterable<string>} existingKeys Currently rendered keys.
 * @param {Array<string>} nextKeys Desired ordered keys.
 * @returns {{toRemove: string[], toCreate: string[], toReuse: string[], orderedKeys: string[]}}
 */
export function planReconciliation(existingKeys, nextKeys) {
    const existingSet = new Set(existingKeys);
    const nextSet = new Set(nextKeys);

    const toRemove = [];
    for (const key of existingSet) {
        if (!nextSet.has(key))
            toRemove.push(key);
    }

    const toCreate = [];
    const toReuse = [];
    for (const key of nextKeys) {
        if (existingSet.has(key))
            toReuse.push(key);
        else
            toCreate.push(key);
    }

    return {
        toRemove,
        toCreate,
        toReuse,
        orderedKeys: [...nextKeys],
    };
}

/**
 * Resolves which item should be selected after a result list update, preserving
 * manual selection by identity across progressive provider updates.
 *
 * @param {object} params
 * @param {Array<object>} params.items Deduplicated items with `.key`.
 * @param {string|null} params.currentSelectedKey Currently selected key.
 * @param {boolean} params.manualSelection Whether selection was explicitly chosen by user.
 * @param {number} params.lastSelectedIndex Last selected row index for fallback.
 * @param {boolean} params.isNewQuery Whether this update represents a new query.
 * @returns {{selectedKey: string|null, selectedIndex: number, manualSelection: boolean}}
 */
export function resolveSelection({
    items,
    currentSelectedKey = null,
    manualSelection = false,
    lastSelectedIndex = -1,
    isNewQuery = false,
}) {
    if (!Array.isArray(items) || items.length === 0) {
        return {
            selectedKey: null,
            selectedIndex: -1,
            manualSelection: false,
        };
    }

    if (isNewQuery || !manualSelection) {
        return {
            selectedKey: items[0].key,
            selectedIndex: 0,
            manualSelection: false,
        };
    }

    if (currentSelectedKey !== null) {
        const idx = items.findIndex(item => item.key === currentSelectedKey);
        if (idx >= 0) {
            return {
                selectedKey: currentSelectedKey,
                selectedIndex: idx,
                manualSelection: true,
            };
        }
    }

    const fallbackBase = lastSelectedIndex >= 0 ? lastSelectedIndex : 0;
    const fallbackIndex = Math.max(0, Math.min(fallbackBase, items.length - 1));
    return {
        selectedKey: items[fallbackIndex].key,
        selectedIndex: fallbackIndex,
        manualSelection: true,
    };
}
