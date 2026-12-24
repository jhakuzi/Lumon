/**
 * Pure, GI-free positioning helpers shared by the GNOME Shell runtime,
 * GTK4/Libadwaita preferences UI, and automated GJS test suite.
 */

export const ANCHORS = [
    'top-left',
    'top-center',
    'top-right',
    'center-left',
    'center',
    'center-right',
    'bottom-left',
    'bottom-center',
    'bottom-right',
];

export const DEFAULT_ANCHOR = 'top-center';
export const BASE_MARGIN_PX = 16;
export const MIN_USABLE_RESULTS_PX = 56;
export const DEFAULT_EDGE_MARGIN_PERCENT = 15;

export const POSITION_SETTING_KEYS = [
    'monitor-mode',
    'monitor-index',
    'monitor-connector',
    'position-preset',
    'top-margin-percent',
    'offset-x',
    'offset-y',
];

const ANCHOR_SET = new Set(ANCHORS);

/**
 * Maps legacy and unknown position preset values to one of the 9 canonical anchors.
 *
 * @param {string} preset Stored GSettings position-preset string.
 * @returns {string} Canonical anchor ID.
 */
export function normalizeAnchor(preset) {
    if (ANCHOR_SET.has(preset))
        return preset;
    if (preset === 'top' || preset === 'custom')
        return 'top-center';
    return DEFAULT_ANCHOR;
}

/**
 * Decomposes a position preset into horizontal/vertical axes, expansion direction,
 * edge-distance applicability, and legacy custom flag.
 *
 * @param {string} preset Stored or canonical position preset.
 * @returns {{
 *   anchor: string,
 *   horizontal: 'left'|'center'|'right',
 *   vertical: 'top'|'center'|'bottom',
 *   expandDirection: 'down'|'up',
 *   usesEdgeDistance: boolean,
 *   isLegacyCustom: boolean,
 * }}
 */
export function getAnchorAxes(preset) {
    const isLegacyCustom = preset === 'custom';
    const anchor = normalizeAnchor(preset);

    let horizontal = 'center';
    if (anchor.endsWith('-left'))
        horizontal = 'left';
    else if (anchor.endsWith('-right'))
        horizontal = 'right';

    let vertical = 'center';
    if (anchor.startsWith('top-'))
        vertical = 'top';
    else if (anchor.startsWith('bottom-'))
        vertical = 'bottom';

    const expandDirection = vertical === 'bottom' ? 'up' : 'down';
    const usesEdgeDistance = vertical !== 'center';

    return {
        anchor,
        horizontal,
        vertical,
        expandDirection,
        usesEdgeDistance,
        isLegacyCustom,
    };
}

/**
 * Returns the expansion direction for a position preset.
 *
 * @param {string} preset
 * @returns {'down'|'up'}
 */
export function getExpansionDirection(preset) {
    return getAnchorAxes(preset).expandDirection;
}

/**
 * Formats a concise human-readable monitor label suitable for combo rows.
 *
 * @param {object} info
 * @param {string|null} [info.manufacturer]
 * @param {string|null} [info.model]
 * @param {string|null} [info.description]
 * @param {string|null} [info.connector]
 * @param {number} [info.width]
 * @param {number} [info.height]
 * @param {number} [info.index]
 * @param {boolean} [info.duplicateBaseName=false]
 * @returns {string}
 */
export function formatMonitorLabel({
    manufacturer = '',
    model = '',
    description = '',
    connector = '',
    width = 0,
    height = 0,
    index = 0,
    duplicateBaseName = false,
} = {}) {
    const mfg = String(manufacturer ?? '').trim();
    const mdl = String(model ?? '').trim();
    const desc = String(description ?? '').trim();
    const conn = String(connector ?? '').trim();

    let name = '';
    if (mfg && mdl) {
        name = mdl.toLowerCase().startsWith(mfg.toLowerCase())
            ? mdl
            : `${mfg} ${mdl}`;
    } else if (mdl) {
        name = mdl;
    } else if (desc) {
        name = desc;
    } else if (mfg) {
        name = mfg;
    }

    const resSuffix = width > 0 && height > 0 ? `${width}×${height}` : '';
    let label = '';

    if (name && conn)
        label = `${name} (${conn})`;
    else if (name)
        label = name;
    else if (conn)
        label = resSuffix ? `${conn} (${resSuffix})` : conn;
    else if (resSuffix)
        label = `Display ${index + 1} (${resSuffix})`;
    else
        label = `Display ${index + 1}`;

    if (duplicateBaseName && resSuffix && !label.includes(resSuffix))
        label = `${label} — ${resSuffix}`;

    return label;
}

