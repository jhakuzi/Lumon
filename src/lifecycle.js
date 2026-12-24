/**
 * GI-free extension lifecycle coordinator enforcing exception-safe enable()
 * rollback, isolated idempotent disable() teardown, and optional D-Bus preview
 * degradation.
 */
export class ExtensionLifecycle {
    constructor({
        createSettings,
        createProviderRegistry,
        createSearchController,
        createPositioner,
        createOverlay,
        createKeybindings,
        createDbusPreview = null,
        getActionMode = () => null,
        normalActionMode = null,
        onWarn = message => console.warn(message),
    }) {
        this._createSettings = createSettings;
        this._createProviderRegistry = createProviderRegistry;
        this._createSearchController = createSearchController;
        this._createPositioner = createPositioner;
        this._createOverlay = createOverlay;
        this._createKeybindings = createKeybindings;
        this._createDbusPreview = createDbusPreview;
        this._getActionMode = getActionMode;
        this._normalActionMode = normalActionMode;
        this._onWarn = onWarn;

        this._settings = null;
        this._providerRegistry = null;
        this._searchController = null;
        this._prefixesChangedId = 0;
        this._positioner = null;
        this._overlay = null;
        this._keybindings = null;
        this._dbusPreview = null;
    }

    _safeCleanup(label, fn) {
        try {
            fn();
        } catch (e) {
            this._onWarn?.(`[Lumon] Cleanup failed for ${label}: ${e}`);
        }
    }

    enable() {
        try {
            this._settings = this._createSettings();

            this._providerRegistry = this._createProviderRegistry({
                settings: this._settings,
                onProvidersChanged: (providers, meta = {}) => {
                    this._searchController?.setProviders(providers, meta);
                    this._overlay?.onProvidersChanged(providers, meta);
                },
            });

            this._searchController = this._createSearchController({
                providers: this._providerRegistry.getProviders(),
                callbacks: {
                    onResults: payload => this._overlay?.setSearchResults(payload),
                    onCleared: () => this._overlay?.clearSearchResults(),
                },
                options: {
                    enableSearchPrefixes: this._settings.get_boolean('enable-search-prefixes'),
                    localCapabilities: this._providerRegistry.getLocalCapabilities(),
                },
            });

            this._prefixesChangedId = this._settings.connect(
                'changed::enable-search-prefixes',
                () => {
                    this._searchController?.setEnableSearchPrefixes(
                        this._settings.get_boolean('enable-search-prefixes'),
                    );
                },
            );

            this._positioner = this._createPositioner({
                settings: this._settings,
                onLayoutChanged: () => this._overlay?.reposition(),
            });

            this._overlay = this._createOverlay({
                settings: this._settings,
                positioner: this._positioner,
                searchController: this._searchController,
            });

            this._keybindings = this._createKeybindings({
                settings: this._settings,
                onActivate: () => this.handleToggleRequested(),
            });
            this._keybindings.enable();

            if (typeof this._createDbusPreview === 'function') {
                try {
                    const preview = this._createDbusPreview({
                        onPreviewRequested: () => this.handlePreviewRequested(),
                    });
                    if (preview) {
                        this._dbusPreview = preview;
                        preview.export();
                    }
                } catch (e) {
                    this._onWarn?.(`[Lumon] Failed to export preview D-Bus interface: ${e}`);
                    this._dbusPreview = null;
                }
            }
        } catch (e) {
            this.disable();
            throw e;
        }
    }

    handlePreviewRequested() {
        if (!this._overlay || this._overlay.isOpen)
            return false;

        if (this._getActionMode() !== this._normalActionMode)
            return false;

        return Boolean(this._overlay.open());
    }

    handleToggleRequested() {
        if (!this._overlay)
            return;

        if (this._overlay.isOpen) {
            this._overlay.close();
            return;
        }

        // Never activate over the lock screen, Overview, system modals, or other popups.
        if (this._getActionMode() !== this._normalActionMode)
            return;

        this._overlay.open();
    }

    disable() {
        const dbusPreview = this._dbusPreview;
        this._dbusPreview = null;
        if (dbusPreview)
            this._safeCleanup('preview D-Bus interface', () => dbusPreview.unexport());

        const keybindings = this._keybindings;
        this._keybindings = null;
        if (keybindings)
            this._safeCleanup('keybindings', () => keybindings.disable());

        const overlay = this._overlay;
        this._overlay = null;
        if (overlay)
            this._safeCleanup('overlay', () => overlay.destroy());

        const prefixesChangedId = this._prefixesChangedId;
        this._prefixesChangedId = 0;
        const settings = this._settings;
        if (prefixesChangedId && settings)
            this._safeCleanup('prefixes setting signal', () => settings.disconnect(prefixesChangedId));

        const searchController = this._searchController;
        this._searchController = null;
        if (searchController)
            this._safeCleanup('search controller', () => searchController.destroy());

        const providerRegistry = this._providerRegistry;
        this._providerRegistry = null;
        if (providerRegistry)
            this._safeCleanup('provider registry', () => providerRegistry.destroy());

        const positioner = this._positioner;
        this._positioner = null;
        if (positioner)
            this._safeCleanup('positioner', () => positioner.destroy());

        this._settings = null;
    }
}
