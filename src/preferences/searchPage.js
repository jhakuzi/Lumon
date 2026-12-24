import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    MAX_RESULTS_PER_PROVIDER,
    MIN_RESULTS_PER_PROVIDER,
    computeReorderTarget,
    reorderProviderList,
    toggleDisabledProvider,
} from '../search/providerConfig.js';
import {PREFIX_LIST} from '../search/queryParser.js';
import {
    ParentalControlsClient,
    discoverRemoteProviders,
    scanRemoteProviders,
    watchProviderSources,
} from './providerDiscovery.js';
import {createProviderRow} from './providerRow.js';

function bindIntSpinRow(settings, key, row, signalCleanups) {
    let syncing = false;
    const syncFromSettings = () => {
        const value = settings.get_int(key);
        if (Math.round(row.get_value()) !== value) {
            syncing = true;
            try {
                row.set_value(value);
            } finally {
                syncing = false;
            }
        }
    };

    const rowChangedId = row.connect('notify::value', () => {
        if (syncing)
            return;
        const value = Math.round(row.get_value());
        if (settings.get_int(key) !== value)
            settings.set_int(key, value);
    });

    const settingsChangedId = settings.connect(`changed::${key}`, syncFromSettings);
    syncFromSettings();

    signalCleanups.push(() => {
        row.disconnect(rowChangedId);
        settings.disconnect(settingsChangedId);
    });
}

export function buildLaunchPanelParams(panelId = 'search', platformData = {}) {
    return new GLib.Variant('(sava{sv})', [
        'launch-panel',
        [new GLib.Variant('(sav)', [panelId, []])],
        platformData,
    ]);
}

