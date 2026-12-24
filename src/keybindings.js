import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SHORTCUT_KEY = 'toggle-shortcut';

/**
 * Registers and removes the global Lumon toggle shortcut via GNOME Shell's
 * window manager keybinding API.
 */
export class KeybindingManager {
    constructor(settings, onActivate) {
        this._settings = settings;
        this._onActivate = onActivate;
        this._registered = false;
    }

    enable() {
        if (this._registered)
            return;

        // Allow NORMAL and POPUP so the same shortcut can both open Lumon
        // (verified as NORMAL in extension.js) and close it while Lumon
        // holds a POPUP modal grab. Never activates on lock screen or overview.
        Main.wm.addKeybinding(
            SHORTCUT_KEY,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.POPUP,
            () => {
                if (this._onActivate)
                    this._onActivate();
            },
        );

        this._registered = true;
    }

    disable() {
        if (!this._registered)
            return;

        try {
            Main.wm.removeKeybinding(SHORTCUT_KEY);
        } finally {
            this._registered = false;
        }
    }
}
