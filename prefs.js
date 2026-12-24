import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {attachPreferencesMenu} from './src/preferences/aboutDialog.js';
import {createGeneralPage} from './src/preferences/generalPage.js';
import {createPositionPage} from './src/preferences/positionPage.js';
import {createSearchPage} from './src/preferences/searchPage.js';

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
        const search = createSearchPage({
            settings,
            window,
            gettext: _,
        });

        window.add(general.page);
        window.add(position.page);
        window.add(search.page);

        const cleanupMenu = attachPreferencesMenu({
            window,
            settings,
            metadata: this.metadata,
            extensionDir: this.path,
            gettext: _,
            fallbackPage: general.page,
        });

        let cleanedUp = false;
        const runCleanup = () => {
            if (cleanedUp)
                return;
            cleanedUp = true;
            cleanupMenu();
            general.cleanup();
            position.cleanup();
            search.cleanup();
        };

        window.connect('close-request', () => {
            runCleanup();
            return false;
        });
    }
}