function openGnomeSearchSettings(window, onFailure) {
    const launchSubprocessFallback = () => {
        const binary = GLib.find_program_in_path('gnome-control-center');
        if (!binary) {
            onFailure();
            return;
        }

        let proc;
        try {
            proc = Gio.Subprocess.new([binary, 'search'], Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.warn(`[Lumon] Failed to open GNOME Search Settings: ${e}`);
            onFailure();
            return;
        }

        proc.wait_check_async(null, (source, res) => {
            try {
                source.wait_check_finish(res);
            } catch (e) {
                console.warn(`[Lumon] GNOME Search Settings exited with an error: ${e}`);
                onFailure();
            }
        });
    };

    const platformData = {};
    try {
        const appInfo = GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop');
        const context = window?.get_display?.()?.get_app_launch_context?.();
        const token = appInfo && context ? context.get_startup_notify_id(appInfo, []) : null;
        if (token)
            platformData['activation-token'] = new GLib.Variant('s', token);
    } catch {
        // Proceed without activation token if unavailable.
    }

    const params = buildLaunchPanelParams('search', platformData);

    Gio.DBus.session.call(
        'org.gnome.Settings',
        '/org/gnome/Settings',
        'org.freedesktop.Application',
        'ActivateAction',
        params,
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        null,
        (conn, res) => {
            try {
                conn.call_finish(res);
            } catch (e) {
                console.warn(`[Lumon] D-Bus launch of GNOME Search Settings failed: ${e}`);
                launchSubprocessFallback();
            }
        },
    );
}

/**
 * Builds Lumon's native Libadwaita Search preferences page across five clear groups:
 *   1. Search Settings
 *   2. Built-in Providers (hidden when following GNOME settings)
 *   3. External Providers (hidden when following GNOME settings)
 *   4. Results
 *   5. Search Prefixes
 *
 * Strictly GTK4/GDK4/Libadwaita/Gio only — never imports GNOME Shell runtime modules.
 */
export function createSearchPage({settings, window, gettext: _}) {
    const signalCleanups = [];
    let providerRows = [];
    let providerCleanups = [];
    let currentPlan = {all: [], activeIds: [], status: 'pending'};
    let cachedScan = null;
    let pendingFocusTarget = null;
    let destroyed = false;

    const parentalControls = new ParentalControlsClient({
        onChanged: () => {
            cachedScan = null;
            if (!destroyed)
                rebuildProviders();
        },
    });

    const page = new Adw.PreferencesPage({
        title: _('Search'),
        icon_name: 'system-search-symbolic',
    });

    // 1. Search Settings group
    const searchSettingsGroup = new Adw.PreferencesGroup({
        title: _('Search Settings'),
    });

    const followRow = new Adw.SwitchRow({
        title: _('Follow GNOME Search Settings'),
        subtitle: _('Use the search providers and order configured in GNOME Settings'),
    });
    settings.bind(
        'follow-gnome-search-settings',
        followRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    searchSettingsGroup.add(followRow);

    const hasControlCenter = Boolean(
        GLib.find_program_in_path('gnome-control-center') ||
        GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop'),
    );
    const openGnomeRow = new Adw.ActionRow({
        title: _('GNOME Search Settings'),
        activatable: hasControlCenter,
        visible: hasControlCenter,
    });
    openGnomeRow.add_suffix(new Gtk.Image({
        icon_name: 'adw-external-link-symbolic',
        valign: Gtk.Align.CENTER,
    }));
    if (hasControlCenter) {
        const openId = openGnomeRow.connect('activated', () => {
            openGnomeSearchSettings(window, () => {
                if (!destroyed && typeof window?.add_toast === 'function') {
                    window.add_toast(new Adw.Toast({
                        title: _('Could not open GNOME Settings'),
                        timeout: 2,
                    }));
                }
            });
        });
        signalCleanups.push(() => openGnomeRow.disconnect(openId));
    }
    searchSettingsGroup.add(openGnomeRow);
    page.add(searchSettingsGroup);

    // 2. Built-in Providers group (hidden when following GNOME settings)
    const builtInGroup = new Adw.PreferencesGroup({
        title: _('Built-in Providers'),
    });

    const appsRow = new Adw.SwitchRow({
        title: _('Applications'),
        subtitle: _('Search installed applications'),
    });
    appsRow.add_prefix(new Gtk.Image({
        icon_name: 'view-app-grid-symbolic',
        pixel_size: 24,
        valign: Gtk.Align.CENTER,
    }));
    settings.bind(
        'search-applications',
        appsRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    builtInGroup.add(appsRow);

    const systemActionsRow = new Adw.SwitchRow({
        title: _('System Actions'),
        subtitle: _('Search for actions such as locking or powering off'),
    });
    systemActionsRow.add_prefix(new Gtk.Image({
        icon_name: 'system-shutdown-symbolic',
        pixel_size: 24,
        valign: Gtk.Align.CENTER,
    }));
    settings.bind(
        'search-system-actions',
        systemActionsRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    builtInGroup.add(systemActionsRow);
    page.add(builtInGroup);

    // 3. External Providers group (hidden when following GNOME settings)
    const externalGroup = new Adw.PreferencesGroup({
        title: _('External Providers'),
        description: _('Drag providers to change their search order.'),
    });
    page.add(externalGroup);

    const clearDynamicRows = () => {
        for (const fn of providerCleanups)
            fn();
        providerCleanups = [];

        for (const row of providerRows)
            externalGroup.remove(row);
        providerRows = [];
    };

    const rebuildProviders = () => {
        clearDynamicRows();

        const followGnome = settings.get_boolean('follow-gnome-search-settings');
        builtInGroup.set_visible(!followGnome);
        externalGroup.set_visible(!followGnome);

        if (followGnome) {
            pendingFocusTarget = null;
            return;
        }

        if (parentalControls.status !== 'pending' &&
            parentalControls.status !== 'error' &&
            cachedScan === null) {
            cachedScan = scanRemoteProviders({parentalControls});
        }

        currentPlan = discoverRemoteProviders(settings, {
            parentalControls,
            scannedProviders: cachedScan,
        });
        const list = currentPlan.all;

        if (currentPlan.status === 'pending') {
            const loadingRow = new Adw.ActionRow({
                title: _('Loading search providers…'),
                sensitive: false,
            });
            externalGroup.add(loadingRow);
            providerRows.push(loadingRow);
            pendingFocusTarget = null;
            return;
        }

        if (currentPlan.status === 'error') {
            const unavailableRow = new Adw.ActionRow({
                title: _('External search providers unavailable'),
                subtitle: _('Could not verify parental control restrictions'),
                sensitive: false,
            });
            externalGroup.add(unavailableRow);
            providerRows.push(unavailableRow);
            pendingFocusTarget = null;
            return;
        }

        if (list.length === 0) {
            const emptyRow = new Adw.ActionRow({
                title: _('No external search providers found'),
                sensitive: false,
            });
            externalGroup.add(emptyRow);
            providerRows.push(emptyRow);
            pendingFocusTarget = null;
            return;
        }

        const visibleIds = list.map(p => p.id);

        const handleToggle = (providerId, shouldEnable) => {
            pendingFocusTarget = {id: providerId, widget: 'toggle'};
            const next = toggleDisabledProvider(
                settings.get_strv('disabled-providers'),
                providerId,
                shouldEnable,
            );
            settings.set_strv('disabled-providers', next);
        };

        const handleMove = (fromIndex, toIndex, {preserveFocus = false} = {}) => {
            if (fromIndex < 0 || fromIndex >= list.length ||
                toIndex < 0 || toIndex >= list.length ||
                fromIndex === toIndex) {
                return;
            }
            if (list[fromIndex]?.gnomeAllowed === false ||
                list[toIndex]?.gnomeAllowed === false) {
                return;
            }

            const movedProvider = list[fromIndex];
            if (preserveFocus) {
                pendingFocusTarget = {id: movedProvider.id, widget: 'row'};
                if (typeof window?.announce === 'function') {
                    window.announce(
                        _('Moved %s to position %d of %d')
                            .replace('%s', movedProvider.name)
                            .replace('%d', String(toIndex + 1))
                            .replace('%d', String(list.length)),
                        Gtk.AccessibleAnnouncementPriority.MEDIUM,
                    );
                }
            }

            const nextOrder = reorderProviderList(
                visibleIds,
                settings.get_strv('provider-order'),
                fromIndex,
                toIndex,
            );
            settings.set_strv('provider-order', nextOrder);
        };

        const handleDropReorder = (sourceId, targetId) => {
            const fromIndex = visibleIds.indexOf(sourceId);
            const toIndex = visibleIds.indexOf(targetId);
            if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex)
                return;
            handleMove(fromIndex, toIndex, {preserveFocus: false});
        };

        let widgetToFocus = null;
        for (let i = 0; i < list.length; i++) {
            const provider = list[i];
            const upTarget = computeReorderTarget(list, i, -1);
            const downTarget = computeReorderTarget(list, i, 1);

            const {row, toggle, cleanup} = createProviderRow({
                provider,
                index: i,
                upTarget,
                downTarget,
                interactive: true,
                onToggle: handleToggle,
                onMove: handleMove,
                onDropReorder: handleDropReorder,
                gettext: _,
            });
            externalGroup.add(row);
            providerRows.push(row);
            providerCleanups.push(cleanup);

            if (pendingFocusTarget && provider.id === pendingFocusTarget.id)
                widgetToFocus = pendingFocusTarget.widget === 'toggle' ? toggle : row;
        }

        if (widgetToFocus) {
            pendingFocusTarget = null;
            widgetToFocus.grab_focus();
        }
    };

    for (const key of ['follow-gnome-search-settings', 'disabled-providers', 'provider-order']) {
        const id = settings.connect(`changed::${key}`, rebuildProviders);
        signalCleanups.push(() => settings.disconnect(id));
    }

    const stopWatching = watchProviderSources(() => {
        cachedScan = null;
        rebuildProviders();
    });
    signalCleanups.push(() => {
        destroyed = true;
        parentalControls.destroy();
    });
    signalCleanups.push(stopWatching);
    rebuildProviders();
    parentalControls.start();

    // 4. Results group
    const resultsGroup = new Adw.PreferencesGroup({
        title: _('Results'),
    });

    const maxPerProviderAdj = new Gtk.Adjustment({
        lower: MIN_RESULTS_PER_PROVIDER,
        upper: MAX_RESULTS_PER_PROVIDER,
        step_increment: 1,
        page_increment: 2,
        value: settings.get_int('max-results-per-provider'),
    });
    const maxPerProviderRow = new Adw.SpinRow({
        title: _('Maximum Results per Provider'),
        subtitle: _('Limit the number of results shown from each external provider'),
        adjustment: maxPerProviderAdj,
        digits: 0,
        numeric: true,
    });
    bindIntSpinRow(settings, 'max-results-per-provider', maxPerProviderRow, signalCleanups);
    resultsGroup.add(maxPerProviderRow);
    page.add(resultsGroup);

    // 5. Search Prefixes group
    const prefixesGroup = new Adw.PreferencesGroup({
        title: _('Search Prefixes'),
    });

    const prefixesSwitchRow = new Adw.SwitchRow({
        title: _('Enable Search Prefixes'),
        subtitle: _('Use special characters to search specific categories'),
    });
    settings.bind(
        'enable-search-prefixes',
        prefixesSwitchRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    prefixesGroup.add(prefixesSwitchRow);

    const prefixesExpander = new Adw.ExpanderRow({
        title: _('Available Prefixes'),
        subtitle: _('Type a prefix at the start of your search'),
        expanded: false,
    });

    const badgeSizeGroup = new Gtk.SizeGroup({
        mode: Gtk.SizeGroupMode.BOTH,
    });

    for (const item of PREFIX_LIST) {
        const row = new Adw.ActionRow({
            title: _(item.label),
            subtitle: item.example,
            activatable: false,
        });
        row.update_property(
            [Gtk.AccessibleProperty.DESCRIPTION],
            [`${_('Prefix')} ${item.prefix}: ${_(item.label)}, ${item.example}`],
        );

        const badge = new Gtk.Box({
            css_classes: ['card'],
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
        });
        badge.append(new Gtk.Label({
            label: item.prefix,
            css_classes: ['monospace', 'heading'],
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.CENTER,
            margin_top: 4,
            margin_bottom: 4,
            margin_start: 8,
            margin_end: 8,
        }));
        badgeSizeGroup.add_widget(badge);
        row.add_prefix(badge);

        prefixesExpander.add_row(row);
    }

    prefixesGroup.add(prefixesExpander);
    page.add(prefixesGroup);

    const cleanup = () => {
        clearDynamicRows();
        for (const fn of signalCleanups)
            fn();
        signalCleanups.length = 0;
    };

    return {page, cleanup};
}
