import Gio from 'gi://Gio';

const KEY_ESCAPE = 0xff1b;
const KEY_F1 = 0xffbe;
const KEY_F12 = 0xffc9;

const MOD_CONTROL = 1 << 2;
const MOD_ALT = 1 << 3;
const MOD_SUPER = 1 << 26;
const MOD_HYPER = 1 << 27;
const MOD_META = 1 << 28;
const PRIMARY_MOD_MASK = MOD_CONTROL | MOD_ALT | MOD_SUPER | MOD_HYPER | MOD_META;

const MODIFIER_KEYVALS = new Set([
    0xffe1, 0xffe2, // Shift_L, Shift_R
    0xffe3, 0xffe4, // Control_L, Control_R
    0xffe5, 0xffe6, // Caps_Lock, Shift_Lock
    0xffe7, 0xffe8, // Meta_L, Meta_R
    0xffe9, 0xffea, // Alt_L, Alt_R
    0xffeb, 0xffec, // Super_L, Super_R
    0xffed, 0xffee, // Hyper_L, Hyper_R
    0xff7f,         // Num_Lock
    0xff14,         // Scroll_Lock
    0xfe03,         // ISO_Level3_Shift
    0xfe11,         // ISO_Level5_Shift
]);

const DISALLOWED_BARE_KEYS = new Set([
    KEY_ESCAPE,
    0xff0d, // Return
    0xff8d, // KP_Enter
    0xfe08, // ISO_Enter
    0xff09, // Tab
    0xfe20, // ISO_Left_Tab
    0xff08, // BackSpace
    0xffff, // Delete
    0x0020, // space
]);

const CANONICAL_MODIFIER_ORDER = [
    '<Super>',
    '<Control>',
    '<Alt>',
    '<Meta>',
    '<Hyper>',
    '<Shift>',
];

const CONFLICT_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    'org.gnome.settings-daemon.plugins.media-keys',
];

export function isModifierKeyval(keyval) {
    return MODIFIER_KEYVALS.has(keyval);
}

export function isFunctionKeyval(keyval) {
    return keyval >= KEY_F1 && keyval <= KEY_F12;
}

/**
 * Canonicalizes a GTK/GNOME accelerator string for reliable comparison
 * across aliases (<Primary>/<Control>, <Mod4>/<Super>, <Mod1>/<Alt>).
 *
 * @param {string} accel Raw accelerator string.
 * @returns {string}
 */
export function normalizeAccelerator(accel) {
    if (typeof accel !== 'string')
        return '';

    const trimmed = accel.trim();
    if (!trimmed)
        return '';

    const modMatches = trimmed.match(/<[^>]+>/g) ?? [];
    const keyPart = trimmed.replace(/<[^>]+>/g, '').trim().toLowerCase();
    if (!keyPart)
        return '';

    const normalizedMods = new Set();
    for (const rawMod of modMatches) {
        const mod = rawMod.toLowerCase();
        if (mod === '<primary>' || mod === '<ctrl>' || mod === '<control>')
            normalizedMods.add('<Control>');
        else if (mod === '<mod4>' || mod === '<super>')
            normalizedMods.add('<Super>');
        else if (mod === '<mod1>' || mod === '<alt>')
            normalizedMods.add('<Alt>');
        else if (mod === '<shift>')
            normalizedMods.add('<Shift>');
        else if (mod === '<meta>')
            normalizedMods.add('<Meta>');
        else if (mod === '<hyper>')
            normalizedMods.add('<Hyper>');
    }

    let ordered = '';
    for (const mod of CANONICAL_MODIFIER_ORDER) {
        if (normalizedMods.has(mod))
            ordered += mod;
    }

    return `${ordered}${keyPart}`;
}

