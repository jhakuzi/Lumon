import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {OverlayState} from './overlayState.js';
import {ResultList} from './resultList.js';
import {executeActivation} from './search/activation.js';
import {PresentationController} from './search/presentationController.js';

const OPEN_DURATION_MS = 150;
const CLOSE_DURATION_MS = 120;
const SLIDE_OFFSET_PX = 8;

/**
 * Full-stage backdrop actor that atomically suppresses pointer/touch/scroll
 * picking across itself and all descendants once Lumon logically closes,
 * allowing the visual close fade to finish without intercepting desktop input.
 */
const LumonBackdrop = GObject.registerClass(
class LumonBackdrop extends St.Widget {
    _init() {
        super._init({
            style_class: 'lumon-backdrop',
            reactive: false,
            visible: false,
            x: 0,
            y: 0,
        });
        this._acceptInput = false;
    }

    get acceptInput() {
        return this._acceptInput;
    }

    set acceptInput(enabled) {
        const next = Boolean(enabled);
        this._acceptInput = next;
        this.set_reactive(next);
    }

    vfunc_pick(pickContext) {
        if (!this._acceptInput)
            return;

        super.vfunc_pick(pickContext);
        for (let child = this.get_first_child(); child; child = child.get_next_sibling())
            child.pick(pickContext);
    }
});

/**
 * Minimal, native St runner overlay with modal keyboard grabbing,
 * Escape/outside-click dismissal, focus restoration, dynamic search results,
 * and subtle animations.
 */
