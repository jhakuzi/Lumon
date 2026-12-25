import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {dedupeItemsByKey, resolveSelection} from './search/reconciler.js';
import {
    SCROLLBAR_FADE_IN_MS,
    SCROLLBAR_FADE_OUT_MS,
    ScrollbarVisibilityController,
} from './search/scrollbarController.js';
import {
    DEFAULT_MAX_VISIBLE_RESULTS,
    checkPointerMoved,
    clampVisibleResults,
    computeDefaultScrollValue,
    computeNextLogicalIndex,
    computeScrollTarget,
    computeViewportHeight,
} from './search/viewportMath.js';

function getResolvedThemeNode(actor) {
    if (!actor)
        return null;
    try {
        return actor.get_stage() ? actor.get_theme_node() : actor.peek_theme_node();
    } catch {
        return actor.peek_theme_node?.() ?? null;
    }
}

const ICON_SIZE = 32;
const POINTER_MOVE_THRESHOLD_PX = 1;
const SCROLLBAR_GUTTER_WIDTH_PX = 14;
const INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const OVERLAY_SCROLLING_KEY = 'overlay-scrolling';
const EXPAND_DURATION_MS = 155;
const CONTRACT_DURATION_MS = 135;
const SCROLL_DURATION_MS = 120;

/**
 * Scrollable, keyboard- and pointer-navigable list of search results rendered
 * inside the Lumon overlay container using keyed incremental reconciliation,
 * native GNOME Shell CSS classes, and coordinated Clutter height/scroll transitions.
 *
 * Strictly separates visual rows (`_records`) from actionable current-query
 * items (`_actionableKeySet` / `_items`) so retained handover/tail rows can
 * never be selected, clicked, or activated via Enter.
 */
export class ResultList {
    constructor({
        onActivate,
        maxVisibleResults = DEFAULT_MAX_VISIBLE_RESULTS,
        showDescriptions = true,
        expandDirection = 'down',
    } = {}) {
        this._onActivate = onActivate ?? null;
        this._maxVisibleResults = clampVisibleResults(maxVisibleResults);
        this._showDescriptions = Boolean(showDescriptions);
        this._expandDirection = expandDirection === 'up' ? 'up' : 'down';
        this._rowMap = new Map();
        this._records = [];
        this._exitingRows = [];
        this._items = [];
        this._actionableKeySet = new Set();
        this._mode = 'idle';

        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._heightAnimGen = 0;
        this._targetHeight = 0;
        this._isClearing = false;
        this._scrollTargetValue = null;
        this._pinScrollToDefault = true;
        this._pendingKeepSelectionVisible = false;
        this._vadjUpperChangedId = 0;
        this._vadjPageSizeChangedId = 0;
        this._lastScrollPointerX = null;
        this._lastScrollPointerY = null;
        this._targetScrollbarOpacity = 0;
        this._vscroll = null;
        this._vscrollDragStartId = 0;
        this._vscrollDragStopId = 0;
        this._vscrollNotifyVisibleId = 0;
        this._scrollMotionId = 0;
        this._scrollLeaveId = 0;
        this._interfaceSettings = null;
        this._overlayScrollingChangedId = 0;
        this._scrollEventId = 0;
        this.actor = null;
        this._scrollView = null;
        this._listBox = null;
        this._statusLabel = null;
        this._scrollbarController = null;

        try {
            this.actor = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: this._expandDirection === 'up'
                    ? 'lumon-results-container lumon-results-container-up'
                    : 'lumon-results-container',
                clip_to_allocation: true,
                height: 0,
                visible: false,
                x_expand: true,
            });

            this._scrollView = new St.ScrollView({
                style_class: 'lumon-results-scroll',
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                overlay_scrollbars: true,
                enable_mouse_scrolling: true,
                x_expand: true,
            });

