import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {
    findShortcutConflict,
    validateShortcutInput,
} from './shortcutUtils.js';

function createShortcutLabel(accelerator, disabledText) {
    if (typeof Adw.ShortcutLabel === 'function') {
        return new Adw.ShortcutLabel({
            accelerator: accelerator ?? '',
            disabled_text: disabledText,
            halign: Gtk.Align.CENTER,
        });
    }

    return new Gtk.ShortcutLabel({
        accelerator: accelerator ?? '',
        disabled_text: disabledText,
        halign: Gtk.Align.CENTER,
    });
}

/**
 * Presents a native modal Adw.Dialog for recording a new global shortcut.
 *
 * Strictly GTK4/Libadwaita/Gio only — never imports GNOME Shell runtime modules.
 */
export function presentShortcutDialog({
    parentWindow,
    settings,
    key = 'toggle-shortcut',
    gettext: _,
    onClosed = null,
}) {
    const currentShortcuts = settings.get_strv(key);
    let pendingAccelerator = null;

    const dialog = new Adw.Dialog({
        title: _('Set Shortcut'),
        content_width: 380,
        follows_content_size: true,
        can_close: true,
    });

    const toolbarView = new Adw.ToolbarView();
    const headerBar = new Adw.HeaderBar({
        show_start_title_buttons: false,
        show_end_title_buttons: false,
    });

    const cancelButton = new Gtk.Button({
        label: _('Cancel'),
    });

    const setButton = new Gtk.Button({
        label: _('Set'),
        sensitive: false,
        css_classes: ['suggested-action'],
    });

    headerBar.pack_start(cancelButton);
    headerBar.pack_end(setButton);
    toolbarView.add_top_bar(headerBar);

    const contentBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 16,
        margin_top: 24,
        margin_bottom: 24,
        margin_start: 24,
        margin_end: 24,
    });

    const instructionLabel = new Gtk.Label({
        label: _('Press a key combination to open Lumon.'),
        wrap: true,
        justify: Gtk.Justification.CENTER,
    });

    const previewLabel = createShortcutLabel(
        currentShortcuts[0] ?? '',
        _('Disabled'),
    );

    const feedbackLabel = new Gtk.Label({
        label: currentShortcuts.length > 1
            ? _('Saving will replace multiple configured shortcuts.')
            : _('Press Escape to cancel.'),
        wrap: true,
        justify: Gtk.Justification.CENTER,
        css_classes: ['dim-label'],
    });

    contentBox.append(instructionLabel);
    contentBox.append(previewLabel);
    contentBox.append(feedbackLabel);
    toolbarView.set_content(contentBox);
    dialog.set_child(toolbarView);

    const setFeedback = (message, isError = false) => {
        feedbackLabel.set_label(message);
        if (isError) {
            feedbackLabel.remove_css_class('dim-label');
            feedbackLabel.add_css_class('error');
        } else {
            feedbackLabel.remove_css_class('error');
            feedbackLabel.add_css_class('dim-label');
        }
    };

    const keyController = new Gtk.EventControllerKey({
        propagation_phase: Gtk.PropagationPhase.CAPTURE,
    });

    const keyPressedId = keyController.connect(
        'key-pressed',
        (_controller, keyval, _keycode, state) => {
            const mods = state & Gtk.accelerator_get_default_mod_mask();
            const accelerator = Gtk.accelerator_name(keyval, mods);
            const isValidAccel = Gtk.accelerator_valid(keyval, mods);

            const result = validateShortcutInput({
                keyval,
                modifiers: mods,
                accelerator,
                isValidAccel,
            });

            if (result.action === 'cancel') {
                dialog.close();
                return true;
            }

            if (!result.valid) {
                pendingAccelerator = null;
                setButton.set_sensitive(false);

                if (result.reason === 'modifier-only')
                    setFeedback(_('Include a non-modifier key.'), false);
                else if (result.reason === 'needs-modifier')
                    setFeedback(_('Use a modifier key (Super, Ctrl, or Alt) or a function key.'), true);
                else
                    setFeedback(_('That shortcut cannot be used. Try another combination.'), true);

                return true;
            }

            const conflict = findShortcutConflict(result.accelerator);
            if (conflict) {
                pendingAccelerator = null;
                setButton.set_sensitive(false);
                previewLabel.set_accelerator(result.accelerator);
                setFeedback(
                    _('Conflicts with “%s”.').replace('%s', conflict.label),
                    true,
                );
                return true;
            }

            pendingAccelerator = result.accelerator;
            previewLabel.set_accelerator(pendingAccelerator);
            setButton.set_sensitive(true);
            setFeedback(
                currentShortcuts.length > 1
                    ? _('Saving will replace multiple configured shortcuts.')
                    : _('Press Set to save this shortcut.'),
                false,
            );
            return true;
        },
    );
    dialog.add_controller(keyController);

    const cancelClickedId = cancelButton.connect('clicked', () => {
        dialog.close();
    });

    const setClickedId = setButton.connect('clicked', () => {
        if (!pendingAccelerator)
            return;

        settings.set_strv(key, [pendingAccelerator]);
        dialog.close();
    });

    const closedId = dialog.connect('closed', () => {
        keyController.disconnect(keyPressedId);
        cancelButton.disconnect(cancelClickedId);
        setButton.disconnect(setClickedId);
        dialog.disconnect(closedId);
        dialog.remove_controller(keyController);
        onClosed?.();
    });

    dialog.present(parentWindow);
    return dialog;
}
