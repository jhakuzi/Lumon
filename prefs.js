import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {createGeneralPage} from './src/preferences/generalPage.js';

export default class LumonPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(580, 560);

        const {page, cleanup} = createGeneralPage({
            settings,
            window,
            gettext: _,
        });

        window.add(page);

        let cleanedUp = false;
        const runCleanup = () => {
            if (cleanedUp)
                return;
            cleanedUp = true;
            cleanup();
        };

        window.connect('close-request', () => {
            runCleanup();
            return false;
        });
    }
}
