import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

const ICON_SIZE = 32;
const MAX_VISIBLE_RESULTS = 8;
const POINTER_MOVE_THRESHOLD_PX = 1;
const EXPAND_DURATION_MS = 160;
const CONTRACT_DURATION_MS = 135;
const SCROLL_DURATION_MS = 120;

/**
 * Scrollable, keyboard- and pointer-navigable list of search results rendered
 * inside the Lumon overlay container using native GNOME Shell CSS classes
 * and smooth, interruptible Clutter height/scroll transitions.
 */
export class ResultList {
    constructor({onActivate} = {}) {
        this._onActivate = onActivate ?? null;
        this._items = [];
        this._rows = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;
        this._heightAnimGen = 0;
        this._targetHeight = 0;
        this._isClearing = false;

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

        this._emptyLabel = new St.Label({
            text: 'No results',
            style_class: 'search-statustext lumon-empty-label',
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this.actor.add_child(this._scrollView);
        this.actor.add_child(this._emptyLabel);
    }

    get hasResults() {
        return this._items.length > 0;
    }

    get isVisible() {
        return this.actor ? this.actor.visible : false;
    }

    _matchesCurrentItems(nextItems) {
        if (nextItems.length !== this._items.length)
            return false;

        for (let i = 0; i < nextItems.length; i++) {
            const cur = this._items[i];
            const next = nextItems[i];
            if (cur.id !== next.id ||
                cur.providerId !== next.providerId ||
                cur.name !== next.name ||
                cur.description !== next.description) {
                return false;
            }
        }

        return true;
    }

    _cancelClearing() {
        if (!this._isClearing)
            return;

        this._isClearing = false;
        this._heightAnimGen++;
        this.actor?.remove_all_transitions();
    }

    _resetScrollPosition() {
        const vadjustment = this._scrollView?.vadjustment;
        if (!vadjustment)
            return;

        vadjustment.remove_transition('value');
        vadjustment.set_value(0);
    }

    setResults(items) {
        if (!this.actor || !this._scrollView || !this._listBox)
            return;

        if (!Array.isArray(items) || items.length === 0) {
            this.showEmpty();
            return;
        }

        const wasClearing = this._isClearing;
        if (wasClearing)
            this._cancelClearing();

        if (!wasClearing && this._matchesCurrentItems(items) && this._rows.length === items.length) {
            this._items = items;
            this._emptyLabel.hide();
            this._scrollView.show();
            this.actor.show();
            if (this._selectedIndex < 0 || this._selectedIndex >= this._rows.length)
                this.selectIndex(0, {scroll: true});
            return;
        }

        this._destroyRows();
        this._items = items;
        this._lastPointerX = null;
        this._lastPointerY = null;

        for (let i = 0; i < items.length; i++) {
            const row = this._createRow(items[i], i);
            this._rows.push(row);
            this._listBox.add_child(row);
        }

        this._resetScrollPosition();

        this._emptyLabel.hide();
        this._scrollView.show();
        this.actor.show();
        this.selectIndex(0, {scroll: false});
    }

    _createRow(item, index) {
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

        try {
            const icon = item.createIcon?.(ICON_SIZE);
            if (icon)
                iconBin.set_child(icon);
        } catch (e) {
            console.warn(`[Lumon] Failed to create icon for "${item.id}": ${e}`);
        }

        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lumon-result-text',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const title = new St.Label({
            text: item.name ?? item.id,
            style_class: 'list-search-result-title lumon-result-title',
            x_align: Clutter.ActorAlign.START,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textBox.add_child(title);

        if (item.description) {
            const description = new St.Label({
                text: item.description,
                style_class: 'list-search-result-description lumon-result-description',
                x_align: Clutter.ActorAlign.START,
            });
            description.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textBox.add_child(description);
        }

        content.add_child(iconBin);
        content.add_child(textBox);
        row.set_child(content);

        row.connect('clicked', () => {
            if (this._isClearing)
                return;

            const currentItem = this._items[index];
            if (currentItem)
                this._onActivate?.(currentItem);
        });

        row.connect('motion-event', (_actor, event) => {
            if (this._isClearing)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const moved = this._lastPointerX !== null &&
                this._lastPointerY !== null &&
                (Math.abs(x - this._lastPointerX) > POINTER_MOVE_THRESHOLD_PX ||
                    Math.abs(y - this._lastPointerY) > POINTER_MOVE_THRESHOLD_PX);

            this._lastPointerX = x;
            this._lastPointerY = y;

            if (moved && this._selectedIndex !== index)
                this.selectIndex(index, {fromPointer: true, scroll: false});

            return Clutter.EVENT_PROPAGATE;
        });

        return row;
    }

    selectIndex(index, {fromPointer = false, scroll = true} = {}) {
        if (this._rows.length === 0) {
            this._selectedIndex = -1;
            return;
        }

        const clamped = Math.max(0, Math.min(index, this._rows.length - 1));

        for (let i = 0; i < this._rows.length; i++) {
            if (i === clamped)
                this._rows[i].add_style_pseudo_class('selected');
            else
                this._rows[i].remove_style_pseudo_class('selected');
        }

        this._selectedIndex = clamped;

        if (!fromPointer) {
            this._lastPointerX = null;
            this._lastPointerY = null;
        }

        if (scroll)
            this._ensureSelectedVisible();
    }

    selectNext() {
        if (this._rows.length === 0)
            return;

        const next = (this._selectedIndex + 1) % this._rows.length;
        this.selectIndex(next, {fromPointer: false, scroll: true});
    }

    selectPrevious() {
        if (this._rows.length === 0)
            return;

        const prev = this._selectedIndex <= 0
            ? this._rows.length - 1
            : this._selectedIndex - 1;
        this.selectIndex(prev, {fromPointer: false, scroll: true});
    }

    _ensureSelectedVisible() {
        const row = this._rows[this._selectedIndex];
        const vadjustment = this._scrollView?.vadjustment;
        if (!row || !vadjustment || vadjustment.page_size <= 0)
            return;

        const box = row.get_allocation_box();
        if (box.y2 <= box.y1)
            return;

        const current = vadjustment.get_value();
        const pageSize = vadjustment.page_size;

        if (box.y1 >= current && box.y2 <= current + pageSize)
            return;

        let targetValue = current;
        if (box.y1 < current)
            targetValue = box.y1;
        else if (box.y2 > current + pageSize)
            targetValue = box.y2 - pageSize;

        const maxScroll = Math.max(0, vadjustment.upper - pageSize);
        targetValue = Math.max(0, Math.min(targetValue, maxScroll));

        if (Math.abs(targetValue - current) < 0.5)
            return;

        if (St.Settings.get().enable_animations && typeof vadjustment.ease === 'function') {
            vadjustment.remove_transition('value');
            vadjustment.ease(targetValue, {
                duration: SCROLL_DURATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            vadjustment.remove_transition('value');
            vadjustment.set_value(targetValue);
        }
    }

    getSelectedItem() {
        if (this._selectedIndex < 0 || this._selectedIndex >= this._items.length)
            return null;

        return this._items[this._selectedIndex];
    }

    _animateHeightTo(targetHeight, animate) {
        if (!this.actor)
            return;

        const currentHeight = this.actor.visible && this.actor.height >= 0
            ? this.actor.height
            : 0;

        if (targetHeight === this._targetHeight &&
            Math.abs(targetHeight - currentHeight) < 1 &&
            this.actor.opacity === 255) {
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

    updateMaxHeight(width, maxAvailableHeight, {animate = true} = {}) {
        if (!this.actor || !this._scrollView || !this._listBox || !this._emptyLabel)
            return;

        if (this._isClearing || !this.actor.visible)
            return;

        const containerNode = this.actor.peek_theme_node();
        const containerVertChrome = containerNode ? containerNode.get_vertical_padding() : 0;
        const maxScrollHeight = Math.max(0, Math.floor(maxAvailableHeight - containerVertChrome));

        let targetHeight = 0;

        if (this._scrollView.visible && this._rows.length > 0) {
            const listThemeNode = this._listBox.peek_theme_node();
            const spacing = listThemeNode ? listThemeNode.get_length('spacing') : 0;
            const listVertPad = listThemeNode ? listThemeNode.get_vertical_padding() : 0;
            const listHorizPad = listThemeNode ? listThemeNode.get_horizontal_padding() : 0;
            const innerWidth = Math.max(0, width - listHorizPad);

            const visibleCount = Math.min(this._rows.length, MAX_VISIBLE_RESULTS);
            let desiredScrollHeight = listVertPad;
            for (let i = 0; i < visibleCount; i++) {
                const [, natHeight] = this._rows[i].get_preferred_height(innerWidth);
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

        this._animateHeightTo(targetHeight, animate);
    }

    showEmpty() {
        if (!this.actor || !this._scrollView || !this._emptyLabel)
            return;

        if (this._isClearing)
            this._cancelClearing();

        this._resetScrollPosition();
        this._destroyRows();
        this._items = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._scrollView.set_height(-1);
        this._scrollView.hide();
        this._emptyLabel.show();
        this.actor.show();
    }

    _finishClear() {
        this._isClearing = false;
        this._targetHeight = 0;
        this._items = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._scrollView?.vadjustment?.remove_transition('value');
        this._destroyRows();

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

        this._scrollView.vadjustment?.remove_transition('value');

        const animGen = ++this._heightAnimGen;
        this._items = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;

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

    _destroyRows() {
        for (const row of this._rows)
            row.destroy();
        this._rows = [];
    }

    destroy() {
        this._scrollView?.vadjustment?.remove_transition('value');
        this.clear({animate: false});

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