/**
 * Validates a captured key press for use as a global runner toggle shortcut.
 *
 * @param {object} params
 * @param {number} params.keyval GDK/X11 keysym value.
 * @param {number} params.modifiers Filtered modifier bitmask (lock/mouse bits stripped).
 * @param {string} params.accelerator Result of Gtk.accelerator_name(keyval, modifiers).
 * @param {boolean} params.isValidAccel Result of Gtk.accelerator_valid(keyval, modifiers).
 * @returns {{action?: 'cancel', valid?: boolean, reason?: string, accelerator?: string}}
 */
export function validateShortcutInput({keyval, modifiers = 0, accelerator = '', isValidAccel = true}) {
    if (keyval === KEY_ESCAPE && modifiers === 0)
        return {action: 'cancel', valid: false};

    if (isModifierKeyval(keyval))
        return {valid: false, reason: 'modifier-only'};

    const hasPrimaryMod = (modifiers & PRIMARY_MOD_MASK) !== 0;
    const isFuncKey = isFunctionKeyval(keyval);

    if (!hasPrimaryMod && !isFuncKey)
        return {valid: false, reason: 'needs-modifier'};

    if (!hasPrimaryMod && DISALLOWED_BARE_KEYS.has(keyval))
        return {valid: false, reason: 'invalid'};

    if (!accelerator || !isValidAccel)
        return {valid: false, reason: 'invalid'};

    return {valid: true, accelerator};
}

/**
 * Returns true if the current shortcut array matches the GSettings schema default.
 * Never hardcodes a second default value.
 *
 * @param {Gio.Settings} settings
 * @param {string} [key='toggle-shortcut']
 * @returns {boolean}
 */
export function matchesDefaultShortcut(settings, key = 'toggle-shortcut') {
    const current = settings.get_strv(key).map(normalizeAccelerator).filter(Boolean);
    const defaultVariant = settings.get_default_value(key);
    const defaults = defaultVariant
        ? defaultVariant.deepUnpack().map(normalizeAccelerator).filter(Boolean)
        : [];

    if (current.length !== defaults.length)
        return false;

    for (let i = 0; i < current.length; i++) {
        if (current[i] !== defaults[i])
            return false;
    }

    return true;
}

function formatKeyLabel(keyName) {
    return keyName
        .split('-')
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

/**
 * Best-effort conflict check against standard installed GNOME shortcut schemas.
 * Cannot detect every third-party application or compositor shortcut.
 *
 * @param {string} accelerator Candidate accelerator string.
 * @param {object} [options]
 * @param {Gio.SettingsSchemaSource|null} [options.schemaSource]
 * @param {string[]} [options.schemaIds]
 * @param {string} [options.ignoreSchemaId]
 * @returns {{schemaId: string, key: string, label: string}|null}
 */
export function findShortcutConflict(
    accelerator,
    {
        schemaSource = Gio.SettingsSchemaSource.get_default(),
        schemaIds = CONFLICT_SCHEMAS,
        ignoreSchemaId = 'org.gnome.shell.extensions.lumon',
    } = {},
) {
    const target = normalizeAccelerator(accelerator);
    if (!target || !schemaSource)
        return null;

    for (const schemaId of schemaIds) {
        if (schemaId === ignoreSchemaId)
            continue;

        const schema = schemaSource.lookup(schemaId, true);
        if (!schema || !schema.get_path())
            continue;

        let settings;
        try {
            settings = new Gio.Settings({settings_schema: schema});
        } catch {
            continue;
        }

        for (const key of schema.list_keys()) {
            const schemaKey = schema.get_key(key);
            if (schemaKey.get_value_type().dup_string() !== 'as')
                continue;

            let bindings;
            try {
                bindings = settings.get_strv(key);
            } catch {
                continue;
            }

            if (!Array.isArray(bindings))
                continue;

            for (const existing of bindings) {
                if (normalizeAccelerator(existing) === target) {
                    const summary = schemaKey.get_summary?.()?.trim();
                    return {
                        schemaId,
                        key,
                        label: summary || formatKeyLabel(key),
                    };
                }
            }
        }
    }

    return null;
}
