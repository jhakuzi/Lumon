/**
 * Pure, GI-free prefix parser for optional targeted search categories.
 *
 * When enabled, only the first non-whitespace character is checked against the
 * four supported prefixes (@, /, =, :). The visible entry text is never modified.
 */

export const PREFIX_LIST = [
    {
        prefix: '@',
        category: 'applications',
        label: 'Applications',
        example: '@firefox',
        targetProviderIds: ['applications'],
        localFilter: 'apps-only',
        hint: 'Search applications…',
        unavailableMessage: 'Application search is unavailable',
    },
    {
        prefix: '/',
        category: 'files',
        label: 'Files and Folders',
        example: '/document',
        targetProviderIds: ['org.gnome.Nautilus.desktop'],
        localFilter: null,
        hint: 'Search files and folders…',
        unavailableMessage: 'File search is unavailable',
    },
    {
        prefix: '=',
        category: 'calculator',
        label: 'Calculator',
        example: '=125*4',
        targetProviderIds: ['org.gnome.Calculator.desktop'],
        localFilter: null,
        hint: 'Enter a calculation…',
        unavailableMessage: 'Calculator search is unavailable',
    },
    {
        prefix: ':',
        category: 'settings',
        label: 'Settings',
        example: ':bluetooth',
        targetProviderIds: ['org.gnome.Settings.desktop'],
        localFilter: null,
        hint: 'Search settings…',
        unavailableMessage: 'Settings search is unavailable',
    },
];

const PREFIX_MAP = new Map(PREFIX_LIST.map(entry => [entry.prefix, entry]));

/**
 * Parses a raw search input string into either a normal global search or a
 * targeted prefixed category search.
 *
 * @param {string} rawQuery Raw text from the search entry.
 * @param {{enablePrefixes?: boolean}} [options={}]
 * @returns {{
 *   isEmpty: boolean,
 *   isPrefixed: boolean,
 *   isPrefixOnly: boolean,
 *   prefix: string|null,
 *   category: string|null,
 *   categoryKey: string,
 *   query: string,
 *   terms: string[],
 *   targetProviderIds: string[]|null,
 *   localFilter: string|null,
 *   hint: string,
 *   unavailableMessage: string,
 * }}
 */
export function parseSearchQuery(rawQuery, {enablePrefixes = false} = {}) {
    const trimmed = String(rawQuery ?? '').trim();
    if (!trimmed) {
        return {
            isEmpty: true,
            isPrefixed: false,
            isPrefixOnly: false,
            prefix: null,
            category: null,
            categoryKey: 'global',
            query: '',
            terms: [],
            targetProviderIds: null,
            localFilter: null,
            hint: '',
            unavailableMessage: '',
        };
    }

    if (enablePrefixes) {
        const meta = PREFIX_MAP.get(trimmed[0]);
        if (meta) {
            const remainder = trimmed.slice(1).trim();
            const terms = remainder ? remainder.split(/\s+/).filter(Boolean) : [];
            return {
                isEmpty: false,
                isPrefixed: true,
                isPrefixOnly: terms.length === 0,
                prefix: meta.prefix,
                category: meta.category,
                categoryKey: `prefix:${meta.category}`,
                query: remainder,
                terms,
                targetProviderIds: meta.targetProviderIds,
                localFilter: meta.localFilter,
                hint: meta.hint,
                unavailableMessage: meta.unavailableMessage,
            };
        }
    }

    return {
        isEmpty: false,
        isPrefixed: false,
        isPrefixOnly: false,
        prefix: null,
        category: null,
        categoryKey: 'global',
        query: trimmed,
        terms: trimmed.split(/\s+/).filter(Boolean),
        targetProviderIds: null,
        localFilter: null,
        hint: '',
        unavailableMessage: '',
    };
}