            this._listBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'list-search-results lumon-results-list',
                x_expand: true,
            });

            this._scrollView.set_child(this._listBox);

            this._scrollEventId = this._scrollView.connect('scroll-event', () => {
                this._pinScrollToDefault = false;
                this._pendingKeepSelectionVisible = false;
                this._cancelScrollTransition();
                this._scrollbarController?.onUserScroll();
                return Clutter.EVENT_PROPAGATE;
            });

            const vadjustment = this._scrollView.vadjustment;
            if (vadjustment) {
                const onAdjustBoundsChanged = () => {
                    this._syncScrollable();

                    if (this._expandDirection === 'up' && this._pinScrollToDefault) {
                        const target = computeDefaultScrollValue({
                            expandDirection: 'up',
                            upper: vadjustment.upper,
                            pageSize: vadjustment.page_size,
                        });
                        if (Math.abs(vadjustment.get_value() - target) > 0.5) {
                            this._cancelScrollTransition();
                            vadjustment.set_value(target);
                        }
                    } else if (this._pendingKeepSelectionVisible && this._selectedKey) {
                        this._pendingKeepSelectionVisible = false;
                        this._ensureSelectedVisible({revealScrollbar: false});
                    }
                };
                this._vadjUpperChangedId = vadjustment.connect('notify::upper', onAdjustBoundsChanged);
                this._vadjPageSizeChangedId = vadjustment.connect('notify::page-size', onAdjustBoundsChanged);
            }

            this._initScrollbarController();

            this._statusLabel = new St.Label({
                text: 'No results',
                style_class: 'search-statustext lumon-empty-label',
                visible: false,
                x_align: Clutter.ActorAlign.CENTER,
            });

            this.actor.add_child(this._scrollView);
            this.actor.add_child(this._statusLabel);
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    _initScrollbarController() {
        let overlayScrolling = true;
        try {
            this._interfaceSettings = new Gio.Settings({schema_id: INTERFACE_SCHEMA});
            overlayScrolling = this._interfaceSettings.get_boolean(OVERLAY_SCROLLING_KEY);
            this._overlayScrollingChangedId = this._interfaceSettings.connect(
                `changed::${OVERLAY_SCROLLING_KEY}`,
                () => {
                    const enabled = this._interfaceSettings.get_boolean(OVERLAY_SCROLLING_KEY);
                    this._scrollbarController?.setAlwaysVisible(!enabled);
                },
            );
        } catch {
            this._interfaceSettings = null;
        }

        this._scrollbarController = new ScrollbarVisibilityController({
            alwaysVisible: !overlayScrolling,
            onVisibilityChange: ({visible, animate}) => {
                this._applyScrollbarVisibility(visible, animate);
            },
        });

        this._vscroll = this._scrollView.get_children().find(
            child => child instanceof St.ScrollBar &&
                child.orientation === Clutter.Orientation.VERTICAL,
        ) ?? null;

        if (this._vscroll) {
            this._vscroll.set_opacity(0);
            this._setScrollbarReactive(false);
            this._vscrollDragStartId = this._vscroll.connect('scroll-start', () => {
                this._pinScrollToDefault = false;
                this._pendingKeepSelectionVisible = false;
                this._scrollbarController?.onDragStart();
            });
            this._vscrollDragStopId = this._vscroll.connect('scroll-stop', () => {
                this._scrollbarController?.onDragEnd();
            });
        }

        this._vscrollNotifyVisibleId = this._scrollView.connect(
            'notify::vscrollbar-visible',
            () => {
                this._syncScrollable();
            },
        );

        this._scrollMotionId = this._scrollView.connect(
            'motion-event',
            (_actor, event) => this._onScrollViewMotion(event),
        );

        this._scrollLeaveId = this._scrollView.connect('leave-event', () => {
            this._lastScrollPointerX = null;
            this._lastScrollPointerY = null;
            this._scrollbarController?.onPointerLeaveZone();
            return Clutter.EVENT_PROPAGATE;
        });

        this._syncScrollable();
    }

    _syncScrollable() {
        if (!this._scrollbarController || !this._scrollView)
            return;

        if (!this._scrollView.visible) {
            this._scrollbarController.setScrollable(false);
            return;
        }

        const vadj = this._scrollView.vadjustment;
        const adjOverflow = Boolean(
            vadj && vadj.page_size > 0 && vadj.upper > vadj.page_size + 0.5,
        );
        const visibleFallback = Boolean(
            this._scrollView.vscrollbar_visible &&
            this._records.length > this._maxVisibleResults,
        );
        this._scrollbarController.setScrollable(adjOverflow || visibleFallback);
    }

    _onScrollViewMotion(event) {
        if (!this._scrollView || !this._scrollbarController)
            return Clutter.EVENT_PROPAGATE;

        const [stageX, stageY] = event.get_coords();
        const {moved, nextX, nextY} = checkPointerMoved(
            this._lastScrollPointerX,
            this._lastScrollPointerY,
            stageX,
            stageY,
            POINTER_MOVE_THRESHOLD_PX,
        );
        this._lastScrollPointerX = nextX;
        this._lastScrollPointerY = nextY;

        if (!moved)
            return Clutter.EVENT_PROPAGATE;

        const [ok, localX] = this._scrollView.transform_stage_point(stageX, stageY);
        if (!ok)
            return Clutter.EVENT_PROPAGATE;

        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        const gutterWidth = SCROLLBAR_GUTTER_WIDTH_PX * scaleFactor;
        const isRtl = this._scrollView.get_text_direction() === Clutter.TextDirection.RTL;
        const inZone = isRtl
            ? localX <= gutterWidth
            : localX >= Math.max(0, this._scrollView.width - gutterWidth);

        if (inZone)
            this._scrollbarController.onPointerEnterZone();
        else
            this._scrollbarController.onPointerLeaveZone();

        return Clutter.EVENT_PROPAGATE;
    }

    _setScrollbarReactive(reactive) {
        if (!this._vscroll)
            return;

        this._vscroll.set_reactive(reactive);
        for (const child of this._vscroll.get_children())
            child.set_reactive(reactive);
    }

    _applyScrollbarVisibility(visible, animate) {
        if (!this._vscroll)
            return;

        // Toggle reactivity alongside visibility so an invisible or fading-out
        // overlay scrollbar never swallows clicks on the trailing edge of rows.
        this._setScrollbarReactive(visible);

        const targetOpacity = visible ? 255 : 0;
        const activeTransition = typeof this._vscroll.get_transition === 'function'
            ? this._vscroll.get_transition('opacity')
            : null;

        if (targetOpacity === this._targetScrollbarOpacity &&
            (activeTransition || Math.abs(this._vscroll.opacity - targetOpacity) < 1)) {
            return;
        }

        this._vscroll.remove_transition('opacity');
        this._targetScrollbarOpacity = targetOpacity;

        if (!animate || !St.Settings.get().enable_animations ||
            Math.abs(this._vscroll.opacity - targetOpacity) < 1) {
            this._vscroll.set_opacity(targetOpacity);
            return;
        }

        this._vscroll.ease({
            opacity: targetOpacity,
            duration: visible ? SCROLLBAR_FADE_IN_MS : SCROLLBAR_FADE_OUT_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    get hasResults() {
        return this._mode === 'results' && this._items.length > 0;
    }

    get isVisible() {
        return this.actor ? this.actor.visible : false;
    }

    get expandDirection() {
        return this._expandDirection;
    }

    setExpandDirection(direction) {
        const next = direction === 'up' ? 'up' : 'down';
        if (this._expandDirection === next)
            return;

        this._expandDirection = next;
        if (this.actor) {
            if (next === 'up')
                this.actor.add_style_class_name('lumon-results-container-up');
            else
                this.actor.remove_style_class_name('lumon-results-container-up');
            this.actor.remove_all_transitions();
            this._heightAnimGen++;
        }

        this._cancelScrollTransition();
        this._destroyExitingRows();
        this._syncListBoxChildOrder();

        if (!this._manualSelection) {
            this._resetScrollPosition();
        } else {
            this._pendingKeepSelectionVisible = true;
            this._ensureSelectedVisible({revealScrollbar: false});
        }
    }

    setMaxVisibleResults(count) {
        this._maxVisibleResults = clampVisibleResults(count);
    }

    setShowDescriptions(show) {
        const next = Boolean(show);
        if (this._showDescriptions === next)
            return;

        this._showDescriptions = next;
        for (const record of this._rowMap.values())
            this._syncRecordDescription(record, record.item);
        for (const record of this._exitingRows)
            this._syncRecordDescription(record, record.item);
    }

    ensureSelectedVisibleWithoutReveal() {
        if (this._selectedKey && !(this._expandDirection === 'up' && this._pinScrollToDefault))
            this._pendingKeepSelectionVisible = true;
        this._ensureSelectedVisible({revealScrollbar: false});
    }

    _cancelClearing() {
        if (!this._isClearing)
            return;

        this._isClearing = false;
        this._heightAnimGen++;
        this.actor?.remove_all_transitions();
    }

    _cancelScrollTransition() {
        this._scrollTargetValue = null;
        this._scrollView?.vadjustment?.remove_transition('value');
    }

    _resetScrollPosition() {
        const vadjustment = this._scrollView?.vadjustment;
        if (!vadjustment)
            return;

        this._pinScrollToDefault = true;
        this._pendingKeepSelectionVisible = false;
        this._cancelScrollTransition();
        const target = computeDefaultScrollValue({
            expandDirection: this._expandDirection,
            upper: vadjustment.upper,
            pageSize: vadjustment.page_size,
        });
        vadjustment.set_value(target);
    }

    _destroyExitingRows() {
        for (const record of this._exitingRows)
            record.row.destroy();
        this._exitingRows = [];
    }

    _clearLogicalSelection() {
        this._items = [];
        this._actionableKeySet = new Set();
        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;

        for (const record of this._records) {
            if (record.selected) {
                record.selected = false;
                record.row.remove_style_pseudo_class('selected');
            }
        }
    }

    /**
     * Applies a presentation snapshot produced by PresentationController.
     *
     * @param {object} snapshot
     */
    setPresentation(snapshot) {
        if (!this.actor || !this._scrollView || !this._listBox || !this._statusLabel)
            return;

        if (!snapshot)
            return;

        this._destroyExitingRows();

        const {
            mode,
            actionableItems = [],
            displayItems = [],
            actionableKeySet = new Set(),
            isNewQuery = false,
            statusText = '',
        } = snapshot;

        this._mode = mode;

        if (isNewQuery)
            this._scrollbarController?.onNewQuery();

        if (mode === 'idle') {
            this._scrollbarController?.setScrollable(false);
            this.clear({animate: this.actor.visible});
            return;
        }

        if (this._isClearing)
            this._cancelClearing();

        if (mode === 'pending' || mode === 'no-results' || mode === 'status') {
            this._scrollbarController?.setScrollable(false);
            this._showStatus(statusText || (mode === 'pending' ? 'Searching…' : 'No results'));
            return;
        }

        if (mode === 'handover') {
            const safeDisplay = dedupeItemsByKey(displayItems);
            this._reconcileRows(safeDisplay, {keepExitingForContraction: false});
            this._clearLogicalSelection();
            this._statusLabel.hide();
            if (safeDisplay.length > 0) {
                if (!this._scrollView.visible)
                    this._scrollView.show();
                if (!this.actor.visible)
                    this.actor.show();
            }
            return;
        }

        // mode === 'results'
        const safeActionable = dedupeItemsByKey(actionableItems);
        const safeDisplay = dedupeItemsByKey(displayItems);
        const prevDisplayCount = this._records.length;
        const wasEmpty = this._records.length === 0 || !this._scrollView.visible;
        const prevSelectedKey = this._selectedKey;
        const prevSelectedIndex = this._lastSelectedIndex;

        const keepExiting =
            this._expandDirection === 'down' &&
            St.Settings.get().enable_animations &&
            this.actor.visible &&
            safeDisplay.length < prevDisplayCount;

        this._reconcileRows(safeDisplay, {keepExitingForContraction: keepExiting});

        this._items = safeActionable;
        this._actionableKeySet = actionableKeySet instanceof Set
            ? actionableKeySet
            : new Set(safeActionable.map(item => item.key));

        const selection = resolveSelection({
            items: safeActionable,
            currentSelectedKey: this._selectedKey,
            manualSelection: this._manualSelection,
            lastSelectedIndex: this._lastSelectedIndex,
            isNewQuery,
        });

        this._applySelectionState(
            selection.selectedKey,
            selection.selectedIndex,
            selection.manualSelection,
        );

        this._statusLabel.hide();
        if (!this._scrollView.visible)
            this._scrollView.show();
        if (!this.actor.visible)
            this.actor.show();
        this._syncScrollable();

        // Preserve scroll position on incremental updates; only reset when
        // transitioning from empty or switching to a different top result on a new query.
        if (wasEmpty || (isNewQuery && selection.selectedKey !== prevSelectedKey && selection.selectedIndex === 0)) {
            this._resetScrollPosition();
        } else if (selection.manualSelection &&
            selection.selectedKey === prevSelectedKey &&
            selection.selectedIndex !== prevSelectedIndex) {
            this._pendingKeepSelectionVisible = true;
            this._ensureSelectedVisible({revealScrollbar: false});
        } else if (this._expandDirection === 'up' && selection.manualSelection) {
            this._pendingKeepSelectionVisible = true;
        }
    }

    _syncListBoxChildOrder() {
        if (!this._listBox)
            return;

        const visualActive = this._expandDirection === 'up'
            ? [...this._records].reverse()
            : this._records;

        for (let i = 0; i < visualActive.length; i++) {
            const desiredRow = visualActive[i].row;
            if (this._listBox.get_child_at_index(i) !== desiredRow)
                this._listBox.set_child_at_index(desiredRow, i);
        }

        // Exiting rows only stay attached during downward contractions.
        for (let i = 0; i < this._exitingRows.length; i++) {
            const exitingRow = this._exitingRows[i].row;
            const targetIdx = visualActive.length + i;
            if (this._listBox.get_child_at_index(targetIdx) !== exitingRow)
                this._listBox.set_child_at_index(exitingRow, targetIdx);
        }
    }

    _reconcileRows(nextDisplayItems, {keepExitingForContraction = false} = {}) {
        const nextKeySet = new Set(nextDisplayItems.map(item => item.key));

        // Remove rows whose keys are no longer present. During an animated
        // downward contraction, retain them temporarily at the bottom of the
        // list so clip_to_allocation hides them smoothly instead of exposing a void.
        for (const [key, record] of this._rowMap.entries()) {
            if (nextKeySet.has(key))
                continue;

            this._rowMap.delete(key);
            if (keepExitingForContraction) {
                record.exiting = true;
                if (record.selected) {
                    record.selected = false;
                    record.row.remove_style_pseudo_class('selected');
                }
                this._exitingRows.push(record);
            } else {
                record.row.destroy();
            }
        }

        // Reuse existing records or create new ones for newly arriving keys.
        // `_records` always remains in logical provider-ranked order.
        const nextRecords = [];
        for (const item of nextDisplayItems) {
            let record = this._rowMap.get(item.key);
            if (record) {
                record.exiting = false;
                this._updateRowRecord(record, item);
            } else {
                record = this._createRowRecord(item);
                this._rowMap.set(item.key, record);
                this._listBox.add_child(record.row);
            }
            nextRecords.push(record);
        }

        this._records = nextRecords;
        this._syncListBoxChildOrder();
    }

    _createRowRecord(item) {
        // Keep track_hover false so Yaru-dark's :hover highlight cannot paint
        // a second active row underneath a stationary pointer while scrolling
        // or navigating with the keyboard. Selection is updated explicitly via
        // the single :selected pseudo-class on keyboard or real pointer motion.
        const row = new St.Button({
            style_class: 'list-search-result lumon-result-row',
            reactive: true,
            can_focus: false,
            track_hover: false,
            button_mask: St.ButtonMask.PRIMARY,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });

        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'list-search-result-content lumon-result-content',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const iconBin = new St.Bin({
            style_class: 'lumon-result-icon-bin',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'lumon-result-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const titleLabel = new St.Label({
            text: item.name ?? item.id,
            style_class: 'list-search-result-title lumon-result-title',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textBox.add_child(titleLabel);

        content.add_child(iconBin);
        content.add_child(textBox);
        row.set_child(content);

        const record = {
            key: item.key,
            item,
            row,
            iconBin,
            textBox,
            titleLabel,
            descriptionLabel: null,
            iconSignature: null,
            selected: false,
            exiting: false,
        };

        this._syncRecordDescription(record, item);
        this._syncRecordAccessibleName(record, item);
        this._setRecordIcon(record, item);

        row.connect('clicked', () => {
            if (this._isClearing || record.exiting || !this._actionableKeySet.has(record.key))
                return;

            this._onActivate?.(record.item);
        });

        row.connect('motion-event', (_actor, event) => {
            if (this._isClearing || record.exiting || !this._actionableKeySet.has(record.key))
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const {moved, nextX, nextY} = checkPointerMoved(
                this._lastPointerX,
                this._lastPointerY,
                x,
                y,
                POINTER_MOVE_THRESHOLD_PX,
            );
            this._lastPointerX = nextX;
            this._lastPointerY = nextY;

            if (moved && this._selectedKey !== record.key)
                this.selectByKey(record.key, {fromPointer: true, scroll: false, isManual: true});

            return Clutter.EVENT_PROPAGATE;
        });

        return record;
    }

    _createDescriptionLabel(text) {
        const label = new St.Label({
            text,
            style_class: 'list-search-result-description lumon-result-description',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return label;
    }

    _setRecordIcon(record, item) {
        const nextSignature = item.iconSignature ?? item.key;
        if (record.iconSignature === nextSignature && record.iconBin.get_child() !== null)
            return;

        const oldIcon = record.iconBin.get_child();
        record.iconBin.set_child(null);
        oldIcon?.destroy?.();
        record.iconSignature = nextSignature;

        try {
            const icon = item.createIcon?.(ICON_SIZE);
            if (icon) {
                record.iconBin.set_child(icon);
                return;
            }
        } catch (e) {
            console.warn(`[Lumon] Failed to create icon for provider "${item.providerId}": ${e}`);
        }

        record.iconBin.set_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            icon_size: ICON_SIZE,
            style_class: 'lumon-result-icon',
        }));
    }

    _syncRecordAccessibleName(record, item) {
        const name = item.name ?? item.id;
        const description = item.description ?? '';
        record.row.accessible_name = description ? `${name}, ${description}` : name;
    }

    _syncRecordDescription(record, item) {
        const text = this._showDescriptions ? (item.description ?? '') : '';
        if (text) {
            if (record.descriptionLabel) {
                if (record.descriptionLabel.get_text() !== text)
                    record.descriptionLabel.set_text(text);
                if (!record.descriptionLabel.visible)
                    record.descriptionLabel.show();
            } else {
                record.descriptionLabel = this._createDescriptionLabel(text);
                record.textBox.add_child(record.descriptionLabel);
            }
        } else if (record.descriptionLabel) {
            record.descriptionLabel.destroy();
            record.descriptionLabel = null;
        }
    }

    _updateRowRecord(record, item) {
        record.item = item;

        const nextTitle = item.name ?? item.id;
        if (record.titleLabel.get_text() !== nextTitle)
            record.titleLabel.set_text(nextTitle);

        this._syncRecordDescription(record, item);
        this._syncRecordAccessibleName(record, item);
        this._setRecordIcon(record, item);
    }

    _getActionableRecords() {
        return this._records.filter(r => !r.exiting && this._actionableKeySet.has(r.key));
    }

    _applySelectionState(selectedKey, selectedIndex, manualSelection) {
        this._selectedKey = selectedKey;
        this._lastSelectedIndex = selectedIndex;
        this._manualSelection = manualSelection;

        for (const record of this._records) {
            const shouldSelect =
                selectedKey !== null &&
                record.key === selectedKey &&
                this._actionableKeySet.has(record.key);

            if (record.selected === shouldSelect)
                continue;

            record.selected = shouldSelect;
            if (shouldSelect)
                record.row.add_style_pseudo_class('selected');
            else
                record.row.remove_style_pseudo_class('selected');
        }
    }

    selectByKey(key, {fromPointer = false, scroll = true, isManual = true} = {}) {
        const actionable = this._getActionableRecords();
        const index = actionable.findIndex(record => record.key === key);
        if (index < 0)
            return;

        this.selectIndex(index, {fromPointer, scroll, isManual});
    }

    selectIndex(index, {fromPointer = false, scroll = true, isManual = true} = {}) {
        const actionable = this._getActionableRecords();
        if (actionable.length === 0) {
            this._selectedKey = null;
            this._lastSelectedIndex = -1;
            this._manualSelection = false;
            return;
        }

        const clamped = Math.max(0, Math.min(index, actionable.length - 1));
        const selectedKey = actionable[clamped].key;

        if (isManual)
            this._pinScrollToDefault = false;

        this._applySelectionState(selectedKey, clamped, isManual);

        if (!fromPointer) {
            this._lastPointerX = null;
            this._lastPointerY = null;
        }

        if (scroll)
            this._ensureSelectedVisible();
    }

    selectNext() {
        const actionable = this._getActionableRecords();
        if (actionable.length === 0)
            return;

        const currentIndex = actionable.findIndex(r => r.key === this._selectedKey);
        const next = computeNextLogicalIndex({
            currentIndex,
            count: actionable.length,
            direction: 'down',
            expandDirection: this._expandDirection,
        });
        this.selectIndex(next, {fromPointer: false, scroll: true, isManual: true});
    }

    selectPrevious() {
        const actionable = this._getActionableRecords();
        if (actionable.length === 0)
            return;

        const currentIndex = actionable.findIndex(r => r.key === this._selectedKey);
        const prev = computeNextLogicalIndex({
            currentIndex,
            count: actionable.length,
            direction: 'up',
            expandDirection: this._expandDirection,
        });
        this.selectIndex(prev, {fromPointer: false, scroll: true, isManual: true});
    }

    _ensureSelectedVisible({revealScrollbar = true} = {}) {
        const record = this._selectedKey ? this._rowMap.get(this._selectedKey) : null;
        const row = record?.row;
        const vadjustment = this._scrollView?.vadjustment;
        if (!row || !vadjustment || vadjustment.page_size <= 0)
            return;

        const box = row.get_allocation_box();
        if (box.y2 <= box.y1)
            return;

        const current = vadjustment.get_value();
        const pageSize = vadjustment.page_size;
        const activeScroll = typeof vadjustment.get_transition === 'function'
            ? vadjustment.get_transition('value')
            : null;
        const effectiveStart = activeScroll && this._scrollTargetValue !== null
            ? this._scrollTargetValue
            : current;

        const targetValue = computeScrollTarget({
            current: effectiveStart,
            pageSize,
            upper: vadjustment.upper,
            itemTop: box.y1,
            itemBottom: box.y2,
        });

        if (targetValue === null)
            return;

        if (activeScroll && this._scrollTargetValue !== null &&
            Math.abs(targetValue - this._scrollTargetValue) < 0.5) {
            return;
        }

        if (Math.abs(targetValue - current) < 0.5) {
            this._cancelScrollTransition();
            return;
        }

        if (revealScrollbar)
            this._scrollbarController?.onUserScroll();

        if (revealScrollbar && St.Settings.get().enable_animations && typeof vadjustment.ease === 'function') {
            vadjustment.remove_transition('value');
            this._scrollTargetValue = targetValue;
            vadjustment.ease(targetValue, {
                duration: SCROLL_DURATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    if (this._scrollTargetValue === targetValue)
                        this._scrollTargetValue = null;
                },
            });
        } else {
            this._cancelScrollTransition();
            vadjustment.set_value(targetValue);
        }
    }

    getSelectedItem() {
        if (!this._selectedKey || !this._actionableKeySet.has(this._selectedKey))
            return null;

        return this._rowMap.get(this._selectedKey)?.item ?? null;
    }

    _animateHeightTo(targetHeight, animate, onComplete = null) {
        if (!this.actor) {
            onComplete?.();
            return;
        }

        const currentHeight = this.actor.visible && this.actor.height >= 0
            ? this.actor.height
            : 0;
        const activeTransition = typeof this.actor.get_transition === 'function'
            ? this.actor.get_transition('height')
            : null;

        // Avoid restarting an active transition already heading toward the same target
        // when the caller is not switching to immediate snap or supplying a new callback.
        if (animate && activeTransition && !onComplete &&
            Math.abs(targetHeight - this._targetHeight) < 1 &&
            this.actor.opacity === 255) {
            return;
        }

        this.actor.remove_all_transitions();
        const animGen = ++this._heightAnimGen;
        this._targetHeight = targetHeight;

        if (!animate || !St.Settings.get().enable_animations ||
            Math.abs(targetHeight - currentHeight) < 1) {
            this.actor.set_opacity(255);
            this.actor.set_height(targetHeight);
            onComplete?.();
            return;
        }

        const duration = targetHeight >= currentHeight
            ? EXPAND_DURATION_MS
            : CONTRACT_DURATION_MS;

        this.actor.set_height(currentHeight);
        this.actor.ease({
            height: targetHeight,
            opacity: 255,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (animGen !== this._heightAnimGen || !this.actor)
                    return;

                onComplete?.();
            },
        });
    }

    updateMaxHeight(width, maxAvailableHeight, {animate = true} = {}) {
        if (!this.actor || !this._scrollView || !this._listBox || !this._statusLabel)
            return;

        if (this._isClearing || this._mode === 'idle' || !this.actor.visible)
            return;

        const containerNode = getResolvedThemeNode(this.actor);
        const containerVertChrome = containerNode ? containerNode.get_vertical_padding() : 0;
        const containerHorizChrome = containerNode ? containerNode.get_horizontal_padding() : 0;
        const maxScrollHeight = Math.max(0, Math.floor(maxAvailableHeight - containerVertChrome));

        let targetHeight = 0;
        let targetScrollHeight = -1;
        let deferScrollShrink = false;

        if ((this._mode === 'results' || this._mode === 'handover') &&
            this._scrollView.visible && this._records.length > 0) {
            const listThemeNode = getResolvedThemeNode(this._listBox);
            const spacing = listThemeNode ? listThemeNode.get_length('spacing') : 0;
            const listVertPad = listThemeNode ? listThemeNode.get_vertical_padding() : 0;
            const listHorizPad = listThemeNode ? listThemeNode.get_horizontal_padding() : 0;
            const innerWidth = Math.max(0, width - containerHorizChrome - listHorizPad);

            const visibleCount = Math.min(this._records.length, this._maxVisibleResults);
            const rowHeights = [];
            for (let i = 0; i < visibleCount; i++) {
                const [, natHeight] = this._records[i].row.get_preferred_height(innerWidth);
                rowHeights.push(natHeight);
            }

            targetScrollHeight = computeViewportHeight({
                rowHeights,
                maxVisibleRows: this._maxVisibleResults,
                spacing,
                verticalPadding: listVertPad,
                maxAvailableHeight: maxScrollHeight,
            });
            targetHeight = targetScrollHeight + containerVertChrome;

            const currentHeight = this.actor.visible && this.actor.height >= 0
                ? this.actor.height
                : 0;
            deferScrollShrink =
                animate &&
                St.Settings.get().enable_animations &&
                this._exitingRows.length > 0 &&
                targetHeight < currentHeight;

            if (!deferScrollShrink) {
                this._destroyExitingRows();
                this._scrollView.set_height(targetScrollHeight);
            }
        } else if (this._statusLabel.visible) {
            this._destroyExitingRows();
            const labelWidth = Math.max(0, width - containerHorizChrome);
            const [, labelHeight] = this._statusLabel.get_preferred_height(labelWidth);
            targetHeight = Math.max(
                0,
                Math.min(Math.ceil(labelHeight + containerVertChrome), Math.floor(maxAvailableHeight)),
            );
        } else {
            this._destroyExitingRows();
        }

        const finishShrink = deferScrollShrink
            ? () => {
                this._destroyExitingRows();
                if (this._scrollView && targetScrollHeight >= 0)
                    this._scrollView.set_height(targetScrollHeight);
            }
            : null;

        this._animateHeightTo(targetHeight, animate, finishShrink);
    }

    _showStatus(text) {
        if (!this.actor || !this._scrollView || !this._statusLabel)
            return;

        this._resetScrollPosition();
        this._destroyExitingRows();
        this._destroyAllRows();
        this._clearLogicalSelection();

        this._scrollView.set_height(-1);
        this._scrollView.hide();
        this._statusLabel.set_text(text);
        this._statusLabel.show();
        this.actor.show();
    }

    _finishClear() {
        this._isClearing = false;
        this._mode = 'idle';
        this._targetHeight = 0;

        this._cancelScrollTransition();
        this._scrollbarController?.reset();
        this._destroyExitingRows();
        this._clearLogicalSelection();
        this._destroyAllRows();

        if (this._scrollView) {
            this._scrollView.set_height(-1);
            this._scrollView.hide();
        }

        this._statusLabel?.hide();

        if (this.actor) {
            this.actor.remove_all_transitions();
            this.actor.set_opacity(255);
            this.actor.set_height(0);
            this.actor.hide();
        }
    }

    clear({animate = false} = {}) {
        if (!this.actor || !this._scrollView || !this._statusLabel)
            return;

        this._cancelScrollTransition();
        this._scrollbarController?.reset();
        this._mode = 'idle';

        const animGen = ++this._heightAnimGen;
        this._clearLogicalSelection();

        if (animate && St.Settings.get().enable_animations &&
            this.actor.visible && this.actor.height > 0) {
            this._isClearing = true;
            this._targetHeight = 0;
            this.actor.remove_all_transitions();
            this.actor.ease({
                height: 0,
                opacity: 0,
                duration: CONTRACT_DURATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    if (animGen !== this._heightAnimGen || !this.actor)
                        return;

                    this._finishClear();
                },
            });
            return;
        }

        this._finishClear();
    }

    _destroyAllRows() {
        for (const record of this._rowMap.values())
            record.row.destroy();
        this._rowMap.clear();
        this._records = [];
    }

    destroy() {
        const safe = (label, fn) => {
            try {
                fn();
            } catch (e) {
                console.warn(`[Lumon] Failed to clean up result list ${label}: ${e}`);
            }
        };

        const overlayScrollingChangedId = this._overlayScrollingChangedId;
        this._overlayScrollingChangedId = 0;
        const interfaceSettings = this._interfaceSettings;
        this._interfaceSettings = null;
        if (overlayScrollingChangedId && interfaceSettings)
            safe('interface settings listener', () => interfaceSettings.disconnect(overlayScrollingChangedId));

        const vscrollDragStartId = this._vscrollDragStartId;
        this._vscrollDragStartId = 0;
        const vscrollDragStopId = this._vscrollDragStopId;
        this._vscrollDragStopId = 0;
        const vscroll = this._vscroll;
        this._vscroll = null;
        if (vscroll) {
            if (vscrollDragStartId)
                safe('scrollbar drag-start', () => vscroll.disconnect(vscrollDragStartId));
            if (vscrollDragStopId)
                safe('scrollbar drag-stop', () => vscroll.disconnect(vscrollDragStopId));
            safe('scrollbar transition', () => vscroll.remove_transition('opacity'));
        }

        const scrollView = this._scrollView;
        const vscrollNotifyVisibleId = this._vscrollNotifyVisibleId;
        this._vscrollNotifyVisibleId = 0;
        if (vscrollNotifyVisibleId && scrollView)
            safe('vscrollbar-visible listener', () => scrollView.disconnect(vscrollNotifyVisibleId));

        const scrollMotionId = this._scrollMotionId;
        this._scrollMotionId = 0;
        if (scrollMotionId && scrollView)
            safe('scroll motion listener', () => scrollView.disconnect(scrollMotionId));

        const scrollLeaveId = this._scrollLeaveId;
        this._scrollLeaveId = 0;
        if (scrollLeaveId && scrollView)
            safe('scroll leave listener', () => scrollView.disconnect(scrollLeaveId));

        const vadjUpperChangedId = this._vadjUpperChangedId;
        this._vadjUpperChangedId = 0;
        if (vadjUpperChangedId && scrollView?.vadjustment)
            safe('vadjustment upper listener', () => scrollView.vadjustment.disconnect(vadjUpperChangedId));

        const vadjPageSizeChangedId = this._vadjPageSizeChangedId;
        this._vadjPageSizeChangedId = 0;
        if (vadjPageSizeChangedId && scrollView?.vadjustment)
            safe('vadjustment page-size listener', () => scrollView.vadjustment.disconnect(vadjPageSizeChangedId));

        const scrollEventId = this._scrollEventId;
        this._scrollEventId = 0;
        if (scrollEventId && scrollView)
            safe('scroll-event listener', () => scrollView.disconnect(scrollEventId));

        const scrollbarController = this._scrollbarController;
        this._scrollbarController = null;
        if (scrollbarController)
            safe('scrollbar controller', () => scrollbarController.destroy());

        safe('scroll transition', () => this._cancelScrollTransition());
        safe('clear', () => this.clear({animate: false}));

        const actor = this.actor;
        this.actor = null;
        if (actor) {
            safe('actor transition', () => actor.remove_all_transitions());
            safe('actor destroy', () => actor.destroy());
        }

        this._scrollView = null;
        this._listBox = null;
        this._statusLabel = null;
        this._onActivate = null;
    }
}
