import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    MIN_USABLE_RESULTS_PX,
    computeAnchorGeometry,
    resolveTargetMonitor,
} from './positionMath.js';

const LAYOUT_SETTING_KEYS = [
    'width',
    'monitor-mode',
    'monitor-index',
    'monitor-connector',
    'position-preset',
    'top-margin-percent',
    'offset-x',
    'offset-y',
];

/**
 * Computes monitor-aware, clamped overlay geometry and notifies listeners
 * when monitor layout, scale factor, or positioning settings change.
 */
export class Positioner {
    constructor(settings, onLayoutChanged) {
        this._settings = settings;
        this._onLayoutChanged = onLayoutChanged;
        this._themeContext = null;
        this._settingSignalIds = [];
        this._monitorsChangedId = 0;
        this._scaleFactorChangedId = 0;
        this._lockedMonitor = null;
        this._notifyIdleId = 0;

        try {
            this._themeContext = St.ThemeContext.get_for_stage(global.stage);

            this._monitorsChangedId = Main.layoutManager.connect(
                'monitors-changed',
                () => this._scheduleLayoutChanged(),
            );

            this._scaleFactorChangedId = this._themeContext.connect(
                'notify::scale-factor',
                () => this._scheduleLayoutChanged(),
            );

            for (const key of LAYOUT_SETTING_KEYS) {
                const id = this._settings.connect(
                    `changed::${key}`,
                    () => {
                        if ((key === 'monitor-mode' ||
                            key === 'monitor-connector' ||
                            key === 'monitor-index') &&
                            this._settings.get_string('monitor-mode') !== 'current') {
                            this._lockedMonitor = null;
                        }
                        this._scheduleLayoutChanged();
                    },
                );
                this._settingSignalIds.push(id);
            }
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _scheduleLayoutChanged() {
        if (this._notifyIdleId || !this._onLayoutChanged)
            return;

        this._notifyIdleId = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
            this._notifyIdleId = 0;
            this._onLayoutChanged?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    _getMonitorManager() {
        try {
            return global.backend?.get_monitor_manager?.() ?? null;
        } catch {
            return null;
        }
    }

    _buildMonitorDescriptors(savedConnector = '') {
        const shellMonitors = Main.layoutManager.monitors ?? [];
        const monitorManager = this._getMonitorManager();

        let savedConnectorIndex = -1;
        if (savedConnector && monitorManager &&
            typeof monitorManager.get_monitor_for_connector === 'function') {
            try {
                savedConnectorIndex = monitorManager.get_monitor_for_connector(savedConnector);
            } catch {
                savedConnectorIndex = -1;
            }
        }

        const descriptors = [];
        for (const mon of shellMonitors) {
            if (!mon)
                continue;
            descriptors.push({
                index: mon.index,
                connector: mon.index === savedConnectorIndex ? savedConnector : '',
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                shellMonitor: mon,
            });
        }

        return descriptors;
    }

    _resolveMonitor() {
        const mode = this._settings.get_string('monitor-mode');
        const monitorConnector = this._settings.get_string('monitor-connector');
        const monitorIndex = this._settings.get_int('monitor-index');
        const descriptors = this._buildMonitorDescriptors(monitorConnector);
        const currentMonitor = Main.layoutManager.currentMonitor;
        const primaryMonitor = Main.layoutManager.primaryMonitor;

        const resolved = resolveTargetMonitor({
            mode,
            monitorConnector,
            monitorIndex,
            monitors: descriptors,
            currentMonitorIndex: currentMonitor ? currentMonitor.index : -1,
            primaryMonitorIndex: primaryMonitor ? primaryMonitor.index : -1,
            lockedMonitor: mode === 'current' ? this._lockedMonitor : null,
        });

        if (!resolved || !resolved.monitor)
            return null;

        return {
            monitor: resolved.monitor.shellMonitor ?? resolved.monitor,
            connector: resolved.monitor.connector || null,
            usedFallback: resolved.usedFallback,
        };
    }

    /**
     * Locks the currently resolved monitor while Lumon is open in 'current'
     * mode so pointer movement does not shift the overlay across monitors.
     */
    lockCurrentMonitor() {
        if (this._settings?.get_string('monitor-mode') !== 'current') {
            this._lockedMonitor = null;
            return;
        }

        const resolved = this._resolveMonitor();
        if (!resolved || !resolved.monitor) {
            this._lockedMonitor = null;
            return;
        }

        this._lockedMonitor = {
            index: resolved.monitor.index,
            connector: resolved.connector,
        };
    }

    /**
     * Releases any monitor lock acquired on overlay open.
     */
    clearMonitorLock() {
        this._lockedMonitor = null;
    }

    /**
     * Resolves the monitor where Lumon should be displayed.
     *
     * @returns {object|null} Monitor descriptor from Main.layoutManager, or null.
     */
    getTargetMonitor() {
        return this._resolveMonitor()?.monitor ?? null;
    }

    /**
     * Computes scaled and clamped stage coordinates, expansion direction,
     * anchor-box geometry, and width for the overlay.
     *
     * @param {number} [preferredHeight=0] Collapsed entry-only height in stage pixels.
     * @returns {object|null} Computed geometry or null if no monitor is available.
     */
    computeGeometry(preferredHeight = 0) {
        const resolved = this._resolveMonitor();
        if (!resolved || !resolved.monitor)
            return null;

        const {monitor, usedFallback} = resolved;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        if (!workArea)
            return null;

        // Under Wayland logical monitor scaling, work-area coordinates are already
        // in stage pixels; scale only logical pixel settings by St's scale_factor
        // (never multiply by monitor.geometry_scale to avoid double scaling).
        const scaleFactor = this._themeContext.scale_factor || 1;
        const geom = computeAnchorGeometry({
            workArea,
            scaleFactor,
            desiredWidth: this._settings.get_int('width'),
            collapsedHeight: preferredHeight,
            positionPreset: this._settings.get_string('position-preset'),
            edgeMarginPercent: this._settings.get_int('top-margin-percent'),
            offsetX: this._settings.get_int('offset-x'),
            offsetY: this._settings.get_int('offset-y'),
            minResultsHeight: Math.round(MIN_USABLE_RESULTS_PX * scaleFactor),
        });

        if (!geom)
            return null;

        return {
            ...geom,
            monitor,
            usedFallback,
        };
    }

    destroy() {
        const notifyIdleId = this._notifyIdleId;
        this._notifyIdleId = 0;
        if (notifyIdleId) {
            try {
                GLib.source_remove(notifyIdleId);
            } catch (e) {
                console.warn(`[Lumon] Failed to remove positioner idle source: ${e}`);
            }
        }

        const monitorsChangedId = this._monitorsChangedId;
        this._monitorsChangedId = 0;
        if (monitorsChangedId) {
            try {
                Main.layoutManager.disconnect(monitorsChangedId);
            } catch (e) {
                console.warn(`[Lumon] Failed to disconnect monitors-changed: ${e}`);
            }
        }

        const scaleFactorChangedId = this._scaleFactorChangedId;
        this._scaleFactorChangedId = 0;
        const themeContext = this._themeContext;
        if (scaleFactorChangedId && themeContext) {
            try {
                themeContext.disconnect(scaleFactorChangedId);
            } catch (e) {
                console.warn(`[Lumon] Failed to disconnect scale-factor listener: ${e}`);
            }
        }

        const settingSignalIds = this._settingSignalIds;
        this._settingSignalIds = [];
        const settings = this._settings;
        if (settings) {
            for (const id of settingSignalIds) {
                try {
                    settings.disconnect(id);
                } catch (e) {
                    console.warn(`[Lumon] Failed to disconnect positioner setting signal: ${e}`);
                }
            }
        }

        this._lockedMonitor = null;
        this._themeContext = null;
        this._settings = null;
        this._onLayoutChanged = null;
    }
}
