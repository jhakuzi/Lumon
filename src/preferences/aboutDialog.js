import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {resetAllLumonSettings} from '../search/providerConfig.js';

function findHeaderBar(widget) {
    if (!widget)
        return null;
    if (widget instanceof Adw.HeaderBar)
        return widget;

    for (let child = widget.get_first_child?.(); child; child = child.get_next_sibling?.()) {
        const found = findHeaderBar(child);
        if (found)
            return found;
    }
    return null;
}

/**
 * Presents Lumon's native Libadwaita About dialog.
 * Omits license and copyright fields until a license is chosen in Phase 6,
 * and intentionally excludes personal email addresses.
 *
 * Strictly GTK4/Libadwaita/Gio — never imports GNOME Shell runtime modules.
 */
export function presentAboutDialog({parentWindow, metadata, gettext: _}) {
    const props = {
        application_name: 'Lumon',
        developer_name: 'Nachten',
        website: 'https://github.com/jhakuzi/Lumon',
        issue_url: 'https://github.com/jhakuzi/Lumon/issues',
        comments: _('A lightweight, native search launcher for GNOME.'),
        application_icon: 'system-search-symbolic',
    };

    if (typeof metadata?.['version-name'] === 'string' && metadata['version-name'].trim())
        props.version = metadata['version-name'].trim();
    else if (typeof metadata?.version === 'number' || typeof metadata?.version === 'string')
        props.version = String(metadata.version);

    const dialog = new Adw.AboutDialog(props);
    dialog.present(parentWindow);
    return dialog;
}

/**
 * Presents a native confirmation dialog before resetting all Lumon GSettings
 * keys to their schema defaults. Never touches GNOME or other extension settings.
 */
export function presentResetDefaultsDialog({parentWindow, settings, gettext: _}) {
    const dialog = new Adw.AlertDialog({
        heading: _('Restore Default Settings?'),
        body: _('All Lumon settings will be restored to their default values. This cannot be undone.'),
    });

    dialog.add_response('cancel', _('Cancel'));
    dialog.add_response('reset', _('Restore Defaults'));
    dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.set_default_response('cancel');
    dialog.set_close_response('cancel');

    const responseId = dialog.connect('response', (_dlg, response) => {
        dialog.disconnect(responseId);
        if (response === 'reset') {
            resetAllLumonSettings(settings);
            if (typeof parentWindow?.add_toast === 'function') {
                parentWindow.add_toast(new Adw.Toast({
                    title: _('Default settings restored'),
                    timeout: 2,
                }));
            }
        }
    });

    dialog.present(parentWindow);
    return dialog;
}

/**
 * Attaches a native hamburger menu with "Restore Default Settings…" and
 * "About Lumon" to an Adw.PreferencesWindow's header bar.
 *
 * @returns {Function} Cleanup callback removing registered window actions.
 */
export function attachPreferencesMenu({window, settings, metadata, gettext: _}) {
    const actionGroup = new Gio.SimpleActionGroup();

    const resetAction = new Gio.SimpleAction({name: 'reset-defaults'});
    const resetId = resetAction.connect('activate', () => {
        presentResetDefaultsDialog({parentWindow: window, settings, gettext: _});
    });
    actionGroup.add_action(resetAction);

    const aboutAction = new Gio.SimpleAction({name: 'about'});
    const aboutId = aboutAction.connect('activate', () => {
        presentAboutDialog({parentWindow: window, metadata, gettext: _});
    });
    actionGroup.add_action(aboutAction);

    window.insert_action_group('lumon', actionGroup);

    const menu = new Gio.Menu();
    menu.append(_('Restore Default Settings…'), 'lumon.reset-defaults');
    menu.append(_('About Lumon'), 'lumon.about');

    const menuButton = new Gtk.MenuButton({
        icon_name: 'open-menu-symbolic',
        menu_model: menu,
        tooltip_text: _('Main Menu'),
    });
    menuButton.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Main Menu')],
    );

    const headerBar = findHeaderBar(window);
    if (headerBar)
        headerBar.pack_end(menuButton);

    return () => {
        resetAction.disconnect(resetId);
        aboutAction.disconnect(aboutId);
        window.insert_action_group('lumon', null);
    };
}
