import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {resetAllLumonSettings} from '../search/providerConfig.js';

export const LUMON_ICON_NAME = 'uk.nachten.Lumon';
export const FALLBACK_ICON_NAME = 'system-search-symbolic';
export const APPROVED_EASTER_EGG = 'Please enjoy each search result equally.';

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
 * Formats the About dialog comments using Pango markup with safe escaping
 * for the translatable description while keeping the approved English phrase
 * intact.
 *
 * @param {string} description Translated ordinary application description.
 * @returns {string}
 */
export function buildAboutComments(description) {
    const escaped = GLib.markup_escape_text(String(description ?? ''), -1);
    return `${escaped}\n\n<i>${APPROVED_EASTER_EGG}</i>`;
}

/**
 * Resolves the extension root directory relative to this module so icon
 * registration works across installed, relocated, and preview environments
 * without hardcoded paths.
 *
 * @returns {string}
 */
export function resolveDefaultExtensionDir() {
    const modulePath = GLib.filename_from_uri(import.meta.url)[0];
    const prefsDir = GLib.path_get_dirname(modulePath);
    const srcDir = GLib.path_get_dirname(prefsDir);
    return GLib.path_get_dirname(srcDir);
}

/**
 * Registers the extension's bundled hicolor icon directory with GTK's icon
 * theme (without duplicates) and verifies that `uk.nachten.Lumon` resolves.
 * Falls back to `system-search-symbolic` with a warning if unavailable.
 *
 * @param {string|null} [extensionDir=null] Optional extension root override.
 * @returns {{iconName: string, resolved: boolean, iconsDir: string}}
 */
export function registerExtensionIcons(extensionDir = null) {
    const rootDir = extensionDir || resolveDefaultExtensionDir();
    const iconsDir = GLib.build_filenamev([rootDir, 'icons']);

    const display = Gdk.Display.get_default();
    if (!display) {
        console.warn('[Lumon] No GDK display available for icon theme registration.');
        return {iconName: FALLBACK_ICON_NAME, resolved: false, iconsDir};
    }

    const iconTheme = Gtk.IconTheme.get_for_display(display);
    const existingPaths = iconTheme.get_search_path() ?? [];
    if (!existingPaths.includes(iconsDir))
        iconTheme.add_search_path(iconsDir);

    const resolved = iconTheme.has_icon(LUMON_ICON_NAME);
    if (!resolved) {
        console.warn(
            `[Lumon] Bundled icon "${LUMON_ICON_NAME}" not found in ${iconsDir}; falling back to "${FALLBACK_ICON_NAME}".`,
        );
    }

    return {
        iconName: resolved ? LUMON_ICON_NAME : FALLBACK_ICON_NAME,
        resolved,
        iconsDir,
    };
}

/**
 * Presents Lumon's native Libadwaita About dialog.
 * Displays the selected GPL license and intentionally excludes personal email addresses.
 *
 * Strictly GTK4/GDK4/Libadwaita/Gio — never imports GNOME Shell runtime modules.
 */
export function presentAboutDialog({
    parentWindow,
    metadata,
    extensionDir = null,
    gettext: _,
}) {
    const {iconName} = registerExtensionIcons(extensionDir);

    const props = {
        application_name: 'Lumon',
        developer_name: 'Nachten',
        website: 'https://github.com/jhakuzi/Lumon',
        issue_url: 'https://github.com/jhakuzi/Lumon/issues',
        comments: buildAboutComments(_('A lightweight, native search launcher for GNOME.')),
        application_icon: iconName,
        license_type: Gtk.License.GPL_2_0,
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
export function attachPreferencesMenu({
    window,
    settings,
    metadata,
    extensionDir = null,
    gettext: _,
    fallbackPage = null,
}) {
    registerExtensionIcons(extensionDir);

    const actionGroup = new Gio.SimpleActionGroup();

    const resetAction = new Gio.SimpleAction({name: 'reset-defaults'});
    const resetId = resetAction.connect('activate', () => {
        presentResetDefaultsDialog({parentWindow: window, settings, gettext: _});
    });
    actionGroup.add_action(resetAction);

    const aboutAction = new Gio.SimpleAction({name: 'about'});
    const aboutId = aboutAction.connect('activate', () => {
        presentAboutDialog({
            parentWindow: window,
            metadata,
            extensionDir,
            gettext: _,
        });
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
    let fallbackGroup = null;
    let fallbackRowCleanups = [];

    if (headerBar) {
        headerBar.pack_end(menuButton);
    } else if (fallbackPage && typeof fallbackPage.add === 'function') {
        fallbackGroup = new Adw.PreferencesGroup({
            title: _('Lumon'),
        });

        const resetRow = new Adw.ActionRow({
            title: _('Restore Default Settings…'),
            activatable: true,
        });
        resetRow.add_suffix(new Gtk.Image({
            icon_name: 'edit-undo-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        const resetRowId = resetRow.connect('activated', () => {
            presentResetDefaultsDialog({parentWindow: window, settings, gettext: _});
        });
        fallbackRowCleanups.push(() => resetRow.disconnect(resetRowId));
        fallbackGroup.add(resetRow);

        const aboutRow = new Adw.ActionRow({
            title: _('About Lumon'),
            activatable: true,
        });
        aboutRow.add_suffix(new Gtk.Image({
            icon_name: 'help-about-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        const aboutRowId = aboutRow.connect('activated', () => {
            presentAboutDialog({
                parentWindow: window,
                metadata,
                extensionDir,
                gettext: _,
            });
        });
        fallbackRowCleanups.push(() => aboutRow.disconnect(aboutRowId));
        fallbackGroup.add(aboutRow);

        fallbackPage.add(fallbackGroup);
    }

    return () => {
        resetAction.disconnect(resetId);
        aboutAction.disconnect(aboutId);
        if (headerBar) {
            try {
                headerBar.remove(menuButton);
            } catch {
                // Header bar may already be disposed.
            }
        }
        if (fallbackGroup) {
            for (const fn of fallbackRowCleanups)
                fn();
            fallbackRowCleanups = [];
            try {
                fallbackPage.remove(fallbackGroup);
            } catch {
                // Page may already be disposed.
            }
            fallbackGroup = null;
        }
        window.insert_action_group('lumon', null);
    };
}
