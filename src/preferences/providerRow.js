import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

function getRestrictionSubtitle(reason, _) {
    if (reason === 'gnome-external-disabled')
        return _('External search disabled in GNOME Settings');
    if (reason === 'parental-controls')
        return _('Restricted by parental controls');
    if (reason === 'gnome-disabled')
        return _('Disabled in GNOME Settings');
    return '';
}

function showContextMenuAt(popover, x, y) {
    if (!popover)
        return;

    const rect = new Gdk.Rectangle({
        x: Math.round(x),
        y: Math.round(y),
        width: 1,
        height: 1,
    });
    popover.set_pointing_to(rect);
    popover.popup();
}

/**
 * Builds a clean, accessible Libadwaita row for a single external search provider.
 *
 * Layout (leading → trailing):
 *   1. Subtle drag handle (or aligned blank spacer when restricted)
 *   2. Native application icon
 *   3. Human-readable provider name (+ optional restriction subtitle)
 *   4. Enable/disable switch
 *
 * Accessible reordering is supported via:
 *   - Right-click, touch long-press, Menu key, or Shift+F10 context menu
 *   - Direct Alt+Up / Alt+Down keyboard shortcuts when the row is focused
 *   - Native GTK4 drag-and-drop (disabled for restricted providers)
 *
 * Strictly GTK4/GDK4/Libadwaita/Gio — never imports GNOME Shell runtime modules.
 */
export function createProviderRow({
    provider,
    index,
    upTarget = null,
    downTarget = null,
    interactive = true,
    onToggle,
    onMove,
    onDropReorder,
    gettext: _,
}) {
    const cleanups = [];
    const subtitle = getRestrictionSubtitle(provider.restrictionReason, _);
    const isRestricted = provider.gnomeAllowed === false;
    const canReorder = Boolean(interactive && !isRestricted);

    const row = new Adw.ActionRow({
        title: provider.name,
        subtitle,
        use_markup: false,
        activatable: false,
        sensitive: !isRestricted,
        focusable: canReorder,
    });

    if (canReorder) {
        row.update_property(
            [Gtk.AccessibleProperty.DESCRIPTION],
            [_('Press Alt+Up or Alt+Down, or open the context menu to reorder.')],
        );
    }

    // Keep handle/spacer column width identical across movable and restricted rows
    // so application icons and titles align cleanly.
    if (canReorder) {
        row.add_prefix(new Gtk.Image({
            icon_name: 'list-drag-handle-symbolic',
            pixel_size: 16,
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        }));
    } else {
        row.add_prefix(new Gtk.Box({
            width_request: 16,
            height_request: 16,
            valign: Gtk.Align.CENTER,
        }));
    }

    row.add_prefix(provider.icon
        ? new Gtk.Image({
            gicon: provider.icon,
            pixel_size: 24,
            valign: Gtk.Align.CENTER,
        })
        : new Gtk.Image({
            icon_name: 'system-search-symbolic',
            pixel_size: 24,
            valign: Gtk.Align.CENTER,
        }));

    const toggle = new Gtk.Switch({
        active: Boolean(provider.effectiveEnabled),
        sensitive: canReorder,
        valign: Gtk.Align.CENTER,
    });
    toggle.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [provider.name],
    );

    const toggleId = toggle.connect('notify::active', () => {
        if (!canReorder)
            return;
        onToggle?.(provider.id, toggle.get_active());
    });
    cleanups.push(() => toggle.disconnect(toggleId));
    row.add_suffix(toggle);

    let popover = null;

    if (canReorder) {
        const actionGroup = new Gio.SimpleActionGroup();

        const moveUpAction = new Gio.SimpleAction({
            name: 'move-up',
            enabled: upTarget !== null,
        });
        const moveUpId = moveUpAction.connect('activate', () => {
            if (upTarget !== null)
                onMove?.(index, upTarget, {preserveFocus: true});
        });
        actionGroup.add_action(moveUpAction);

        const moveDownAction = new Gio.SimpleAction({
            name: 'move-down',
            enabled: downTarget !== null,
        });
        const moveDownId = moveDownAction.connect('activate', () => {
            if (downTarget !== null)
                onMove?.(index, downTarget, {preserveFocus: true});
        });
        actionGroup.add_action(moveDownAction);

        row.insert_action_group('provider', actionGroup);

        const menu = new Gio.Menu();
        menu.append(_('Move Up'), 'provider.move-up');
        menu.append(_('Move Down'), 'provider.move-down');

        popover = Gtk.PopoverMenu.new_from_model(menu);
        popover.set_has_arrow(false);
        popover.set_parent(row);

        const rightClick = new Gtk.GestureClick({
            button: Gdk.BUTTON_SECONDARY,
        });
        const rightClickId = rightClick.connect('pressed', (_gesture, _nPress, x, y) => {
            showContextMenuAt(popover, x, y);
        });
        row.add_controller(rightClick);

        const longPress = new Gtk.GestureLongPress();
        const longPressId = longPress.connect('pressed', (_gesture, x, y) => {
            showContextMenuAt(popover, x, y);
        });
        row.add_controller(longPress);

        const keyController = new Gtk.EventControllerKey();
        const keyId = keyController.connect('key-pressed', (_controller, keyval, _keycode, state) => {
            const mods = state & Gtk.accelerator_get_default_mod_mask();

            if (keyval === Gdk.KEY_Menu ||
                (keyval === Gdk.KEY_F10 && mods === Gdk.ModifierType.SHIFT_MASK)) {
                const width = Math.max(1, row.get_width());
                const height = Math.max(1, row.get_height());
                showContextMenuAt(popover, width / 2, height / 2);
                return true;
            }

            if (mods === Gdk.ModifierType.ALT_MASK) {
                if (keyval === Gdk.KEY_Up) {
                    if (upTarget !== null)
                        onMove?.(index, upTarget, {preserveFocus: true});
                    return true;
                }
                if (keyval === Gdk.KEY_Down) {
                    if (downTarget !== null)
                        onMove?.(index, downTarget, {preserveFocus: true});
                    return true;
                }
            }

            return false;
        });
        row.add_controller(keyController);

        const dragSource = new Gtk.DragSource({
            actions: Gdk.DragAction.MOVE,
        });
        const prepareId = dragSource.connect('prepare', () => {
            return Gdk.ContentProvider.new_for_value(provider.id);
        });
        row.add_controller(dragSource);

        const dropTarget = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE);
        const dropId = dropTarget.connect('drop', (_target, value) => {
            if (typeof value !== 'string' || !value || value === provider.id)
                return false;
            onDropReorder?.(value, provider.id);
            return true;
        });
        row.add_controller(dropTarget);

        cleanups.push(() => {
            moveUpAction.disconnect(moveUpId);
            moveDownAction.disconnect(moveDownId);
            row.insert_action_group('provider', null);
            rightClick.disconnect(rightClickId);
            longPress.disconnect(longPressId);
            keyController.disconnect(keyId);
            dragSource.disconnect(prepareId);
            dropTarget.disconnect(dropId);
            if (popover) {
                popover.popdown();
                popover.unparent();
                popover = null;
            }
        });
    }

    const cleanup = () => {
        for (const fn of cleanups)
            fn();
        cleanups.length = 0;
    };

    return {row, toggle, cleanup, popover};
}