/**
 * Resolves the target monitor descriptor without mutating persistent settings.
 *
 * @param {object} params
 * @param {string} params.mode 'current' | 'primary' | 'connector' | 'index'.
 * @param {string} [params.monitorConnector=''] Preferred connector string.
 * @param {number} [params.monitorIndex=0] Legacy monitor index.
 * @param {Array<object>} params.monitors Connected monitor descriptors.
 * @param {number} [params.currentMonitorIndex=-1] Current monitor index.
 * @param {number} [params.primaryMonitorIndex=-1] Primary monitor index.
 * @param {{index?: number, connector?: string|null}|null} [params.lockedMonitor=null]
 *   Monitor locked while the runner is open in 'current' mode.
 * @returns {{monitor: object, usedFallback: boolean}|null}
 */
export function resolveTargetMonitor({
    mode = 'current',
    monitorConnector = '',
    monitorIndex = 0,
    monitors = [],
    currentMonitorIndex = -1,
    primaryMonitorIndex = -1,
    lockedMonitor = null,
} = {}) {
    if (!Array.isArray(monitors) || monitors.length === 0)
        return null;

    const findByIndex = idx => {
        if (typeof idx !== 'number' || idx < 0)
            return null;
        return monitors.find(m => m && m.index === idx) ??
            (idx < monitors.length && monitors[idx] ? monitors[idx] : null);
    };

    const findByConnector = connector => {
        const clean = String(connector ?? '').trim();
        if (!clean)
            return null;
        return monitors.find(m => m && m.connector === clean) ?? null;
    };

    const fallbackMonitor = () =>
        findByIndex(currentMonitorIndex) ??
        findByIndex(primaryMonitorIndex) ??
        monitors.find(Boolean) ??
        null;

    if (mode === 'primary') {
        const primary = findByIndex(primaryMonitorIndex);
        if (primary)
            return {monitor: primary, usedFallback: false};
        const fb = monitors.find(Boolean) ?? null;
        return fb ? {monitor: fb, usedFallback: true} : null;
    }

    if (mode === 'connector') {
        const matched = findByConnector(monitorConnector);
        if (matched)
            return {monitor: matched, usedFallback: false};
        const fb = fallbackMonitor();
        return fb ? {monitor: fb, usedFallback: true} : null;
    }

    if (mode === 'index') {
        const matched = findByIndex(monitorIndex);
        if (matched)
            return {monitor: matched, usedFallback: false};
        const fb = fallbackMonitor();
        return fb ? {monitor: fb, usedFallback: true} : null;
    }

    // 'current' mode: keep the monitor locked while Lumon is open so moving the
    // pointer does not jump an already-open runner across displays.
    if (lockedMonitor) {
        const lockedByConn = lockedMonitor.connector
            ? findByConnector(lockedMonitor.connector)
            : null;
        if (lockedByConn)
            return {monitor: lockedByConn, usedFallback: false};

        const lockedByIndex = findByIndex(lockedMonitor.index);
        if (lockedByIndex)
            return {monitor: lockedByIndex, usedFallback: false};
    }

    const current = fallbackMonitor();
    return current ? {monitor: current, usedFallback: false} : null;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}

/**
 * Pure coordinate calculation for all nine anchor positions, downward and upward
 * expansion, work-area clamping, negative coordinates, scaling, and offsets.
 *
 * @param {object} params
 * @param {{x: number, y: number, width: number, height: number}} params.workArea
 * @param {number} [params.scaleFactor=1] Stage scale factor (never double-scaled).
 * @param {number} [params.desiredWidth=640] Desired runner width in logical pixels.
 * @param {number} [params.collapsedHeight=0] Search-entry-only height in stage pixels.
 * @param {string} [params.positionPreset='top-center']
 * @param {number} [params.edgeMarginPercent=15]
 * @param {number} [params.offsetX=0] Horizontal offset in logical pixels.
 * @param {number} [params.offsetY=0] Vertical offset in logical pixels.
 * @param {number} [params.minResultsHeight=0] Minimum expansion headroom in stage pixels.
 * @returns {object|null}
 */
