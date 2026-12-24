import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {
    POSITION_SETTING_KEYS,
    computeAnchorGeometry,
    getAnchorAxes,
} from '../positionMath.js';

const PREVIEW_WATCH_KEYS = [...POSITION_SETTING_KEYS, 'width'];
const DEFAULT_MONITOR_WIDTH = 1920;
const DEFAULT_MONITOR_HEIGHT = 1080;
const TOP_BAR_FRACTION = 0.035;
const PREVIEW_ENTRY_HEIGHT = 48;
const PREVIEW_RESULTS_HEIGHT = 180;

const ANCHOR_LABELS = {
    'top-left': 'Top Left',
    'top-center': 'Top Center',
    'top-right': 'Top Right',
    'center-left': 'Center Left',
    'center': 'Center',
    'center-right': 'Center Right',
    'bottom-left': 'Bottom Left',
    'bottom-center': 'Bottom Center',
    'bottom-right': 'Bottom Right',
};

function drawRoundedRect(cr, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    cr.newSubPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * Presents a native in-window schematic preview of Lumon's position using
 * the shared pure anchor geometry model and active system colors.
 *
 * Strictly GTK4/Libadwaita — never imports GNOME Shell runtime modules.
 */
export function presentPositionPreviewDialog({
    parentWindow,
    settings,
    getSelectedMonitorInfo,
    gettext: _,
}) {
    const dialog = new Adw.Dialog({
        title: _('Position Preview'),
        content_width: 460,
        content_height: 360,
    });

    const toolbarView = new Adw.ToolbarView();
    toolbarView.add_top_bar(new Adw.HeaderBar());

    const content = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 16,
        margin_top: 16,
        margin_bottom: 20,
        margin_start: 20,
        margin_end: 20,
        valign: Gtk.Align.CENTER,
    });

    const canvasCard = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        css_classes: ['card'],
        halign: Gtk.Align.CENTER,
        overflow: Gtk.Overflow.HIDDEN,
    });

    const drawingArea = new Gtk.DrawingArea({
        content_width: 396,
        content_height: 224,
        hexpand: true,
        vexpand: true,
        accessible_role: Gtk.AccessibleRole.IMG,
    });
    drawingArea.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Monitor position preview')],
    );
    canvasCard.append(drawingArea);

    const summaryLabel = new Gtk.Label({
        wrap: true,
        justify: Gtk.Justification.CENTER,
        css_classes: ['dim-label', 'caption'],
    });
    drawingArea.update_relation(
        [Gtk.AccessibleRelation.DESCRIBED_BY],
        [Gtk.AccessibleList.new_from_list([summaryLabel])],
    );

    content.append(canvasCard);
    content.append(summaryLabel);
    toolbarView.set_content(content);
    dialog.set_child(toolbarView);

    const styleManager = Adw.StyleManager.get_default();

    const getEffectiveMonitor = () => {
        const info = getSelectedMonitorInfo?.();
        const width = info?.width > 0 ? info.width : DEFAULT_MONITOR_WIDTH;
        const height = info?.height > 0 ? info.height : DEFAULT_MONITOR_HEIGHT;
        const label = info?.label || _('Primary Monitor');
        return {width, height, label};
    };

    const updateSummary = () => {
        const mon = getEffectiveMonitor();
        const preset = settings.get_string('position-preset');
        const axes = getAnchorAxes(preset);
        const baseAnchorText = _(ANCHOR_LABELS[axes.anchor] ?? 'Top Center');
        const anchorText = axes.isLegacyCustom
            ? `${baseAnchorText} (${_('Custom')})`
            : baseAnchorText;
        const directionText = axes.expandDirection === 'up'
            ? _('Expands upward')
            : _('Expands downward');
        const effectiveMargin = axes.isLegacyCustom
            ? 0
            : settings.get_int('top-margin-percent');
        const edgeText = axes.usesEdgeDistance
            ? `${effectiveMargin}%`
            : _('Centered');
        const widthPx = settings.get_int('width');
        const offsetX = settings.get_int('offset-x');
        const offsetY = settings.get_int('offset-y');

        summaryLabel.set_text(
            `${mon.label} (${mon.width}×${mon.height})\n` +
            `${anchorText} · ${directionText} · ${edgeText} · ${widthPx}px · (${offsetX}, ${offsetY})`,
        );
    };

    drawingArea.set_draw_func((area, cr, areaWidth, areaHeight) => {
        const mon = getEffectiveMonitor();
        const fg = area.get_color();
        const accent = styleManager.get_accent_color_rgba();

        const pad = 16;
        const availW = Math.max(1, areaWidth - pad * 2);
        const availH = Math.max(1, areaHeight - pad * 2);
        const monAspect = mon.width / mon.height;

        let rectW = availW;
        let rectH = rectW / monAspect;
        if (rectH > availH) {
            rectH = availH;
            rectW = rectH * monAspect;
        }
        const rectX = Math.round((areaWidth - rectW) / 2);
        const rectY = Math.round((areaHeight - rectH) / 2);
        const scale = rectW / mon.width;

        // Monitor outline
        drawRoundedRect(cr, rectX, rectY, rectW, rectH, 6);
        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.06);
        cr.fillPreserve();
        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.25);
        cr.setLineWidth(1.5);
        cr.stroke();

        // Top panel strip
        const topBarH = Math.max(6, Math.round(rectH * TOP_BAR_FRACTION));
        cr.rectangle(rectX, rectY, rectW, topBarH);
        cr.setSourceRGBA(fg.red, fg.green, fg.blue, 0.14);
        cr.fill();

        // Compute geometry inside the simulated work area using shared pure math.
        const topBarLogical = Math.round(topBarH / scale);
        const workArea = {
            x: 0,
            y: topBarLogical,
            width: mon.width,
            height: Math.max(1, mon.height - topBarLogical),
        };

        const geom = computeAnchorGeometry({
            workArea,
            scaleFactor: 1,
            desiredWidth: settings.get_int('width'),
            collapsedHeight: PREVIEW_ENTRY_HEIGHT,
            positionPreset: settings.get_string('position-preset'),
            edgeMarginPercent: settings.get_int('top-margin-percent'),
            offsetX: settings.get_int('offset-x'),
            offsetY: settings.get_int('offset-y'),
            minResultsHeight: 56,
        });

        if (!geom)
            return;

        const rx = rectX + geom.x * scale;
        const ry = rectY + geom.entryY * scale;
        const rw = Math.max(18, geom.width * scale);
        const rh = Math.max(8, PREVIEW_ENTRY_HEIGHT * scale);

        // Expansion area preview
        const maxResLogical = Math.min(PREVIEW_RESULTS_HEIGHT, geom.availableResultsHeight);
        const resH = Math.max(0, maxResLogical * scale);
        if (resH >= 4) {
            const expY = geom.expandDirection === 'up'
                ? ry - resH - 2
                : ry + rh + 2;
            drawRoundedRect(cr, rx, expY, rw, resH, 4);
            cr.setSourceRGBA(accent.red, accent.green, accent.blue, 0.18);
            cr.fillPreserve();
            cr.setSourceRGBA(accent.red, accent.green, accent.blue, 0.45);
            cr.setLineWidth(1);
            cr.stroke();
        }

        // Runner search entry representation
        drawRoundedRect(cr, rx, ry, rw, rh, 4);
        cr.setSourceRGBA(accent.red, accent.green, accent.blue, 0.92);
        cr.fill();
    });

    const redraw = () => {
        updateSummary();
        drawingArea.queue_draw();
    };

    const settingIds = PREVIEW_WATCH_KEYS.map(key =>
        settings.connect(`changed::${key}`, redraw),
    );
    const darkId = styleManager.connect('notify::dark', redraw);
    const accentId = styleManager.connect('notify::accent-color', redraw);

    const closedId = dialog.connect('closed', () => {
        for (const id of settingIds)
            settings.disconnect(id);
        styleManager.disconnect(darkId);
        styleManager.disconnect(accentId);
        dialog.disconnect(closedId);
    });

    redraw();
    dialog.present(parentWindow);
    return dialog;
}