export class RunnerOverlay {
    constructor(settings, positioner, searchController = null) {
        this._settings = settings;
        this._positioner = positioner;
        this._searchController = searchController;
        this._state = new OverlayState();
        this._lastScaleFactor = 1;
        this._lastGeom = null;
        this._collapsedHeight = 0;
        this._expandDirection = 'down';
        this._activating = false;
        this._settingSignalIds = [];
        this._shellSettings = null;
        this._highContrastChangedId = 0;
        this._backdrop = null;
        this._anchorBox = null;
        this._container = null;
        this._entry = null;
        this._clearIcon = null;
        this._entryClearClickedId = 0;
        this._resultList = null;
        this._presentation = null;
        this._capturedEventId = 0;
        this._backdropKeyPressId = 0;
        this._entryKeyPressId = 0;
        this._entryActivateId = 0;
        this._entryTextChangedId = 0;
        this._stageSizeChangedId = 0;
        this._closeOnOutsideClick = true;

        try {
            const initialMaxVisible = this._settings
                ? this._settings.get_int('max-visible-results')
                : 5;
            const initialShowDescriptions = this._settings
                ? this._settings.get_boolean('show-result-descriptions')
                : true;
            this._closeOnOutsideClick = this._settings
                ? this._settings.get_boolean('close-on-outside-click')
                : true;

            this._backdrop = new LumonBackdrop();

            // St.Bin uses Clutter.BinLayout, which aligns its *child* (_container)
            // using the child's x_expand/y_expand/x_align/y_align properties.
            // Leave clip_to_allocation off on both _anchorBox and _container so the
            // container's rounded box-shadow is never clipped.
            this._anchorBox = new St.Bin({
                reactive: false,
            });

            this._container = new St.BoxLayout({
                style_class: 'search-section-content lumon-container',
                orientation: Clutter.Orientation.VERTICAL,
                reactive: false,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.START,
            });

            this._shellSettings = St.Settings.get();
            this._highContrastChangedId = this._shellSettings.connect(
                'notify::high-contrast',
                () => this._syncTheme(),
            );
            this._syncTheme();
            this._syncShape();

            this._entry = new St.Entry({
                style_class: 'search-entry lumon-search-entry',
                hint_text: 'Search…',
                can_focus: true,
                track_hover: true,
                x_expand: true,
                primary_icon: new St.Icon({
                    icon_name: 'edit-find-symbolic',
                    style_class: 'search-entry-icon',
                }),
            });

            this._clearIcon = new St.Icon({
                icon_name: 'edit-clear-symbolic',
                style_class: 'search-entry-icon',
                accessible_name: 'Clear search',
            });
            this._entryClearClickedId = this._entry.connect('secondary-icon-clicked', () => {
                if (!this.isOpen)
                    return;
                this._entry.set_text('');
                this._entry.grab_key_focus();
            });

            this._resultList = new ResultList({
                onActivate: item => this._activateResult(item),
                maxVisibleResults: initialMaxVisible,
                showDescriptions: initialShowDescriptions,
            });

            this._presentation = new PresentationController({
                maxVisibleRows: initialMaxVisible,
                onPresent: snapshot => this._applyPresentation(snapshot),
            });

            if (this._settings) {
                this._settingSignalIds.push(
                    this._settings.connect('changed::theme', () => this._syncTheme()),
                    this._settings.connect('changed::search-field-shape', () => this._syncShape()),
                    this._settings.connect('changed::outer-corner-style', () => this._syncShape()),
                    this._settings.connect('changed::max-visible-results', () => {
                        const value = this._settings.get_int('max-visible-results');
                        this._presentation?.setMaxVisibleRows(value);
                        this._resultList?.setMaxVisibleResults(value);
                        if (this.isOpen) {
                            this._updateResultListHeight({animate: false});
                            this._resultList?.ensureSelectedVisibleWithoutReveal();
                        }
                    }),
                    this._settings.connect('changed::show-result-descriptions', () => {
                        const value = this._settings.get_boolean('show-result-descriptions');
                        this._resultList?.setShowDescriptions(value);
                        if (this.isOpen) {
                            this._updateResultListHeight({animate: false});
                            this._resultList?.ensureSelectedVisibleWithoutReveal();
                        }
                    }),
                    this._settings.connect('changed::close-on-outside-click', () => {
                        this._closeOnOutsideClick =
                            this._settings.get_boolean('close-on-outside-click');
                    }),
                );
            }

            this._container.add_child(this._entry);
            this._container.add_child(this._resultList.actor);
            this._anchorBox.set_child(this._container);
            this._backdrop.add_child(this._anchorBox);
            Main.uiGroup.add_child(this._backdrop);

            this._capturedEventId = this._backdrop.connect(
                'captured-event',
                (_actor, event) => this._onCapturedEvent(event),
            );

            this._backdropKeyPressId = this._backdrop.connect(
                'key-press-event',
                (_actor, event) => this._onKeyPressEvent(event),
            );

            this._entryKeyPressId = this._entry.clutter_text.connect(
                'key-press-event',
                (_actor, event) => this._onKeyPressEvent(event),
            );

            // St.Entry's internal Clutter.Text handles Return/KP_Enter/ISO_Enter
            // via Clutter.KeyController before key-press-event handlers run,
            // emitting 'activate' and stopping propagation. Connect natively here
            // (matching GNOME Shell's own searchController.js) so Enter activation
            // works reliably while preserving IME composition and text editing.
            this._entryActivateId = this._entry.clutter_text.connect(
                'activate',
                () => this._activateSelectedResult(),
            );

            this._entryTextChangedId = this._entry.clutter_text.connect(
                'text-changed',
                () => {
                    const text = this._entry.get_text();
                    const icon = text.length > 0 ? this._clearIcon : null;
                    if (this._entry.get_secondary_icon() !== icon)
                        this._entry.set_secondary_icon(icon);
                    if (this.isOpen)
                        this._searchController?.search(text);
                },
            );

            this._stageSizeChangedId = global.stage.connect(
                'notify::size',
                () => this.reposition(),
            );
        } catch (e) {
            this.destroy();
            throw e;
        }
    }

    get isOpen() {
        return this._state ? this._state.isOpen : false;
    }

