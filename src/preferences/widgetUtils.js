import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

/**
 * Creates a shortcut preview label using Adw.ShortcutLabel when available,
 * falling back to Gtk.ShortcutLabel.
 */
export function createShortcutLabel(accelerator, disabledText, alignProps = {}) {
    const props = {
        accelerator: accelerator ?? '',
        disabled_text: disabledText,
        ...alignProps,
    };

    if (typeof Adw.ShortcutLabel === 'function')
        return new Adw.ShortcutLabel(props);

    return new Gtk.ShortcutLabel(props);
}

/**
 * Binds an integer GSettings key bidirectionally to an Adw.SpinRow while
 * guarding against settings-to-UI sync write-backs.
 */
export function bindIntSpinRow(settings, key, row, signalCleanups) {
    let syncing = false;
    const syncFromSettings = () => {
        const value = settings.get_int(key);
        if (Math.round(row.get_value()) !== value) {
            syncing = true;
            try {
                row.set_value(value);
            } finally {
                syncing = false;
            }
        }
    };

    const rowChangedId = row.connect('notify::value', () => {
        if (syncing)
            return;
        const value = Math.round(row.get_value());
        if (settings.get_int(key) !== value)
            settings.set_int(key, value);
    });

    const settingsChangedId = settings.connect(`changed::${key}`, syncFromSettings);
    syncFromSettings();

    signalCleanups.push(() => {
        row.disconnect(rowChangedId);
        settings.disconnect(settingsChangedId);
    });
}
