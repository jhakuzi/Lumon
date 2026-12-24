import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {LayoutStabilizer} from './search/layoutStabilizer.js';
import {dedupeItemsByKey, resolveSelection} from './search/reconciler.js';

const ICON_SIZE = 32;
const MAX_VISIBLE_RESULTS = 8;
const POINTER_MOVE_THRESHOLD_PX = 1;
const EXPAND_DURATION_MS = 155;
const CONTRACT_DURATION_MS = 135;
const SCROLL_DURATION_MS = 120;
const CONTRACTION_DELAY_MS = 120;
const HANDOVER_MAX_MS = 120;

/**
 * Scrollable, keyboard- and pointer-navigable list of search results rendered
 * inside the Lumon overlay container using keyed incremental reconciliation,
 * native GNOME Shell CSS classes, and smooth Clutter height/scroll transitions.
 */
export class ResultList {
    constructor({onActivate} = {}) {
        this._onActivate = onActivate ?? null;
        this._rowMap = new Map();
        this._records = [];
        this._items = [];
        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;
        this._heightAnimGen = 0;
        this._targetHeight = 0;
        this._isClearing = false;
        this._isStaleHandover = false;
        this._isCompactPending = false;
        this._handoverTimerId = 0;
        this._scrollTargetValue = null;

        this._layoutStabilizer = new LayoutStabilizer({
            contractionDelayMs: CONTRACTION_DELAY_MS,
            onApplyHeight: (height, {animate}) => this._animateHeightTo(height, animate),
        });

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lumon-results-container',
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
            this._cancelScrollTransition();
            return Clutter.EVENT_PROPAGATE;
        });

        this._emptyLabel = new St.Label({
            text: 'No results',
            style_class: 'search-statustext lumon-empty-label',
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this.actor.add_child(this._scrollView);
        this.actor.add_child(this._emptyLabel);
    }

    _cancelHandoverTimer() {
        if (this._handoverTimerId) {
            GLib.source_remove(this._handoverTimerId);
            this._handoverTimerId = 0;
        }
    }

    _enterStaleHandover() {
        // Immediately drop logical items and selection so Enter, Up/Down,
        // clicks, and hover can never act on previous-query rows.
        this._items = [];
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

        this._emptyLabel.hide();

        if (this._records.length === 0 || !this.actor.visible || this.actor.height <= 0) {
            this._cancelHandoverTimer();
            this._isStaleHandover = false;
            this._isCompactPending = true;
            this._destroyAllRows();
            this._scrollView.hide();
            this._layoutStabilizer.requestHeight({
                desiredHeight: 0,
                isPending: false,
                immediate: false,
            });
            return;
        }

        this._isStaleHandover = true;
        this._isCompactPending = false;

        if (!this._handoverTimerId) {
            this._handoverTimerId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                HANDOVER_MAX_MS,
                () => {
                    this._handoverTimerId = 0;
                    if (!this._isStaleHandover || !this.actor)
                        return GLib.SOURCE_REMOVE;

                    this._isStaleHandover = false;
                    this._isCompactPending = true;
                    this._destroyAllRows();
                    this._scrollView?.set_height(-1);
                    this._scrollView?.hide();
                    this._layoutStabilizer.requestHeight({
                        desiredHeight: 0,
                        isPending: false,
                        immediate: false,
                    });
                    return GLib.SOURCE_REMOVE;
                },
            );
        }
    }

    get hasResults() {
        return !this._isStaleHandover && this._items.length > 0;
    }

    get isVisible() {
        return this.actor ? this.actor.visible : false;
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

        this._cancelScrollTransition();
        vadjustment.set_value(0);
    }

    /**
     * Incrementally reconciles rendered rows against incoming results using
     * each item's composite (providerId, id) key to prevent flicker.
     *
     * @param {Array<object>} items Result items.
     * @param {object} [options]
     * @param {boolean} [options.isNewQuery=false] True on first publish for a new query.
     * @param {boolean} [options.isPending=false] True while other providers are still running.
     */
    setResults(items, {isNewQuery = false, isPending = false} = {}) {
        if (!this.actor || !this._scrollView || !this._listBox)
            return;

        const nextItems = dedupeItemsByKey(items);
        if (nextItems.length === 0) {
            if (isPending) {
                this._enterStaleHandover();
                return;
            }

            this._cancelHandoverTimer();
            this._isStaleHandover = false;
            this._isCompactPending = false;
            this.showEmpty();
            return;
        }

        this._cancelHandoverTimer();
        this._isStaleHandover = false;
        this._isCompactPending = false;

        const wasClearing = this._isClearing;
        if (wasClearing)
            this._cancelClearing();

        const wasEmpty = this._records.length === 0 || !this._scrollView.visible;
        const prevSelectedKey = this._selectedKey;
        const prevSelectedIndex = this._lastSelectedIndex;
        const nextKeySet = new Set(nextItems.map(item => item.key));

        // Destroy only rows whose keys are no longer present.
        for (const [key, record] of this._rowMap.entries()) {
            if (!nextKeySet.has(key)) {
                record.row.destroy();
                this._rowMap.delete(key);
            }
        }

        // Reuse existing records or create new ones for newly arriving keys.
        const nextRecords = [];
        for (const item of nextItems) {
            let record = this._rowMap.get(item.key);
            if (record) {
                this._updateRowRecord(record, item);
            } else {
                record = this._createRowRecord(item);
                this._rowMap.set(item.key, record);
                this._listBox.add_child(record.row);
            }
            nextRecords.push(record);
        }

        // Reconcile child order without unnecessary reparenting.
        for (let i = 0; i < nextRecords.length; i++) {
            const desiredRow = nextRecords[i].row;
            if (this._listBox.get_child_at_index(i) !== desiredRow)
                this._listBox.set_child_at_index(desiredRow, i);
        }

        this._records = nextRecords;
        this._items = nextItems;

        const selection = resolveSelection({
            items: nextItems,
            currentSelectedKey: this._selectedKey,
            manualSelection: this._manualSelection,
            lastSelectedIndex: this._lastSelectedIndex,
            isNewQuery,
        });

        this._applySelectionState(selection.selectedKey, selection.selectedIndex, selection.manualSelection);

        this._emptyLabel.hide();
        if (!this._scrollView.visible)
            this._scrollView.show();
        if (!this.actor.visible)
            this.actor.show();

        // Preserve scroll position on incremental updates; only reset when
        // transitioning from empty or switching to a different top result on a new query.
        if (wasEmpty || (isNewQuery && selection.selectedKey !== prevSelectedKey && selection.selectedIndex === 0)) {
            this._resetScrollPosition();
        } else if (selection.manualSelection &&
            selection.selectedKey === prevSelectedKey &&
            selection.selectedIndex !== prevSelectedIndex) {
            this._ensureSelectedVisible();
        }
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
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lumon-result-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const titleLabel = new St.Label({
            text: item.name ?? item.id,
            style_class: 'list-search-result-title lumon-result-title',
            x_align: Clutter.ActorAlign.START,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textBox.add_child(titleLabel);

        let descriptionLabel = null;
        if (item.description) {
            descriptionLabel = this._createDescriptionLabel(item.description);
            textBox.add_child(descriptionLabel);
        }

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
            descriptionLabel,
            iconSignature: null,
            selected: false,
        };

        this._setRecordIcon(record, item);

        row.connect('clicked', () => {
            if (this._isClearing || this._isStaleHandover)
                return;

            this._onActivate?.(record.item);
        });

        row.connect('motion-event', (_actor, event) => {
            if (this._isClearing || this._isStaleHandover)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const moved = this._lastPointerX !== null &&
                this._lastPointerY !== null &&
                (Math.abs(x - this._lastPointerX) > POINTER_MOVE_THRESHOLD_PX ||
                    Math.abs(y - this._lastPointerY) > POINTER_MOVE_THRESHOLD_PX);

            this._lastPointerX = x;
            this._lastPointerY = y;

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
            x_align: Clutter.ActorAlign.START,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return label;
    }

    _setRecordIcon(record, item) {
        const nextSignature = item.iconSignature ?? item.key;
        if (record.iconSignature === nextSignature && record.iconBin.get_child() !== null)
            return;

        record.iconBin.set_child(null);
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

    _updateRowRecord(record, item) {
        record.item = item;

        const nextTitle = item.name ?? item.id;
        if (record.titleLabel.get_text() !== nextTitle)
            record.titleLabel.set_text(nextTitle);

        const nextDescription = item.description ?? '';
        if (nextDescription) {
            if (record.descriptionLabel) {
                if (record.descriptionLabel.get_text() !== nextDescription)
                    record.descriptionLabel.set_text(nextDescription);
            } else {
                record.descriptionLabel = this._createDescriptionLabel(nextDescription);
                record.textBox.add_child(record.descriptionLabel);
            }
        } else if (record.descriptionLabel) {
            record.descriptionLabel.destroy();
            record.descriptionLabel = null;
        }

        this._setRecordIcon(record, item);
    }

    _applySelectionState(selectedKey, selectedIndex, manualSelection) {
        this._selectedKey = selectedKey;
        this._lastSelectedIndex = selectedIndex;
        this._manualSelection = manualSelection;

        for (const record of this._records) {
            const shouldSelect = record.key === selectedKey;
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
        const index = this._records.findIndex(record => record.key === key);
        if (index < 0)
            return;

        this.selectIndex(index, {fromPointer, scroll, isManual});
    }

    selectIndex(index, {fromPointer = false, scroll = true, isManual = true} = {}) {
        if (this._records.length === 0) {
            this._selectedKey = null;
            this._lastSelectedIndex = -1;
            this._manualSelection = false;
            return;
        }

        const clamped = Math.max(0, Math.min(index, this._records.length - 1));
        const selectedKey = this._records[clamped].key;

        this._applySelectionState(selectedKey, clamped, isManual);

        if (!fromPointer) {
            this._lastPointerX = null;
            this._lastPointerY = null;
        }

        if (scroll)
            this._ensureSelectedVisible();
    }

    selectNext() {
        if (this._records.length === 0)
            return;

        const currentIndex = this._records.findIndex(r => r.key === this._selectedKey);
        const next = (currentIndex + 1) % this._records.length;
        this.selectIndex(next, {fromPointer: false, scroll: true, isManual: true});
    }

    selectPrevious() {
        if (this._records.length === 0)
            return;

        const currentIndex = this._records.findIndex(r => r.key === this._selectedKey);
        const prev = currentIndex <= 0
            ? this._records.length - 1
            : currentIndex - 1;
        this.selectIndex(prev, {fromPointer: false, scroll: true, isManual: true});
    }

    _ensureSelectedVisible() {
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

        if (box.y1 >= effectiveStart && box.y2 <= effectiveStart + pageSize)
            return;

        let targetValue = effectiveStart;
        if (box.y1 < effectiveStart)
            targetValue = box.y1;
        else if (box.y2 > effectiveStart + pageSize)
            targetValue = box.y2 - pageSize;

        const maxScroll = Math.max(0, vadjustment.upper - pageSize);
        targetValue = Math.max(0, Math.min(targetValue, maxScroll));

        if (activeScroll && this._scrollTargetValue !== null &&
            Math.abs(targetValue - this._scrollTargetValue) < 0.5) {
            return;
        }

        if (Math.abs(targetValue - current) < 0.5) {
            this._cancelScrollTransition();
            return;
        }

        if (St.Settings.get().enable_animations && typeof vadjustment.ease === 'function') {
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
        if (!this._selectedKey)
            return null;

        return this._rowMap.get(this._selectedKey)?.item ?? null;
    }

    _animateHeightTo(targetHeight, animate) {
        if (!this.actor)
            return;

        const currentHeight = this.actor.visible && this.actor.height >= 0
            ? this.actor.height
            : 0;
        const activeTransition = typeof this.actor.get_transition === 'function'
            ? this.actor.get_transition('height')
            : null;

        // Avoid restarting an active transition already heading toward the same target.
        if (Math.abs(targetHeight - this._targetHeight) < 1 &&
            this.actor.opacity === 255 &&
            (activeTransition || Math.abs(targetHeight - currentHeight) < 1)) {
            if (!activeTransition)
                this.actor.set_height(targetHeight);
            return;
        }

        this.actor.remove_all_transitions();
        this._heightAnimGen++;
        this._targetHeight = targetHeight;

        if (!animate || !St.Settings.get().enable_animations ||
            Math.abs(targetHeight - currentHeight) < 1) {
            this.actor.set_opacity(255);
            this.actor.set_height(targetHeight);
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
        });
    }

    updateMaxHeight(width, maxAvailableHeight, {animate = true, isPending = false} = {}) {
        if (!this.actor || !this._scrollView || !this._listBox || !this._emptyLabel)
            return;

        if (this._isClearing || this._isStaleHandover || !this.actor.visible)
            return;

        if (this._isCompactPending) {
            this._layoutStabilizer.requestHeight({
                desiredHeight: 0,
                isPending,
                immediate: !animate,
            });
            return;
        }

        const containerNode = this.actor.peek_theme_node();
        const containerVertChrome = containerNode ? containerNode.get_vertical_padding() : 0;
        const maxScrollHeight = Math.max(0, Math.floor(maxAvailableHeight - containerVertChrome));

        let targetHeight = 0;

        if (this._scrollView.visible && this._records.length > 0) {
            const listThemeNode = this._listBox.peek_theme_node();
            const spacing = listThemeNode ? listThemeNode.get_length('spacing') : 0;
            const listVertPad = listThemeNode ? listThemeNode.get_vertical_padding() : 0;
            const listHorizPad = listThemeNode ? listThemeNode.get_horizontal_padding() : 0;
            const innerWidth = Math.max(0, width - listHorizPad);

            const visibleCount = Math.min(this._records.length, MAX_VISIBLE_RESULTS);
            let desiredScrollHeight = listVertPad;
            for (let i = 0; i < visibleCount; i++) {
                const [, natHeight] = this._records[i].row.get_preferred_height(innerWidth);
                desiredScrollHeight += natHeight;
                if (i > 0)
                    desiredScrollHeight += spacing;
            }

            const scrollHeight = Math.max(
                0,
                Math.min(Math.ceil(desiredScrollHeight), maxScrollHeight),
            );
            this._scrollView.set_height(scrollHeight);
            targetHeight = scrollHeight + containerVertChrome;
        } else if (this._emptyLabel.visible) {
            const [, labelHeight] = this._emptyLabel.get_preferred_height(width);
            targetHeight = Math.max(
                0,
                Math.min(Math.ceil(labelHeight + containerVertChrome), Math.floor(maxAvailableHeight)),
            );
        }

        this._layoutStabilizer.requestHeight({
            desiredHeight: targetHeight,
            isPending,
            immediate: !animate,
        });
    }

    showEmpty() {
        if (!this.actor || !this._scrollView || !this._emptyLabel)
            return;

        if (this._isClearing)
            this._cancelClearing();

        this._resetScrollPosition();
        this._destroyAllRows();
        this._items = [];
        this._records = [];
        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._scrollView.set_height(-1);
        this._scrollView.hide();
        this._emptyLabel.show();
        this.actor.show();
    }

    _finishClear() {
        this._cancelHandoverTimer();
        this._layoutStabilizer?.reset(0);
        this._isClearing = false;
        this._isStaleHandover = false;
        this._isCompactPending = false;
        this._targetHeight = 0;
        this._items = [];
        this._records = [];
        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._cancelScrollTransition();
        this._destroyAllRows();

        if (this._scrollView) {
            this._scrollView.set_height(-1);
            this._scrollView.hide();
        }

        this._emptyLabel?.hide();

        if (this.actor) {
            this.actor.remove_all_transitions();
            this.actor.set_opacity(255);
            this.actor.set_height(0);
            this.actor.hide();
        }
    }

    clear({animate = false} = {}) {
        if (!this.actor || !this._scrollView || !this._emptyLabel)
            return;

        this._cancelHandoverTimer();
        this._layoutStabilizer?.cancel();
        this._isStaleHandover = false;
        this._isCompactPending = false;
        this._cancelScrollTransition();

        const animGen = ++this._heightAnimGen;
        this._items = [];
        this._selectedKey = null;
        this._lastSelectedIndex = -1;
        this._manualSelection = false;
        this._lastPointerX = null;
        this._lastPointerY = null;

        if (animate && St.Settings.get().enable_animations &&
            this.actor.visible && this.actor.height > 0) {
            this._isClearing = true;
            this._targetHeight = 0;
            this._layoutStabilizer?.reset(0);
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
        this._cancelHandoverTimer();

        if (this._scrollEventId && this._scrollView) {
            this._scrollView.disconnect(this._scrollEventId);
            this._scrollEventId = 0;
        }

        this._cancelScrollTransition();
        this.clear({animate: false});

        if (this._layoutStabilizer) {
            this._layoutStabilizer.destroy();
            this._layoutStabilizer = null;
        }

        if (this.actor) {
            this.actor.remove_all_transitions();
            this.actor.destroy();
            this.actor = null;
        }

        this._scrollView = null;
        this._listBox = null;
        this._emptyLabel = null;
        this._onActivate = null;
    }
}
