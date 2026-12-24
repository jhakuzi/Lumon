/**
 * Pure, GI-free search provider configuration helpers shared by the GNOME Shell
 * runtime, GTK4/Libadwaita preferences UI, and automated GJS test suite.
 */

export const DEFAULT_MAX_RESULTS_PER_PROVIDER = 5;
export const MIN_RESULTS_PER_PROVIDER = 1;
export const MAX_RESULTS_PER_PROVIDER = 20;

/**
 * Clamps a configured per-provider result limit to the supported schema range.
 *
 * @param {number} value Requested limit.
 * @returns {number}
 */
export function clampMaxResultsPerProvider(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return DEFAULT_MAX_RESULTS_PER_PROVIDER;

    return Math.max(
        MIN_RESULTS_PER_PROVIDER,
        Math.min(MAX_RESULTS_PER_PROVIDER, Math.round(value)),
    );
}

function dedupeStrings(values) {
    if (!Array.isArray(values))
        return [];

    const seen = new Set();
    const out = [];
    for (const raw of values) {
        if (typeof raw !== 'string')
            continue;
        const clean = raw.trim();
        if (!clean || seen.has(clean))
            continue;
        seen.add(clean);
        out.push(clean);
    }
    return out;
}

function compareByOrder(a, b, sortOrder) {
    const idxA = sortOrder.indexOf(a.id);
    const idxB = sortOrder.indexOf(b.id);

    if (idxA === -1 && idxB === -1) {
        return String(a.name ?? a.id).localeCompare(
            String(b.name ?? b.id),
            undefined,
            {sensitivity: 'base'},
        );
    }
    if (idxA === -1)
        return 1;
    if (idxB === -1)
        return -1;
    return idxA - idxB;
}

/**
 * Computes effective remote search provider availability, privacy restrictions,
 * and deterministic ordering.
 *
 * Lumon's custom settings are always subordinate to GNOME's explicit privacy
 * restrictions (`disable-external`, GNOME-disabled providers, and parental controls).
 *
 * @param {object} params
 * @param {Array<object>} params.discoveredProviders Provider descriptors
 *   (`{id, name, defaultEnabled?, parentalAllowed?, ...}`).
 * @param {object} params.gnomeSettings
 * @param {boolean} [params.gnomeSettings.disableExternal=false]
 * @param {string[]} [params.gnomeSettings.disabled=[]]
 * @param {string[]} [params.gnomeSettings.enabled=[]]
 * @param {string[]} [params.gnomeSettings.sortOrder=[]]
 * @param {object} params.lumonSettings
 * @param {boolean} [params.lumonSettings.followGnome=true]
 * @param {string[]} [params.lumonSettings.disabledProviders=[]]
 * @param {string[]} [params.lumonSettings.providerOrder=[]]
 * @returns {{all: Array<object>, activeIds: string[]}}
 */
export function resolveRemoteProviderPlan({
    discoveredProviders = [],
    gnomeSettings = {},
    lumonSettings = {},
} = {}) {
    const disableExternal = Boolean(gnomeSettings.disableExternal);
    const gnomeDisabled = new Set(dedupeStrings(gnomeSettings.disabled));
    const gnomeEnabled = new Set(dedupeStrings(gnomeSettings.enabled));
    const gnomeSortOrder = dedupeStrings(gnomeSettings.sortOrder);

    const followGnome = lumonSettings.followGnome !== false;
    const lumonDisabled = new Set(dedupeStrings(lumonSettings.disabledProviders));
    const customOrder = dedupeStrings(lumonSettings.providerOrder);

    const seen = new Set();
    const entries = [];

    for (const provider of discoveredProviders) {
        if (!provider || typeof provider.id !== 'string')
            continue;

        const id = provider.id.trim();
        if (!id || seen.has(id))
            continue;
        seen.add(id);

        const defaultEnabled = provider.defaultEnabled !== false;
        const parentalAllowed = provider.parentalAllowed !== false;

        let gnomeAllowed = true;
        let restrictionReason = null;

        if (disableExternal) {
            gnomeAllowed = false;
            restrictionReason = 'gnome-external-disabled';
        } else if (!parentalAllowed) {
            gnomeAllowed = false;
            restrictionReason = 'parental-controls';
        } else if (defaultEnabled ? gnomeDisabled.has(id) : !gnomeEnabled.has(id)) {
            gnomeAllowed = false;
            restrictionReason = 'gnome-disabled';
        }

        const customEnabled = !lumonDisabled.has(id);
        const effectiveEnabled = gnomeAllowed && (followGnome ? true : customEnabled);

        entries.push({
            ...provider,
            id,
            name: String(provider.name ?? id),
            defaultEnabled,
            parentalAllowed,
            gnomeAllowed,
            restrictionReason,
            customEnabled,
            effectiveEnabled,
        });
    }

    // Establish canonical GNOME order first (also used as tie-breaker for
    // newly discovered providers not yet listed in custom provider-order).
    const gnomeSorted = [...entries].sort((a, b) => compareByOrder(a, b, gnomeSortOrder));

    let ordered;
    if (!followGnome && customOrder.length > 0) {
        ordered = [...gnomeSorted].sort((a, b) => {
            const idxA = customOrder.indexOf(a.id);
            const idxB = customOrder.indexOf(b.id);
            if (idxA === -1 && idxB === -1)
                return 0; // Preserve GNOME canonical order among unlisted items.
            if (idxA === -1)
                return 1;
            if (idxB === -1)
                return -1;
            return idxA - idxB;
        });
    } else {
        ordered = gnomeSorted;
    }

    return {
        all: ordered,
        activeIds: ordered.filter(p => p.effectiveEnabled).map(p => p.id),
    };
}

