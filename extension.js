import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {KeybindingManager} from './src/keybindings.js';
import {RunnerOverlay} from './src/overlay.js';
import {Positioner} from './src/positioning.js';

export default class LumonExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

        this._positioner = new Positioner(
            this._settings,
            () => this._overlay?.reposition(),
        );

        this._overlay = new RunnerOverlay(
            this._settings,
            this._positioner,
        );

        this._keybindings = new KeybindingManager(
            this._settings,
            () => this._onToggleRequested(),
        );
        this._keybindings.enable();
    }

    _onToggleRequested() {
        if (!this._overlay)
            return;

        if (this._overlay.isOpen) {
            this._overlay.close();
            return;
        }

        // Never activate over the lock screen, Overview, system modals, or other popups.
        if (Main.actionMode !== Shell.ActionMode.NORMAL)
            return;

        this._overlay.open();
    }

    disable() {
        if (this._keybindings) {
            this._keybindings.disable();
            this._keybindings = null;
        }

        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }

        if (this._positioner) {
            this._positioner.destroy();
            this._positioner = null;
        }

        this._settings = null;
    }
}
