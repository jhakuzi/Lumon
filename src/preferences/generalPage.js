import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {presentShortcutDialog} from './shortcutDialog.js';
import {matchesDefaultShortcut} from './shortcutUtils.js';
import {bindIntSpinRow, createShortcutLabel} from './widgetUtils.js';

/**
 * Builds Lumon's native Libadwaita General preferences page.
 *
 * Strictly GTK4/Libadwaita/Gio only — never imports GNOME Shell runtime modules.
 */
export function createGeneralPage({settings, window, gettext: _}) {
    const signalCleanups = [];

    const page = new Adw.PreferencesPage({
        title: _('General'),
        icon_name: 'preferences-system-symbolic',
    });

    // Group A — Keyboard
    const keyboardGroup = new Adw.PreferencesGroup({
        title: _('Keyboard'),
    });

    const shortcutRow = new Adw.ActionRow({
        title: _('Keyboard Shortcut'),
        subtitle: _('Open or close Lumon'),
        activatable: true,
    });

    const shortcutLabel = createShortcutLabel(
        settings.get_strv('toggle-shortcut')[0] ?? '',
        _('Disabled'),
        {valign: Gtk.Align.CENTER},
    );

    const resetButton = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
        tooltip_text: _('Reset Shortcut'),
    });
    resetButton.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Reset Shortcut')],
    );

    shortcutRow.add_suffix(shortcutLabel);
    shortcutRow.add_suffix(resetButton);

    const updateShortcutRow = () => {
        const shortcuts = settings.get_strv('toggle-shortcut');
        shortcutLabel.set_accelerator(shortcuts[0] ?? '');

        if (shortcuts.length > 1) {
            shortcutRow.set_subtitle(
                _('Open or close Lumon (%d shortcuts configured)').replace(
                    '%d',
                    String(shortcuts.length),
                ),
            );
        } else {
            shortcutRow.set_subtitle(_('Open or close Lumon'));
        }

        resetButton.set_sensitive(!matchesDefaultShortcut(settings, 'toggle-shortcut'));
    };

    const shortcutChangedId = settings.connect('changed::toggle-shortcut', updateShortcutRow);
    const resetClickedId = resetButton.connect('clicked', () => {
        settings.reset('toggle-shortcut');
    });
    const shortcutActivatedId = shortcutRow.connect('activated', () => {
        presentShortcutDialog({
            parentWindow: window,
            settings,
            key: 'toggle-shortcut',
            gettext: _,
            onClosed: () => shortcutRow.grab_focus(),
        });
    });

    updateShortcutRow();
    signalCleanups.push(() => {
        settings.disconnect(shortcutChangedId);
        resetButton.disconnect(resetClickedId);
        shortcutRow.disconnect(shortcutActivatedId);
    });

    keyboardGroup.add(shortcutRow);
    page.add(keyboardGroup);

    // Group B — Appearance
    const appearanceGroup = new Adw.PreferencesGroup({
        title: _('Appearance'),
    });

    const themes = ['system', 'yaru-dark'];
    const themeRow = new Adw.ComboRow({
        title: _('Launcher Theme'),
        subtitle: _('System follows your active Shell theme. Lumon uses a Yaru-inspired dark palette. High contrast follows the system.'),
        model: Gtk.StringList.new([_('System (Default)'), _('Lumon')]),
    });
    const syncThemeRow = () => {
        const index = themes.indexOf(settings.get_string('theme'));
        themeRow.selected = Math.max(0, index);
    };
    syncThemeRow();
    const themeRowId = themeRow.connect('notify::selected', () => {
        const theme = themes[themeRow.selected];
        if (theme && settings.get_string('theme') !== theme)
            settings.set_string('theme', theme);
    });
    const themeSettingsId = settings.connect('changed::theme', syncThemeRow);
    signalCleanups.push(() => {
        themeRow.disconnect(themeRowId);
        settings.disconnect(themeSettingsId);
    });
    appearanceGroup.add(themeRow);

    const widthAdjustment = new Gtk.Adjustment({
        lower: 320,
        upper: 1600,
        step_increment: 10,
        page_increment: 50,
        value: settings.get_int('width'),
    });

    const widthRow = new Adw.SpinRow({
        title: _('Runner Width'),
        subtitle: _('Width of the search window in pixels'),
        adjustment: widthAdjustment,
        digits: 0,
        numeric: true,
    });
    bindIntSpinRow(settings, 'width', widthRow, signalCleanups);
    appearanceGroup.add(widthRow);

    const maxVisibleAdjustment = new Gtk.Adjustment({
        lower: 3,
        upper: 12,
        step_increment: 1,
        page_increment: 2,
        value: settings.get_int('max-visible-results'),
    });

    const maxVisibleRow = new Adw.SpinRow({
        title: _('Maximum Visible Results'),
        subtitle: _('Scroll to see additional results'),
        adjustment: maxVisibleAdjustment,
        digits: 0,
        numeric: true,
    });
    bindIntSpinRow(settings, 'max-visible-results', maxVisibleRow, signalCleanups);
    appearanceGroup.add(maxVisibleRow);

    const descriptionsRow = new Adw.SwitchRow({
        title: _('Show Result Descriptions'),
        subtitle: _('Display additional information below result titles'),
    });
    settings.bind(
        'show-result-descriptions',
        descriptionsRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    appearanceGroup.add(descriptionsRow);
    page.add(appearanceGroup);

    // Group C — Behavior
    const behaviorGroup = new Adw.PreferencesGroup({
        title: _('Behavior'),
    });

    const outsideClickRow = new Adw.SwitchRow({
        title: _('Close When Clicking Outside'),
        subtitle: _('Dismiss Lumon when clicking outside the search window'),
    });
    settings.bind(
        'close-on-outside-click',
        outsideClickRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    behaviorGroup.add(outsideClickRow);
    page.add(behaviorGroup);

    const cleanup = () => {
        for (const fn of signalCleanups)
            fn();
        signalCleanups.length = 0;
    };

    return {page, cleanup};
}
