import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    MAX_RESULTS_PER_PROVIDER,
    MIN_RESULTS_PER_PROVIDER,
    reorderProviderList,
    toggleDisabledProvider,
} from '../search/providerConfig.js';
import {PREFIX_LIST} from '../search/queryParser.js';
import {discoverRemoteProviders, watchProviderSources} from './providerDiscovery.js';
import {createProviderRow} from './providerRow.js';

function bindIntSpinRow(settings, key, row, signalCleanups) {
    const syncFromSettings = () => {
        const value = settings.get_int(key);
        if (Math.round(row.get_value()) !== value)
            row.set_value(value);
    };

    const rowChangedId = row.connect('notify::value', () => {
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

function openGnomeSearchSettings() {
    const binary = GLib.find_program_in_path('gnome-control-center');
    if (!binary)
        return false;

    try {
        Gio.Subprocess.new([binary, 'search'], Gio.SubprocessFlags.NONE);
        return true;
    } catch (e) {
        console.warn(`[Lumon] Failed to open GNOME Search Settings: ${e}`);
        return false;
    }
}

/**
 * Builds Lumon's native Libadwaita Search preferences page.
 *
 * Strictly GTK4/GDK4/Libadwaita/Gio only — never imports GNOME Shell runtime modules.
 */
export function createSearchPage({settings, window, gettext: _}) {
    const signalCleanups = [];
    let providerRows = [];
    let providerCleanups = [];
    let currentPlan = {all: [], activeIds: []};

    const page = new Adw.PreferencesPage({
        title: _('Search'),
        icon_name: 'system-search-symbolic',
    });

    // 1. Search Providers group
    const providersGroup = new Adw.PreferencesGroup({
        title: _('Search Providers'),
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
    providersGroup.add(followRow);

    const hasControlCenter = Boolean(GLib.find_program_in_path('gnome-control-center'));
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
            if (!openGnomeSearchSettings() && typeof window?.add_toast === 'function') {
                window.add_toast(new Adw.Toast({
                    title: _('Could not open GNOME Settings'),
                    timeout: 2,
                }));
            }
        });
        signalCleanups.push(() => openGnomeRow.disconnect(openId));
    }
    providersGroup.add(openGnomeRow);

    // Local provider switches (shown only when custom provider configuration is active)
    const appsRow = new Adw.SwitchRow({
        title: _('Applications'),
        subtitle: _('Search installed applications'),
    });
    settings.bind(
        'search-applications',
        appsRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    providersGroup.add(appsRow);

    const systemActionsRow = new Adw.SwitchRow({
        title: _('System Actions'),
        subtitle: _('Search for actions such as locking or powering off'),
    });
    settings.bind(
        'search-system-actions',
        systemActionsRow,
        'active',
        Gio.SettingsBindFlags.DEFAULT,
    );
    providersGroup.add(systemActionsRow);

    page.add(providersGroup);

    const clearDynamicRows = () => {
        for (const fn of providerCleanups)
            fn();
        providerCleanups = [];

        for (const row of providerRows)
            providersGroup.remove(row);
        providerRows = [];
    };

    const rebuildProviders = () => {
        clearDynamicRows();

        const followGnome = settings.get_boolean('follow-gnome-search-settings');
        appsRow.set_visible(!followGnome);
        systemActionsRow.set_visible(!followGnome);

        if (followGnome)
            return;

        currentPlan = discoverRemoteProviders(settings);
        const list = currentPlan.all;

        if (list.length === 0) {
            const emptyRow = new Adw.ActionRow({
                title: _('No external search providers found'),
                sensitive: false,
            });
            providersGroup.add(emptyRow);
            providerRows.push(emptyRow);
            return;
        }

        const visibleIds = list.map(p => p.id);

        const handleToggle = (providerId, shouldEnable) => {
            const next = toggleDisabledProvider(
                settings.get_strv('disabled-providers'),
                providerId,
                shouldEnable,
            );
            settings.set_strv('disabled-providers', next);
        };

        const handleMove = (fromIndex, toIndex) => {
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
            handleMove(fromIndex, toIndex);
        };

        for (let i = 0; i < list.length; i++) {
            const {row, cleanup} = createProviderRow({
                provider: list[i],
                index: i,
                count: list.length,
                interactive: true,
                onToggle: handleToggle,
                onMove: handleMove,
                onDropReorder: handleDropReorder,
                gettext: _,
            });
            providersGroup.add(row);
            providerRows.push(row);
            providerCleanups.push(cleanup);
        }
    };

    for (const key of ['follow-gnome-search-settings', 'disabled-providers', 'provider-order']) {
        const id = settings.connect(`changed::${key}`, rebuildProviders);
        signalCleanups.push(() => settings.disconnect(id));
    }

    const stopWatching = watchProviderSources(rebuildProviders);
    signalCleanups.push(stopWatching);
    rebuildProviders();

    // 2. Results group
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

    // 3. Search Prefixes group
    const prefixesGroup = new Adw.PreferencesGroup({
        title: _('Search Prefixes'),
    });

    const prefixesSwitchRow = new Adw.SwitchRow({
        title: _('Search Prefixes'),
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

    for (const item of PREFIX_LIST) {
        const row = new Adw.ActionRow({
            title: `${item.prefix}  ${_(item.label)}`,
            subtitle: item.example,
            activatable: false,
        });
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