    _syncTheme() {
        const useYaru = this._settings?.get_string('theme') === 'yaru-dark' &&
            !this._shellSettings?.high_contrast;

        if (useYaru)
            this._container?.add_style_class_name('lumon-theme-yaru-dark');
        else
            this._container?.remove_style_class_name('lumon-theme-yaru-dark');
    }

    _syncShape() {
        const roundedField = this._settings?.get_string('search-field-shape') === 'rounded';
        const softCorners = this._settings?.get_string('outer-corner-style') === 'soft';
        for (const [name, enabled] of [
            ['lumon-entry-rounded', roundedField],
            ['lumon-corners-soft', softCorners],
        ]) {
            if (enabled)
                this._container?.add_style_class_name(name);
            else
                this._container?.remove_style_class_name(name);
        }
    }

    _setInteractive(enabled) {
        const next = Boolean(enabled);
        if (this._backdrop)
            this._backdrop.acceptInput = next;
        if (this._container)
            this._container.set_reactive(next);
    }

    _onCapturedEvent(event) {
        if (!this.isOpen)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            const source = global.stage.get_event_actor?.(event) ?? event.get_source?.() ?? null;
            if (!source || !this._container.contains(source)) {
                const handled = this._state.handleOutsidePointer({
                    closeOnOutsideClick: this._closeOnOutsideClick,
                    onClose: () => this.close(),
                    onRefocusEntry: () => this._entry?.grab_key_focus(),
                });
                return handled ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _onKeyPressEvent(event) {
        if (!this.isOpen)
            return Clutter.EVENT_PROPAGATE;

        const keySymbol = event.get_key_symbol();

        if (keySymbol === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }

        if (keySymbol === Clutter.KEY_Down) {
            if (this._resultList?.hasResults) {
                this._resultList.selectNext();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (keySymbol === Clutter.KEY_Up) {
            if (this._resultList?.hasResults) {
                this._resultList.selectPrevious();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (keySymbol === Clutter.KEY_Return ||
            keySymbol === Clutter.KEY_KP_Enter ||
            keySymbol === Clutter.KEY_ISO_Enter) {
            this._activateSelectedResult();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _activateSelectedResult() {
        if (!this.isOpen || !this._resultList)
            return false;

        const selected = this._resultList.getSelectedItem();
        return selected ? this._activateResult(selected) : false;
    }

    _activateResult(item) {
        return executeActivation({
            item,
            isOpen: this.isOpen,
            isActivating: this._activating,
            expectedQuerySeq: this._searchController
                ? this._searchController.currentQuerySeq
                : null,
            onBeforeClose: () => {
                this._activating = true;
            },
            // Release Lumon's modal grab and close before activating the target so
            // focus/confirmation dialogs work natively and input is never blocked.
            onClose: () => this.close(true),
            onAfterActivate: () => {
                this._activating = false;
            },
            onError: e => {
                console.error(`[Lumon] Failed to activate result from "${item?.providerId}": ${e}`);
            },
        });
    }

    setSearchResults(payload) {
        if (!this.isOpen || !this._presentation)
            return;

        if (Array.isArray(payload)) {
            this._presentation.onSearchUpdate({
                query: this._entry?.get_text() ?? '',
                querySeq: this._searchController ? this._searchController.currentQuerySeq : 0,
                items: payload,
                isNewQuery: false,
                isPending: false,
            });
            return;
        }

        this._presentation.onSearchUpdate(payload);
    }

    clearSearchResults() {
        this._presentation?.onCleared();
    }

    onProvidersChanged(providers, meta = {}) {
        const ids = Array.isArray(providers) ? providers.map(p => p.id) : [];
        this._presentation?.onProvidersChanged(ids, {
            isRequerying: Boolean(meta?.needsRequery),
        });
    }

    _applyPresentation(snapshot) {
        if (!this._resultList)
            return;

        this._resultList.setPresentation(snapshot);
        if (snapshot.mode !== 'idle')
            this._updateResultListHeight({animate: true});
    }

    _disconnectGrabRevoked(grab, revokedId) {
        if (revokedId && typeof grab?.disconnect === 'function')
            grab.disconnect(revokedId);
    }

    _popModalGrab(grab) {
        try {
            Main.popModal(grab);
        } catch (e) {
            console.warn(`[Lumon] Failed to release modal grab: ${e}`);
        }
    }

    _getContainerChrome(width) {
        let node = null;
        if (this._container) {
            try {
                node = this._container.get_stage()
                    ? this._container.get_theme_node()
                    : this._container.peek_theme_node();
            } catch {
                node = this._container.peek_theme_node?.() ?? null;
            }
        }
        const horizPad = node ? node.get_horizontal_padding() : 0;
        const vertPad = node ? node.get_vertical_padding() : 0;
        const horizBorder = node
            ? node.get_border_width(St.Side.LEFT) + node.get_border_width(St.Side.RIGHT)
            : 0;
        const vertBorder = node
            ? node.get_border_width(St.Side.TOP) + node.get_border_width(St.Side.BOTTOM)
            : 0;

        return {
            innerWidth: Math.max(0, width - horizPad - horizBorder),
            vertChrome: vertPad + vertBorder,
        };
    }

    _measureCollapsedHeight(width) {
        if (!this._container || !this._entry)
            return 0;

        if (!this._resultList?.isVisible) {
            const [, natHeight] = this._container.get_preferred_height(width);
            this._collapsedHeight = natHeight;
            return natHeight;
        }

        const {innerWidth, vertChrome} = this._getContainerChrome(width);
        const [, entryHeight] = this._entry.get_preferred_height(innerWidth);
        const measured = entryHeight + vertChrome;
        if (measured > 0)
            this._collapsedHeight = measured;
        return this._collapsedHeight;
    }

    _updateResultListHeight({animate = true} = {}) {
        if (!this._resultList || !this._lastGeom)
            return;

        const {innerWidth} = this._getContainerChrome(this._lastGeom.width);
        const collapsedHeight = this._measureCollapsedHeight(this._lastGeom.width);

        // Top spacing lives as padding inside .lumon-results-container so
        // animated height transitions expand/collapse smoothly from 0px.
        const availableForResults = Math.max(
            0,
            this._lastGeom.maxHeight - collapsedHeight,
        );

        this._resultList.updateMaxHeight(innerWidth, availableForResults, {animate});
    }

    _syncExpandDirection(direction) {
        const next = direction === 'up' ? 'up' : 'down';
        if (this._expandDirection === next &&
            this._resultList?.expandDirection === next) {
            return;
        }

        this._expandDirection = next;
        if (this._container) {
            this._container.y_align = next === 'up'
                ? Clutter.ActorAlign.END
                : Clutter.ActorAlign.START;
        }

        if (this._container && this._entry && this._resultList?.actor) {
            const first = next === 'up' ? this._resultList.actor : this._entry;
            const second = next === 'up' ? this._entry : this._resultList.actor;
            if (this._container.get_child_at_index(0) !== first)
                this._container.set_child_at_index(first, 0);
            if (this._container.get_child_at_index(1) !== second)
                this._container.set_child_at_index(second, 1);
        }

        this._resultList?.setExpandDirection(next);
    }

    _applyLayout() {
        const initialGeom = this._positioner.computeGeometry(0);
        if (!initialGeom)
            return null;

        this._syncExpandDirection(initialGeom.expandDirection);
        this._backdrop.set_size(global.stage.width, global.stage.height);
        this._container.set_width(initialGeom.width);

        // Anchor vertically using the compact search-entry-only height so the
        // entry stays fixed while results expand downward or upward.
        const collapsedHeight = this._measureCollapsedHeight(initialGeom.width);
        const geom = this._positioner.computeGeometry(collapsedHeight) ?? initialGeom;

        this._syncExpandDirection(geom.expandDirection);
        this._anchorBox.set_position(geom.x, geom.anchorBoxY);
        this._anchorBox.set_size(geom.width, geom.maxHeight);
        this._container.set_width(geom.width);
        this._lastScaleFactor = geom.scaleFactor;
        this._lastGeom = geom;

        this._updateResultListHeight({animate: false});
        if (this._resultList?.hasResults)
            this._resultList.ensureSelectedVisibleWithoutReveal();

        return geom;
    }

    _finishHide() {
        this._presentation?.reset();
        this._resultList?.clear({animate: false});
        this._entry?.set_text('');
        this._container?.set_opacity(255);
        this._container?.set_translation(0, 0, 0);
        this._backdrop?.hide();
    }

    open() {
        if (!this._backdrop || !this._container || !this._entry)
            return false;

        return this._state.open({
            onReset: () => {
                this._activating = false;
                this._container.remove_all_transitions();
                this._searchController?.cancel();
                this._presentation?.reset();
                this._resultList?.clear({animate: false});
                this._entry.set_text('');
            },
            onSetInteractive: enabled => this._setInteractive(enabled),
            onPrepareLayout: () => {
                this._positioner.lockCurrentMonitor?.();
                const previewGeom = this._positioner.computeGeometry(0);
                if (!previewGeom)
                    return null;

                this._backdrop.set_size(global.stage.width, global.stage.height);
                this._backdrop.show();
                Main.uiGroup.set_child_above_sibling(this._backdrop, null);

                return this._applyLayout();
            },
            onAcquireGrab: () => {
                try {
                    return Main.pushModal(this._backdrop, {
                        actionMode: Shell.ActionMode.POPUP,
                    });
                } catch (e) {
                    console.error(`[Lumon] Failed to acquire modal grab: ${e}`);
                    return null;
                }
            },
            onReleaseGrab: grab => this._popModalGrab(grab),
            onBindRevoked: (grab, shouldClose) => {
                if (typeof grab.connect !== 'function')
                    return 0;
                return grab.connect('notify::revoked', () => {
                    if (shouldClose())
                        this.close(true);
                });
            },
            onFocusEntry: () => {
                this._entry.grab_key_focus();
            },
            onStartOpenAnim: geom => {
                const slideSign = geom.expandDirection === 'up' ? 1 : -1;
                const slideOffset = Math.round(SLIDE_OFFSET_PX * geom.scaleFactor) * slideSign;
                if (St.Settings.get().enable_animations) {
                    this._container.set_opacity(0);
                    this._container.set_translation(0, slideOffset, 0);
                    this._container.ease({
                        opacity: 255,
                        translation_y: 0,
                        duration: OPEN_DURATION_MS,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                } else {
                    this._container.set_opacity(255);
                    this._container.set_translation(0, 0, 0);
                }
            },
            onAbort: () => {
                this._backdrop?.hide();
                this._positioner?.clearMonitorLock?.();
            },
        });
    }

    close(immediate = false) {
        this._state.close({
            immediate,
            animateEnabled: Boolean(this._container && this._backdrop && St.Settings.get().enable_animations),
            onSetInteractive: enabled => this._setInteractive(enabled),
            onClearMonitorLock: () => this._positioner?.clearMonitorLock?.(),
            onCancelSearch: () => this._searchController?.cancel(),
            onDisconnectRevoked: (grab, id) => this._disconnectGrabRevoked(grab, id),
            onReleaseGrab: grab => this._popModalGrab(grab),
            onImmediateFinish: () => {
                this._container?.remove_all_transitions();
                this._finishHide();
            },
            onStartCloseAnim: onComplete => {
                this._container.remove_all_transitions();
                // Preserve visible content during the close fade/slide while
                // LumonBackdrop.vfunc_pick already passes all input through.
                const slideSign = this._expandDirection === 'up' ? 1 : -1;
                const slideOffset = Math.round(SLIDE_OFFSET_PX * this._lastScaleFactor) * slideSign;
                this._container.ease({
                    opacity: 0,
                    translation_y: slideOffset,
                    duration: CLOSE_DURATION_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete,
                });
            },
            onCompleteCloseAnim: () => {
                if (!this._backdrop || !this._container)
                    return;
                this._finishHide();
            },
        });
    }

    reposition() {
        if (!this.isOpen)
            return;

        if (this._container) {
            this._container.remove_all_transitions();
            this._container.set_opacity(255);
            this._container.set_translation(0, 0, 0);
        }

        this._applyLayout();
    }

    destroy() {
        const safe = (label, fn) => {
            try {
                fn();
            } catch (e) {
                console.warn(`[Lumon] Failed to clean up overlay ${label}: ${e}`);
            }
        };

        safe('close', () => this.close(true));
        safe('grab release', () => this._state.releaseGrab({
            onDisconnectRevoked: (grab, id) => this._disconnectGrabRevoked(grab, id),
            onReleaseGrab: grab => this._popModalGrab(grab),
        }));

        const backdrop = this._backdrop;
        const capturedEventId = this._capturedEventId;
        this._capturedEventId = 0;
        if (capturedEventId && backdrop)
            safe('captured-event listener', () => backdrop.disconnect(capturedEventId));

        const backdropKeyPressId = this._backdropKeyPressId;
        this._backdropKeyPressId = 0;
        if (backdropKeyPressId && backdrop)
            safe('backdrop key-press listener', () => backdrop.disconnect(backdropKeyPressId));

        const entry = this._entry;
        const entryKeyPressId = this._entryKeyPressId;
        this._entryKeyPressId = 0;
        if (entryKeyPressId && entry)
            safe('entry key-press listener', () => entry.clutter_text.disconnect(entryKeyPressId));

        const entryActivateId = this._entryActivateId;
        this._entryActivateId = 0;
        if (entryActivateId && entry)
            safe('entry activate listener', () => entry.clutter_text.disconnect(entryActivateId));

        const entryTextChangedId = this._entryTextChangedId;
        this._entryTextChangedId = 0;
        if (entryTextChangedId && entry)
            safe('entry text-changed listener', () => entry.clutter_text.disconnect(entryTextChangedId));

        const entryClearClickedId = this._entryClearClickedId;
        this._entryClearClickedId = 0;
        if (entryClearClickedId && entry)
            safe('entry clear listener', () => entry.disconnect(entryClearClickedId));
        const clearIcon = this._clearIcon;
        this._clearIcon = null;
        if (clearIcon) {
            if (entry)
                safe('detach clear icon', () => entry.set_secondary_icon(null));
            safe('clear icon destruction', () => clearIcon.destroy());
        }

        const stageSizeChangedId = this._stageSizeChangedId;
        this._stageSizeChangedId = 0;
        if (stageSizeChangedId)
            safe('stage notify::size listener', () => global.stage.disconnect(stageSizeChangedId));

        const settingSignalIds = this._settingSignalIds;
        this._settingSignalIds = [];
        const settings = this._settings;
        if (settings) {
            for (const id of settingSignalIds)
                safe('setting listener', () => settings.disconnect(id));
        }

        const shellSettings = this._shellSettings;
        const highContrastChangedId = this._highContrastChangedId;
        this._shellSettings = null;
        this._highContrastChangedId = 0;
        if (shellSettings && highContrastChangedId)
            safe('high contrast listener', () => shellSettings.disconnect(highContrastChangedId));

        safe('disable input picking', () => this._setInteractive(false));

        const presentation = this._presentation;
        this._presentation = null;
        if (presentation)
            safe('presentation controller', () => presentation.destroy());

        const resultList = this._resultList;
        this._resultList = null;
        if (resultList)
            safe('result list', () => resultList.destroy());

        const container = this._container;
        if (container)
            safe('container transitions', () => container.remove_all_transitions());

        this._backdrop = null;
        if (backdrop)
            safe('backdrop destroy', () => backdrop.destroy());

        this._container = null;
        this._anchorBox = null;
        this._entry = null;
        this._searchController = null;
        this._positioner = null;
        this._settings = null;
        this._lastGeom = null;
    }
}