/**
 * Computes the nearest valid reorder target index for a provider row moving
 * up (-1) or down (+1), skipping restricted (non-reorderable) providers.
 *
 * @param {Array<object>} providers Ordered provider entries with `.gnomeAllowed`.
 * @param {number} index Source index of the provider to move.
 * @param {-1|1} direction Movement direction (-1 = up, +1 = down).
 * @returns {number|null} Target index, or null when movement is unavailable.
 */
export function computeReorderTarget(providers, index, direction) {
    if (!Array.isArray(providers) || (direction !== -1 && direction !== 1))
        return null;

    if (index < 0 || index >= providers.length)
        return null;

    if (providers[index]?.gnomeAllowed === false)
        return null;

    for (let cursor = index + direction;
        cursor >= 0 && cursor < providers.length;
        cursor += direction) {
        if (providers[cursor]?.gnomeAllowed !== false)
            return cursor;
    }

    return null;
}

/**
 * Reorders visible provider IDs by moving `fromIndex` to `toIndex`, preserving
 * temporarily unavailable/uninstalled provider IDs from `storedOrder`.
 *
 * @param {string[]} visibleIds Currently displayed provider IDs in order.
 * @param {string[]} storedOrder Previously persisted custom order array.
 * @param {number} fromIndex Source index inside `visibleIds`.
 * @param {number} toIndex Target index inside `visibleIds`.
 * @returns {string[]}
 */
export function reorderProviderList(visibleIds, storedOrder, fromIndex, toIndex) {
    const cleanVisible = dedupeStrings(visibleIds);
    if (fromIndex < 0 || fromIndex >= cleanVisible.length ||
        toIndex < 0 || toIndex >= cleanVisible.length ||
        fromIndex === toIndex) {
        return dedupeStrings([...cleanVisible, ...dedupeStrings(storedOrder)]);
    }

    const nextVisible = [...cleanVisible];
    const [moved] = nextVisible.splice(fromIndex, 1);
    nextVisible.splice(toIndex, 0, moved);

    const visibleSet = new Set(nextVisible);
    const preservedHidden = dedupeStrings(storedOrder).filter(id => !visibleSet.has(id));
    return [...nextVisible, ...preservedHidden];
}

/**
 * Updates the disabled-providers list while deduplicating entries and
 * preserving temporarily unavailable provider IDs.
 *
 * @param {string[]} disabledProviders Current persisted disabled-providers array.
 * @param {string} providerId Provider ID to toggle.
 * @param {boolean} shouldEnable True to enable (remove), false to disable (add).
 * @returns {string[]}
 */
export function toggleDisabledProvider(disabledProviders, providerId, shouldEnable) {
    const clean = dedupeStrings(disabledProviders);
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (!id)
        return clean;

    const set = new Set(clean);
    if (shouldEnable)
        set.delete(id);
    else
        set.add(id);

    return Array.from(set);
}

/**
 * Resets every key in Lumon's own GSettings schema to its schema default
 * without touching GNOME search settings or any other schema.
 *
 * Uses a temporary cloned Gio.Settings instance sharing schema, backend, and
 * path so `delay()` never permanently puts the caller's shared instance into
 * delayed-apply mode (`apply()` commits writes but does not undo `delay()`).
 *
 * @param {object} settings Gio.Settings instance for Lumon's schema.
 * @returns {string[]} Keys that were reset.
 */
export function resetAllLumonSettings(settings) {
    if (!settings)
        return [];

    const keys = settings.settings_schema?.list_keys?.() ?? [];
    const canClone =
        typeof settings.constructor?.new_full === 'function' &&
        settings.settings_schema &&
        settings.backend;

    if (!canClone) {
        for (const key of keys)
            settings.reset(key);
        return keys;
    }

    const batch = settings.constructor.new_full(
        settings.settings_schema,
        settings.backend,
        settings.path ?? null,
    );
    batch.delay();
    try {
        for (const key of keys)
            batch.reset(key);
    } finally {
        batch.apply();
    }

    return keys;
}