export function computeAnchorGeometry({
    workArea,
    scaleFactor = 1,
    desiredWidth = 640,
    collapsedHeight = 0,
    positionPreset = DEFAULT_ANCHOR,
    edgeMarginPercent = DEFAULT_EDGE_MARGIN_PERCENT,
    offsetX = 0,
    offsetY = 0,
    minResultsHeight = 0,
} = {}) {
    if (!workArea || workArea.width <= 0 || workArea.height <= 0)
        return null;

    const effectiveScale = Number.isFinite(scaleFactor) && scaleFactor > 0
        ? scaleFactor
        : 1;
    const entryHeight = Math.max(0, collapsedHeight);

    const {
        anchor,
        horizontal,
        vertical,
        expandDirection,
        usesEdgeDistance,
        isLegacyCustom,
    } = getAnchorAxes(positionPreset);

    const margin = Math.round(BASE_MARGIN_PX * effectiveScale);
    const scaledDesiredWidth = Math.round(desiredWidth * effectiveScale);
    const width = workArea.width <= margin * 2
        ? Math.max(1, workArea.width)
        : Math.min(scaledDesiredWidth, Math.max(1, workArea.width - margin * 2));

    const horizMargin = Math.min(
        margin,
        Math.max(0, Math.floor((workArea.width - width) / 2)),
    );
    const minX = workArea.x + horizMargin;
    const maxX = Math.max(minX, workArea.x + workArea.width - width - horizMargin);

    // Horizontal alignment never uses vertical edge-distance percentage.
    let baseX;
    if (horizontal === 'left')
        baseX = workArea.x + horizMargin;
    else if (horizontal === 'right')
        baseX = workArea.x + workArea.width - width - horizMargin;
    else
        baseX = workArea.x + Math.round((workArea.width - width) / 2);

    const scaledOffsetX = Math.round(offsetX * effectiveScale);
    const x = clamp(baseX + scaledOffsetX, minX, maxX);

    const vertMargin = workArea.height > entryHeight + margin * 2 ? margin : 0;
    const workBottom = workArea.y + workArea.height - vertMargin;
    const minEntryY = workArea.y + vertMargin;
    const maxEntryY = Math.max(minEntryY, workBottom - entryHeight);

    const edgeFraction = isLegacyCustom
        ? 0
        : clamp(edgeMarginPercent, 0, 80) / 100;

    // Anchor strictly using collapsedHeight so the entry stays stationary
    // while search results appear, disappear, or resize.
    let baseEntryY;
    if (vertical === 'top')
        baseEntryY = workArea.y + Math.round(workArea.height * edgeFraction);
    else if (vertical === 'bottom')
        baseEntryY = (workArea.y + workArea.height - Math.round(workArea.height * edgeFraction)) - entryHeight;
    else
        baseEntryY = workArea.y + Math.round((workArea.height - entryHeight) / 2);

    const scaledOffsetY = Math.round(offsetY * effectiveScale);
    let entryY = clamp(baseEntryY + scaledOffsetY, minEntryY, maxEntryY);

    // Preserve minimal usable expansion headroom under extreme offsets or tiny work areas.
    const maxPossibleResults = Math.max(0, workBottom - minEntryY - entryHeight);
    const minUsable = minResultsHeight > 0
        ? Math.min(Math.round(minResultsHeight), maxPossibleResults)
        : 0;

    let entryBottom;
    let maxHeight;
    let anchorBoxY;

    if (expandDirection === 'up') {
        if (entryY - minEntryY < minUsable)
            entryY = Math.min(maxEntryY, minEntryY + minUsable);

        entryBottom = entryY + entryHeight;
        maxHeight = Math.max(entryHeight, entryBottom - minEntryY);
        anchorBoxY = entryBottom - maxHeight;
    } else {
        if (workBottom - (entryY + entryHeight) < minUsable)
            entryY = Math.max(minEntryY, workBottom - entryHeight - minUsable);

        entryBottom = entryY + entryHeight;
        maxHeight = Math.max(entryHeight, workBottom - entryY);
        anchorBoxY = entryY;
    }

    return {
        x,
        y: entryY,
        entryY,
        entryBottom,
        anchorBoxY,
        width,
        maxHeight,
        availableResultsHeight: Math.max(0, maxHeight - entryHeight),
        scaleFactor: effectiveScale,
        workArea,
        anchor,
        expandDirection,
        horizontal,
        vertical,
        usesEdgeDistance,
    };
}

