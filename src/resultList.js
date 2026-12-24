import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

const ICON_SIZE = 32;
const MAX_VISIBLE_RESULTS = 8;
const POINTER_MOVE_THRESHOLD_PX = 1;

/**
 * Scrollable, keyboard- and pointer-navigable list of search results rendered
 * inside the Lumon overlay container using native GNOME Shell CSS classes.
 */
export class ResultList {
    constructor({onActivate} = {}) {
        this._onActivate = onActivate ?? null;
        this._items = [];
        this._rows = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lumon-results-container',
            visible: false,
            x_expand: true,
        });

        this._scrollView = new St.ScrollView({
            style_class: 'lumon-results-scroll vfade',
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

    setResults(items) {
        if (!this.actor || !this._scrollView || !this._listBox)
            return;

        if (!Array.isArray(items) || items.length === 0) {
            this.showEmpty();
            return;
        }

        if (this._matchesCurrentItems(items) && this._rows.length === items.length) {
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

        const vadjustment = this._scrollView.vadjustment;
        if (vadjustment)
            vadjustment.set_value(0);

        this._emptyLabel.hide();
        this._scrollView.show();
        this.actor.show();
        this.selectIndex(0, {scroll: false});
    }

    _createRow(item, index) {
        const row = new St.Button({
            style_class: 'list-search-result lumon-result-row',
            reactive: true,
            can_focus: false,
            track_hover: true,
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
            const currentItem = this._items[index];
            if (currentItem)
                this._onActivate?.(currentItem);
        });

        row.connect('motion-event', (_actor, event) => {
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

        if (this._selectedIndex >= 0 && this._selectedIndex < this._rows.length)
            this._rows[this._selectedIndex].remove_style_pseudo_class('selected');

        this._selectedIndex = clamped;
        this._rows[this._selectedIndex].add_style_pseudo_class('selected');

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

        if (box.y1 < current)
            vadjustment.set_value(box.y1);
        else if (box.y2 > current + pageSize)
            vadjustment.set_value(box.y2 - pageSize);
    }

    getSelectedItem() {
        if (this._selectedIndex < 0 || this._selectedIndex >= this._items.length)
            return null;

        return this._items[this._selectedIndex];
    }

    updateMaxHeight(width, maxAvailableHeight) {
        if (!this.actor || !this._scrollView || !this._listBox)
            return;

        if (!this.actor.visible || !this._scrollView.visible || this._rows.length === 0) {
            this._scrollView.set_height(-1);
            return;
        }

        const listThemeNode = this._listBox.peek_theme_node();
        const spacing = listThemeNode ? listThemeNode.get_length('spacing') : 0;
        const padding = listThemeNode ? listThemeNode.get_vertical_padding() : 0;
        const innerWidth = Math.max(
            0,
            width - (listThemeNode ? listThemeNode.get_horizontal_padding() : 0),
        );

        const visibleCount = Math.min(this._rows.length, MAX_VISIBLE_RESULTS);
        let desiredHeight = padding;
        for (let i = 0; i < visibleCount; i++) {
            const [, natHeight] = this._rows[i].get_preferred_height(innerWidth);
            desiredHeight += natHeight;
            if (i > 0)
                desiredHeight += spacing;
        }

        const targetHeight = Math.max(0, Math.min(Math.ceil(desiredHeight), Math.floor(maxAvailableHeight)));
        this._scrollView.set_height(targetHeight);
    }

    showEmpty() {
        if (!this.actor || !this._scrollView || !this._emptyLabel)
            return;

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

    clear() {
        if (!this.actor || !this._scrollView || !this._emptyLabel)
            return;

        this._destroyRows();
        this._items = [];
        this._selectedIndex = -1;
        this._lastPointerX = null;
        this._lastPointerY = null;

        this._scrollView.set_height(-1);
        this._emptyLabel.hide();
        this._scrollView.hide();
        this.actor.hide();
    }

    _destroyRows() {
        for (const row of this._rows)
            row.destroy();
        this._rows = [];
    }

    destroy() {
        this.clear();

        if (this.actor) {
            this.actor.destroy();
            this.actor = null;
        }

        this._scrollView = null;
        this._listBox = null;
        this._emptyLabel = null;
        this._onActivate = null;
    }
}
