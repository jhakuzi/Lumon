import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {KeybindingManager} from './src/keybindings.js';
import {RunnerOverlay} from './src/overlay.js';
import {Positioner} from './src/positioning.js';
import {ProviderRegistry} from './src/search/providerRegistry.js';
import {SearchController} from './src/search/searchController.js';

const PREVIEW_DBUS_PATH = '/org/gnome/Shell/Extensions/Lumon';
const PREVIEW_DBUS_XML = `
<node>
  <interface name="org.gnome.Shell.Extensions.Lumon">
    <method name="PreviewPosition">
      <arg type="b" direction="out" name="shown"/>
    </method>
  </interface>
</node>`;

export default class LumonExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

        this._providerRegistry = new ProviderRegistry({
            settings: this._settings,
            onProvidersChanged: (providers, meta = {}) => {
                this._searchController?.setProviders(providers, meta);
                this._overlay?.onProvidersChanged(providers);
            },
        });

        this._searchController = new SearchController(
            this._providerRegistry.getProviders(),
            {
                onResults: payload => this._overlay?.setSearchResults(payload),
                onCleared: () => this._overlay?.clearSearchResults(),
            },
            {
                enableSearchPrefixes: this._settings.get_boolean('enable-search-prefixes'),
                localCapabilities: this._providerRegistry.getLocalCapabilities(),
            },
        );

        this._prefixesChangedId = this._settings.connect(
            'changed::enable-search-prefixes',
            () => {
                this._searchController?.setEnableSearchPrefixes(
                    this._settings.get_boolean('enable-search-prefixes'),
                );
            },
        );

        this._positioner = new Positioner(
            this._settings,
            () => this._overlay?.reposition(),
        );

        this._overlay = new RunnerOverlay(
            this._settings,
            this._positioner,
            this._searchController,
        );

        this._keybindings = new KeybindingManager(
            this._settings,
            () => this._onToggleRequested(),
        );
        this._keybindings.enable();

        this._dbusPreview = Gio.DBusExportedObject.wrapJSObject(
            PREVIEW_DBUS_XML,
            {
                PreviewPosition: () => this._onPreviewRequested(),
            },
        );
        try {
            this._dbusPreview.export(Gio.DBus.session, PREVIEW_DBUS_PATH);
        } catch (e) {
            console.warn(`[Lumon] Failed to export preview D-Bus interface: ${e}`);
            this._dbusPreview = null;
        }
    }

    _onPreviewRequested() {
        if (!this._overlay || this._overlay.isOpen)
            return false;

        if (Main.actionMode !== Shell.ActionMode.NORMAL)
            return false;

        return Boolean(this._overlay.open());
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
        if (this._dbusPreview) {
            try {
                this._dbusPreview.unexport();
            } catch (e) {
                console.warn(`[Lumon] Failed to unexport preview D-Bus interface: ${e}`);
            }
            this._dbusPreview = null;
        }

        if (this._keybindings) {
            this._keybindings.disable();
            this._keybindings = null;
        }

        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }

        if (this._prefixesChangedId && this._settings) {
            this._settings.disconnect(this._prefixesChangedId);
            this._prefixesChangedId = 0;
        }

        if (this._searchController) {
            this._searchController.destroy();
            this._searchController = null;
        }

        if (this._providerRegistry) {
            this._providerRegistry.destroy();
            this._providerRegistry = null;
        }

        if (this._positioner) {
            this._positioner.destroy();
            this._positioner = null;
        }

        this._settings = null;
    }
}
