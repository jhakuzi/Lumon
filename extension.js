import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {KeybindingManager} from './src/keybindings.js';
import {ExtensionLifecycle} from './src/lifecycle.js';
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
        this._lifecycle = new ExtensionLifecycle({
            createSettings: () => this.getSettings(),
            createProviderRegistry: ({settings, onProvidersChanged}) =>
                new ProviderRegistry({settings, onProvidersChanged}),
            createSearchController: ({providers, callbacks, options}) =>
                new SearchController(providers, callbacks, options),
            createPositioner: ({settings, onLayoutChanged}) =>
                new Positioner(settings, onLayoutChanged),
            createOverlay: ({settings, positioner, searchController}) =>
                new RunnerOverlay(settings, positioner, searchController),
            createKeybindings: ({settings, onActivate}) =>
                new KeybindingManager(settings, onActivate),
            createDbusPreview: ({onPreviewRequested}) => {
                const exported = Gio.DBusExportedObject.wrapJSObject(
                    PREVIEW_DBUS_XML,
                    {PreviewPosition: onPreviewRequested},
                );
                return {
                    export: () => exported.export(Gio.DBus.session, PREVIEW_DBUS_PATH),
                    unexport: () => exported.unexport(),
                };
            },
            getActionMode: () => Main.actionMode,
            normalActionMode: Shell.ActionMode.NORMAL,
            onWarn: message => console.warn(message),
        });

        this._lifecycle.enable();
    }

    disable() {
        const lifecycle = this._lifecycle;
        this._lifecycle = null;
        lifecycle?.disable();
    }
}
