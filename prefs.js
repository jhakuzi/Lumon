import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {createGeneralPage} from './src/preferences/generalPage.js';
import {createPositionPage} from './src/preferences/positionPage.js';

export default class LumonPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(580, 620);

        const general = createGeneralPage({
            settings,
            window,
            gettext: _,
        });
        const position = createPositionPage({
            settings,
            window,
            gettext: _,
            allowLivePreview: true,
        });

        window.add(general.page);
        window.add(position.page);

        let cleanedUp = false;
        const runCleanup = () => {
            if (cleanedUp)
                return;
            cleanedUp = true;
            general.cleanup();
            position.cleanup();
        };

        window.connect('close-request', () => {
            runCleanup();
            return false;
        });
    }
}
