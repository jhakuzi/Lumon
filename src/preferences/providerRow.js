import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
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

/**
 * Builds a native Libadwaita row for a single remote search provider with
 * native icon, GNOME restriction notice, enable/disable switch, accessible
 * Move Up / Move Down buttons, and GTK4 drag-and-drop reordering.
 *
 * Strictly GTK4/GDK4/Libadwaita — never imports GNOME Shell runtime modules.
 */
export function createProviderRow({
    provider,
    index,
    count,
    interactive,
    onToggle,
    onMove,
    onDropReorder,
    gettext: _,
}) {
    const cleanups = [];
    const subtitle = getRestrictionSubtitle(provider.restrictionReason, _);

    const row = new Adw.ActionRow({
        title: provider.name,
        subtitle,
        activatable: false,
    });

    if (interactive) {
        const handle = new Gtk.Image({
            icon_name: 'list-drag-handle-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label'],
        });
        row.add_prefix(handle);
    }

    const icon = provider.icon
        ? new Gtk.Image({
            gicon: provider.icon,
            pixel_size: 24,
            valign: Gtk.Align.CENTER,
        })
        : new Gtk.Image({
            icon_name: 'system-search-symbolic',
            pixel_size: 24,
            valign: Gtk.Align.CENTER,
        });
    row.add_prefix(icon);

    if (interactive) {
        const moveBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 2,
            valign: Gtk.Align.CENTER,
        });

        const upButton = new Gtk.Button({
            icon_name: 'go-up-symbolic',
            css_classes: ['flat'],
            valign: Gtk.Align.CENTER,
            sensitive: index > 0,
            tooltip_text: _('Move Up'),
        });
        upButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [`${_('Move Up')}: ${provider.name}`],
        );

        const downButton = new Gtk.Button({
            icon_name: 'go-down-symbolic',
            css_classes: ['flat'],
            valign: Gtk.Align.CENTER,
            sensitive: index < count - 1,
            tooltip_text: _('Move Down'),
        });
        downButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [`${_('Move Down')}: ${provider.name}`],
        );

        const upId = upButton.connect('clicked', () => onMove?.(index, index - 1));
        const downId = downButton.connect('clicked', () => onMove?.(index, index + 1));
        cleanups.push(() => {
            upButton.disconnect(upId);
            downButton.disconnect(downId);
        });

        moveBox.append(upButton);
        moveBox.append(downButton);
        row.add_suffix(moveBox);
    }

    const toggle = new Gtk.Switch({
        active: Boolean(provider.effectiveEnabled),
        sensitive: interactive && Boolean(provider.gnomeAllowed),
        valign: Gtk.Align.CENTER,
    });
    toggle.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [provider.name],
    );

    const toggleId = toggle.connect('notify::active', () => {
        if (!interactive || !provider.gnomeAllowed)
            return;
        onToggle?.(provider.id, toggle.get_active());
    });
    cleanups.push(() => toggle.disconnect(toggleId));
    row.add_suffix(toggle);

    if (interactive) {
        const dragSource = new Gtk.DragSource({
            actions: Gdk.DragAction.MOVE,
        });
        const prepareId = dragSource.connect('prepare', () => {
            return Gdk.ContentProvider.new_for_value(provider.id);
        });
        cleanups.push(() => dragSource.disconnect(prepareId));
        row.add_controller(dragSource);

        const dropTarget = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.MOVE);
        const dropId = dropTarget.connect('drop', (_target, value) => {
            if (typeof value !== 'string' || !value || value === provider.id)
                return false;
            onDropReorder?.(value, provider.id);
            return true;
        });
        cleanups.push(() => dropTarget.disconnect(dropId));
        row.add_controller(dropTarget);
    }

    const cleanup = () => {
        for (const fn of cleanups)
            fn();
        cleanups.length = 0;
    };

    return {row, cleanup};
}