/**
 * Executes a batch of GSettings mutations using a temporary cloned settings
 * instance so the caller's shared Gio.Settings instance is never permanently
 * switched into delayed-apply mode (`Gio.Settings.delay()` cannot be undone
 * by `apply()`).
 *
 * @param {object} settings Shared Gio.Settings instance.
 * @param {Function} mutate Callback receiving the target settings instance.
 */
export function runBatchedSettings(settings, mutate) {
    if (!settings || typeof mutate !== 'function')
        return;

    const canClone =
        typeof settings.constructor?.new_full === 'function' &&
        settings.settings_schema &&
        settings.backend;

    if (!canClone) {
        mutate(settings);
        return;
    }

    const batch = settings.constructor.new_full(
        settings.settings_schema,
        settings.backend,
        settings.path ?? null,
    );
    batch.delay();
    try {
        mutate(batch);
        batch.apply();
    } catch (e) {
        batch.revert();
        throw e;
    }
}

/**
 * Resets only positioning-related GSettings keys using schema defaults,
 * batching updates through a temporary settings instance so the shared
 * preferences instance remains in immediate-apply mode.
 *
 * @param {object} settings Gio.Settings instance.
 */
export function resetPositionSettings(settings) {
    if (!settings)
        return;

    runBatchedSettings(settings, target => {
        for (const key of POSITION_SETTING_KEYS)
            target.reset(key);
    });
}

/**
 * Checks whether all positioning-related GSettings keys currently match
 * their schema defaults.
 *
 * @param {object} settings Gio.Settings instance.
 * @returns {boolean}
 */
export function isPositionDefault(settings) {
    if (!settings)
        return true;

    const mode = settings.get_string('monitor-mode');
    for (const key of POSITION_SETTING_KEYS) {
        if (key === 'monitor-connector' && mode !== 'connector')
            continue;
        if (key === 'monitor-index' && mode !== 'index')
            continue;

        const current = settings.get_value(key);
        const def = settings.get_default_value(key);
        if (!current || !def || !current.equal(def))
            return false;
    }

    return true;
}

/**
 * Maps connected monitor indices to their connector identifiers using
 * Meta.MonitorManager so `'current'` monitor locking survives hotplug index
 * shifts even when `monitor-connector` is empty.
 *
 * @param {object|null} monitorManager Meta.MonitorManager-compatible object.
 * @param {string} [savedConnector=''] Optional saved connector fallback.
 * @returns {Map<number, string>}
 */
export function mapMonitorConnectors(monitorManager, savedConnector = '') {
    const byIndex = new Map();
    if (!monitorManager)
        return byIndex;

    if (typeof monitorManager.get_monitors === 'function' &&
        typeof monitorManager.get_monitor_for_connector === 'function') {
        try {
            const list = monitorManager.get_monitors() ?? [];
            for (const mon of list) {
                const connector = typeof mon?.get_connector === 'function'
                    ? String(mon.get_connector() ?? '').trim()
                    : '';
                if (!connector)
                    continue;
                const index = monitorManager.get_monitor_for_connector(connector);
                if (typeof index === 'number' && index >= 0)
                    byIndex.set(index, connector);
            }
        } catch {
            // Fall through to savedConnector fallback.
        }
    }

    const cleanSaved = String(savedConnector ?? '').trim();
    if (cleanSaved && typeof monitorManager.get_monitor_for_connector === 'function') {
        try {
            const idx = monitorManager.get_monitor_for_connector(cleanSaved);
            if (typeof idx === 'number' && idx >= 0 && !byIndex.has(idx))
                byIndex.set(idx, cleanSaved);
        } catch {
            // Ignore lookup errors.
        }
    }

    return byIndex;
}
