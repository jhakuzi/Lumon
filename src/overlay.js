import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ResultList} from './resultList.js';
import {executeActivation} from './search/activation.js';
import {PresentationController} from './search/presentationController.js';

const OPEN_DURATION_MS = 150;
const CLOSE_DURATION_MS = 120;
const SLIDE_OFFSET_PX = 8;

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
        this._isOpen = false;
        this._grab = null;
        this._grabRevokedId = 0;
        this._previousFocus = null;
        this._previousFocusDestroyId = 0;
        this._lastScaleFactor = 1;
        this._lastGeom = null;
        this._collapsedHeight = 0;
        this._expandDirection = 'down';
        this._openSeq = 0;
        this._activating = false;
        this._settingSignalIds = [];
        this._backdrop = null;
        this._anchorBox = null;
        this._container = null;
        this._entry = null;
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

            this._backdrop = new St.Widget({
                style_class: 'lumon-backdrop',
                reactive: true,
                visible: false,
                x: 0,
                y: 0,
            });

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
                reactive: true,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.START,
            });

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
                    this._settings.connect('changed::max-visible-results', () => {
                        const value = this._settings.get_int('max-visible-results');
                        this._presentation?.setMaxVisibleRows(value);
                        this._resultList?.setMaxVisibleResults(value);
                        if (this._isOpen) {
                            this._updateResultListHeight({animate: false});
                            this._resultList?.ensureSelectedVisibleWithoutReveal();
                        }
                    }),
                    this._settings.connect('changed::show-result-descriptions', () => {
                        const value = this._settings.get_boolean('show-result-descriptions');
                        this._resultList?.setShowDescriptions(value);
                        if (this._isOpen) {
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
                    if (this._isOpen)
                        this._searchController?.search(this._entry.get_text());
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
        return this._isOpen;
    }

    _onCapturedEvent(event) {
        if (!this._isOpen)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            const source = event.get_source();
            if (!source || !this._container.contains(source)) {
                if (this._closeOnOutsideClick)
                    this.close();
                else
                    this._entry?.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _onKeyPressEvent(event) {
        if (!this._isOpen)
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
        if (!this._isOpen || !this._resultList)
            return false;

        const selected = this._resultList.getSelectedItem();
        return selected ? this._activateResult(selected) : false;
    }

    _activateResult(item) {
        return executeActivation({
            item,
            isOpen: this._isOpen,
            isActivating: this._activating,
            expectedQuerySeq: this._searchController
                ? this._searchController.currentQuerySeq
                : null,
            onBeforeClose: () => {
                this._activating = true;
            },
            // Release Lumon's modal grab and close before activating the target so
            // focus/confirmation dialogs work natively and input is never blocked.
            onClose: () => this.close(true, false),
            onAfterActivate: () => {
                this._activating = false;
            },
            onError: e => {
                console.error(`[Lumon] Failed to activate result from "${item?.providerId}": ${e}`);
            },
        });
    }

    setSearchResults(payload) {
        if (!this._isOpen || !this._presentation)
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

    onProvidersChanged(providers) {
        const ids = Array.isArray(providers) ? providers.map(p => p.id) : [];
        this._presentation?.onProvidersChanged(ids);
    }

    _applyPresentation(snapshot) {
        if (!this._resultList)
            return;

        this._resultList.setPresentation(snapshot);
        if (snapshot.mode !== 'idle')
            this._updateResultListHeight({animate: true});
    }

    _savePreviousFocus() {
        this._clearPreviousFocus();

        const focus = global.stage.get_key_focus();
        if (!focus || focus === global.stage || this._backdrop.contains(focus))
            return;

        this._previousFocus = focus;
        this._previousFocusDestroyId = focus.connect('destroy', () => {
            this._previousFocus = null;
            this._previousFocusDestroyId = 0;
        });
    }

    _clearPreviousFocus() {
        if (this._previousFocus && this._previousFocusDestroyId) {
            this._previousFocus.disconnect(this._previousFocusDestroyId);
            this._previousFocusDestroyId = 0;
        }
        this._previousFocus = null;
    }

    _isGrabValid(grab) {
        if (!grab)
            return false;

        if (typeof grab.is_revoked === 'function' && grab.is_revoked())
            return false;

        return true;
    }

    _releaseGrab() {
        const grab = this._grab;
        this._grab = null;

        if (!grab)
            return {released: false, wasRevoked: false};

        if (this._grabRevokedId && typeof grab.disconnect === 'function') {
            grab.disconnect(this._grabRevokedId);
            this._grabRevokedId = 0;
        }

        const wasRevoked = typeof grab.is_revoked === 'function' && grab.is_revoked();

        try {
            Main.popModal(grab);
        } catch (e) {
            console.warn(`[Lumon] Failed to release modal grab: ${e}`);
        }

        return {released: true, wasRevoked};
    }

    _getContainerChrome(width) {
        const node = this._container?.peek_theme_node();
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

    open() {
        if (this._isOpen)
            return true;

        if (!this._backdrop || !this._container || !this._entry)
            return false;

        // Invalidate any unfinished close callback and clear stale content
        // before showing the overlay so reopening never flashes old results.
        this._openSeq++;
        this._activating = false;
        this._container.remove_all_transitions();
        this._searchController?.cancel();
        this._presentation?.reset();
        this._resultList?.clear({animate: false});
        this._entry.set_text('');

        this._positioner.lockCurrentMonitor?.();
        const previewGeom = this._positioner.computeGeometry(0);
        if (!previewGeom) {
            this._positioner.clearMonitorLock?.();
            return false;
        }

        this._savePreviousFocus();

        this._backdrop.set_size(global.stage.width, global.stage.height);
        this._backdrop.show();
        Main.uiGroup.set_child_above_sibling(this._backdrop, null);

        const geom = this._applyLayout();
        if (!geom) {
            this._backdrop.hide();
            this._clearPreviousFocus();
            this._positioner.clearMonitorLock?.();
            return false;
        }

        let grab = null;
        try {
            grab = Main.pushModal(this._backdrop, {
                actionMode: Shell.ActionMode.POPUP,
            });
        } catch (e) {
            console.error(`[Lumon] Failed to acquire modal grab: ${e}`);
        }

        if (!this._isGrabValid(grab)) {
            if (grab) {
                try {
                    Main.popModal(grab);
                } catch (e) {
                    console.warn(`[Lumon] Failed to release invalid modal grab: ${e}`);
                }
            }
            this._backdrop.hide();
            this._clearPreviousFocus();
            this._positioner.clearMonitorLock?.();
            return false;
        }

        this._grab = grab;
        if (typeof grab.connect === 'function') {
            this._grabRevokedId = grab.connect('notify::revoked', () => {
                if (this._grab === grab && grab.is_revoked())
                    this.close(true);
            });
        }
        this._isOpen = true;

        this._entry.grab_key_focus();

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

        return true;
    }

    close(immediate = false, restoreFocus = true) {
        if (!this._isOpen) {
            this._positioner?.clearMonitorLock?.();
            if (immediate && this._backdrop) {
                this._openSeq++;
                this._container?.remove_all_transitions();
                this._presentation?.reset();
                this._resultList?.clear({animate: false});
                this._entry?.set_text('');
                this._container?.set_opacity(255);
                this._container?.set_translation(0, 0, 0);
                this._backdrop.hide();
            }
            return;
        }

        const closeSeq = ++this._openSeq;
        this._isOpen = false;
        this._positioner?.clearMonitorLock?.();

        this._searchController?.cancel();

        const {wasRevoked} = this._releaseGrab();

        const previousFocus = this._previousFocus;
        this._clearPreviousFocus();
        if (restoreFocus && !wasRevoked && previousFocus &&
            previousFocus !== global.stage && previousFocus.mapped) {
            previousFocus.grab_key_focus();
        }

        if (!this._container || !this._backdrop) {
            this._presentation?.reset();
            this._resultList?.clear({animate: false});
            this._entry?.set_text('');
            return;
        }

        this._container.remove_all_transitions();

        if (immediate || !St.Settings.get().enable_animations) {
            this._presentation?.reset();
            this._resultList?.clear({animate: false});
            this._entry?.set_text('');
            this._container.set_opacity(255);
            this._container.set_translation(0, 0, 0);
            this._backdrop.hide();
            return;
        }

        // Preserve visible content during the close fade/slide and clear it
        // once the animation finishes (guarded against rapid reopening).
        const slideSign = this._expandDirection === 'up' ? 1 : -1;
        const slideOffset = Math.round(SLIDE_OFFSET_PX * this._lastScaleFactor) * slideSign;
        this._container.ease({
            opacity: 0,
            translation_y: slideOffset,
            duration: CLOSE_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._isOpen || closeSeq !== this._openSeq ||
                    !this._backdrop || !this._container) {
                    return;
                }

                this._backdrop.hide();
                this._presentation?.reset();
                this._resultList?.clear({animate: false});
                this._entry?.set_text('');
                this._container.set_opacity(255);
                this._container.set_translation(0, 0, 0);
            },
        });
    }

    toggle() {
        if (this._isOpen)
            this.close();
        else
            this.open();
    }

    reposition() {
        if (!this._isOpen)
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
        safe('grab release', () => this._releaseGrab());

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

        safe('previous focus', () => this._clearPreviousFocus());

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
