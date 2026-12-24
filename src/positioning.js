import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BASE_MARGIN_PX = 16;

const LAYOUT_SETTING_KEYS = [
    'width',
    'monitor-mode',
    'monitor-index',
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
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._settingSignalIds = [];

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            () => this._notifyLayoutChanged(),
        );

        this._scaleFactorChangedId = this._themeContext.connect(
            'notify::scale-factor',
            () => this._notifyLayoutChanged(),
        );

        for (const key of LAYOUT_SETTING_KEYS) {
            const id = this._settings.connect(
                `changed::${key}`,
                () => this._notifyLayoutChanged(),
            );
            this._settingSignalIds.push(id);
        }
    }

    _notifyLayoutChanged() {
        if (this._onLayoutChanged)
            this._onLayoutChanged();
    }

    /**
     * Resolves the monitor where Lumon should be displayed.
     *
     * @returns {object|null} Monitor descriptor from Main.layoutManager, or null.
     */
    getTargetMonitor() {
        const mode = this._settings.get_string('monitor-mode');
        const monitors = Main.layoutManager.monitors;

        if (mode === 'primary')
            return Main.layoutManager.primaryMonitor ?? null;

        if (mode === 'index') {
            const index = this._settings.get_int('monitor-index');
            if (index >= 0 && index < monitors.length && monitors[index])
                return monitors[index];
        }

        return Main.layoutManager.currentMonitor
            ?? Main.layoutManager.primaryMonitor
            ?? null;
    }

    /**
     * Computes scaled and clamped stage coordinates and width for the overlay.
     *
     * @param {number} [preferredHeight=0] Expected overlay height in stage pixels.
     * @returns {object|null} Computed geometry or null if no monitor is available.
     */
    computeGeometry(preferredHeight = 0) {
        const monitor = this.getTargetMonitor();
        if (!monitor)
            return null;

        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        if (!workArea)
            return null;

        const scaleFactor = this._themeContext.scale_factor || 1;
        const margin = Math.round(BASE_MARGIN_PX * scaleFactor);
        const desiredWidth = Math.round(this._settings.get_int('width') * scaleFactor);

        const width = workArea.width <= margin * 2
            ? Math.max(1, workArea.width)
            : Math.min(desiredWidth, Math.max(1, workArea.width - margin * 2));

        const offsetX = Math.round(this._settings.get_int('offset-x') * scaleFactor);
        const offsetY = Math.round(this._settings.get_int('offset-y') * scaleFactor);

        const horizMargin = Math.min(
            margin,
            Math.max(0, Math.floor((workArea.width - width) / 2)),
        );
        const rawX = workArea.x + Math.round((workArea.width - width) / 2) + offsetX;
        const minX = workArea.x + horizMargin;
        const maxX = Math.max(minX, workArea.x + workArea.width - width - horizMargin);
        const x = Math.max(minX, Math.min(rawX, maxX));

        const preset = this._settings.get_string('position-preset');
        let baseY;
        if (preset === 'center') {
            baseY = workArea.y + Math.round((workArea.height - preferredHeight) / 2);
        } else if (preset === 'custom') {
            baseY = workArea.y;
        } else {
            const topMarginPercent = this._settings.get_int('top-margin-percent');
            baseY = workArea.y + Math.round(workArea.height * (topMarginPercent / 100));
        }

        const vertMargin = workArea.height > preferredHeight + margin * 2 ? margin : 0;
        const rawY = baseY + offsetY;
        const minY = workArea.y + vertMargin;
        const maxY = Math.max(minY, workArea.y + workArea.height - preferredHeight - vertMargin);
        const y = Math.max(minY, Math.min(rawY, maxY));
        const maxHeight = Math.max(preferredHeight, (workArea.y + workArea.height - vertMargin) - y);

        return {
            x,
            y,
            width,
            maxHeight,
            scaleFactor,
            workArea,
            monitor,
        };
    }

    destroy() {
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        if (this._scaleFactorChangedId && this._themeContext) {
            this._themeContext.disconnect(this._scaleFactorChangedId);
            this._scaleFactorChangedId = 0;
        }

        if (this._settings) {
            for (const id of this._settingSignalIds)
                this._settings.disconnect(id);
        }
        this._settingSignalIds = [];

        this._themeContext = null;
        this._settings = null;
        this._onLayoutChanged = null;
    }
}
