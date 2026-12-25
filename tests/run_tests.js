import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    findShortcutConflict,
    matchesDefaultShortcut,
    normalizeAccelerator,
    validateShortcutInput,
} from '../src/preferences/shortcutUtils.js';
import {executeActivation} from '../src/search/activation.js';
import {PresentationController} from '../src/search/presentationController.js';
import {
    SCROLLBAR_INACTIVITY_MS,
    ScrollbarVisibilityController,
} from '../src/search/scrollbarController.js';
import {
    ANCHORS,
    BASE_MARGIN_PX,
    DEFAULT_ANCHOR,
    MIN_USABLE_RESULTS_PX,
    POSITION_SETTING_KEYS,
    computeAnchorGeometry,
    formatMonitorLabel,
    getAnchorAxes,
    getExpansionDirection,
    isPositionDefault,
    mapMonitorConnectors,
    normalizeAnchor,
    resetPositionSettings,
    resolveTargetMonitor,
    runBatchedSettings,
} from '../src/positionMath.js';
import {
    DEFAULT_MAX_VISIBLE_RESULTS,
    checkPointerMoved,
    clampVisibleResults,
    computeDefaultScrollValue,
    computeNextLogicalIndex,
    computeScrollTarget,
    computeViewportHeight,
} from '../src/search/viewportMath.js';
import {
    dedupeItemsByKey,
    makeResultKey,
    planReconciliation,
    resolveSelection,
} from '../src/search/reconciler.js';
import {
    APPROVED_EASTER_EGG,
    LUMON_ICON_NAME,
    buildAboutComments,
} from '../src/preferences/aboutDialog.js';
import {
    DEFAULT_MAX_RESULTS_PER_PROVIDER,
    clampMaxResultsPerProvider,
    computeReorderTarget,
    reorderProviderList,
    resetAllLumonSettings,
    resolveRemoteProviderPlan,
    toggleDisabledProvider,
} from '../src/search/providerConfig.js';
import {PREFIX_LIST, parseSearchQuery} from '../src/search/queryParser.js';
import {
    ParentalControlsClient,
    discoverRemoteProviders,
    getCurrentUid,
    scanRemoteProviders,
} from '../src/preferences/providerDiscovery.js';
import {buildLaunchPanelParams} from '../src/preferences/searchPage.js';
import {ExtensionLifecycle} from '../src/lifecycle.js';
import {OverlayState} from '../src/overlayState.js';
import {SearchController} from '../src/search/searchController.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b)
        throw new Error(`${message}\n  expected: ${b}\n  actual:   ${a}`);
}

function delay(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function makeFakeClock() {
    let nowMs = 0;
    let nextId = 1;
    const timers = new Map();

    return {
        now: () => nowMs,
        scheduleTimeout: (delayMs, cb) => {
            const id = nextId++;
            timers.set(id, {at: nowMs + delayMs, cb});
            return id;
        },
        clearTimeout: id => {
            timers.delete(id);
        },
        advanceBy(ms) {
            const target = nowMs + ms;
            while (true) {
                let earliestId = null;
                let earliest = null;
                for (const [id, entry] of timers.entries()) {
                    if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
                        earliestId = id;
                        earliest = entry;
                    }
                }
                if (!earliest)
                    break;
                timers.delete(earliestId);
                nowMs = earliest.at;
                earliest.cb();
            }
            nowMs = target;
        },
        pendingCount: () => timers.size,
    };
}

function makeItem(providerId, id, name = id) {
    return {
        key: makeResultKey(providerId, id),
        providerId,
        id,
        name,
    };
}

async function runTest(name, fn) {
    try {
        await fn();
        passed++;
        print(`PASS: ${name}`);
    } catch (e) {
        failed++;
        printerr(`FAIL: ${name}\n  ${e.stack ?? e}`);
    }
}

async function main() {
    await runTest('makeResultKey is collision-safe across separator characters', () => {
        const a = makeResultKey('a:b', 'c');
        const b = makeResultKey('a', 'b:c');
        assert(a !== b, 'keys with colon boundaries must not collide');
        assertEqual(a, makeResultKey('a:b', 'c'), 'keys must be deterministic');
    });

    await runTest('dedupeItemsByKey preserves first occurrence and attaches keys', () => {
        const deduped = dedupeItemsByKey([
            {providerId: 'apps', id: 'firefox.desktop', name: 'Firefox'},
            {providerId: 'apps', id: 'firefox.desktop', name: 'Firefox Duplicate'},
            {providerId: 'settings', id: 'firefox.desktop', name: 'Settings Entry'},
        ]);
        assertEqual(deduped.length, 2, 'duplicate (providerId, id) should be dropped');
        assertEqual(deduped[0].name, 'Firefox', 'first occurrence should be preserved');
        assertEqual(deduped[1].providerId, 'settings', 'same id from another provider must survive');
    });

    await runTest('reconciliation preserves Firefox key across f -> fi -> fir -> fi -> f', () => {
        const firefox = makeResultKey('applications', 'org.mozilla.firefox.desktop');
        const files = makeResultKey('applications', 'org.gnome.Nautilus.desktop');
        const figma = makeResultKey('applications', 'figma.desktop');
        const fiji = makeResultKey('applications', 'fiji.desktop');

        const sequence = [
            [firefox, files, figma, fiji],
            [firefox, files, figma],
            [firefox],
            [firefox, files, figma],
            [firefox, files, figma, fiji],
        ];

        let prevKeys = [];
        for (const nextKeys of sequence) {
            const plan = planReconciliation(prevKeys, nextKeys);
            if (prevKeys.length > 0) {
                assert(plan.toReuse.includes(firefox), 'Firefox key must always be reused');
                assert(!plan.toRemove.includes(firefox), 'Firefox key must never be removed');
                assert(!plan.toCreate.includes(firefox), 'Firefox key must never be recreated');
            }
            prevKeys = nextKeys;
        }
    });

    await runTest('resolveSelection preserves manual selection across progressive updates', () => {
        const app1 = makeItem('applications', 'a.desktop');
        const app2 = makeItem('applications', 'b.desktop');
        const remote0 = makeItem('settings', 'bluetooth');

        const initial = resolveSelection({
            items: [app1, app2],
            currentSelectedKey: null,
            manualSelection: false,
            lastSelectedIndex: -1,
            isNewQuery: true,
        });
        assertEqual(initial.selectedKey, app1.key, 'new query selects index 0');

        // User manually moves to app2, then a remote item arrives.
        const afterRemote = resolveSelection({
            items: [remote0, app1, app2],
            currentSelectedKey: app2.key,
            manualSelection: true,
            lastSelectedIndex: 1,
            isNewQuery: false,
        });
        assertEqual(afterRemote.selectedKey, app2.key, 'manual selection must survive remote insert');
        assertEqual(afterRemote.selectedIndex, 2, 'manual selection index must track moved item');

        // Selected item disappears -> nearest fallback index.
        const afterDisappear = resolveSelection({
            items: [remote0, app1],
            currentSelectedKey: app2.key,
            manualSelection: true,
            lastSelectedIndex: 2,
            isNewQuery: false,
        });
        assertEqual(afterDisappear.selectedIndex, 1, 'fallback should clamp to nearest index');

        // New query resets manual selection back to index 0.
        const nextQuery = resolveSelection({
            items: [app1, app2],
            currentSelectedKey: app2.key,
            manualSelection: true,
            lastSelectedIndex: 1,
            isNewQuery: true,
        });
        assertEqual(nextQuery.selectedIndex, 0, 'new query must reset to highest-ranked item');
        assertEqual(nextQuery.manualSelection, false, 'new query resets manual flag');
    });

    await runTest('SearchController publishes local results before delayed remote providers', async () => {
        const events = [];
        const local = {
            id: 'applications',
            isRemote: false,
            async search(terms) {
                return {ids: ['app.desktop'], items: [makeItem('applications', 'app.desktop', terms.join(' '))]};
            },
        };
        const remote = {
            id: 'settings',
            isRemote: true,
            async search() {
                await delay(30);
                return {ids: ['bluetooth'], items: [makeItem('settings', 'bluetooth', 'Bluetooth')]};
            },
        };

        const controller = new SearchController([local, remote], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 20, remoteAggregateMs: 10});

        controller.search('bl');
        await delay(90);

        assertEqual(events.length, 2, 'should emit local then remote update');
        assertEqual(events[0].isNewQuery, true, 'first publish marks new query');
        assertEqual(events[0].isPending, true, 'remote still pending after local');
        assertEqual(events[0].items.map(i => i.providerId), ['applications']);
        assertEqual(events[1].isNewQuery, false, 'progressive publish is not a new query');
        assertEqual(events[1].isPending, false, 'all providers finished');
        assertEqual(events[1].items.map(i => i.providerId), ['applications', 'settings']);
        controller.destroy();
    });

    await runTest('SearchController coalesces remote providers finishing close together', async () => {
        const events = [];
        const r1 = {
            id: 'settings',
            isRemote: true,
            async search() {
                await delay(5);
                return {ids: ['s1'], items: [makeItem('settings', 's1')]};
            },
        };
        const r2 = {
            id: 'nautilus',
            isRemote: true,
            async search() {
                await delay(15);
                return {ids: ['n1'], items: [makeItem('nautilus', 'n1')]};
            },
        };
        const r3 = {
            id: 'clocks',
            isRemote: true,
            async search() {
                await delay(120);
                return {ids: ['c1'], items: [makeItem('clocks', 'c1')]};
            },
        };

        const controller = new SearchController([r1, r2, r3], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 45});

        controller.search('ko');
        await delay(160);

        assertEqual(events.length, 3, 'initial pending then coalesced r1/r2 then slow r3');
        assertEqual(events[0].isNewQuery, true);
        assertEqual(events[0].isPending, true);
        assertEqual(events[0].items, []);
        assertEqual(events[1].items.map(i => i.providerId), ['settings', 'nautilus'],
            'coalesced snapshot should contain both fast remote providers in order');
        assertEqual(events[1].isPending, true, 'slow provider still pending');
        assertEqual(events[2].items.map(i => i.providerId), ['settings', 'nautilus', 'clocks'],
            'final snapshot should include all three providers in order');
        assertEqual(events[2].isPending, false, 'all providers settled');
        controller.destroy();
    });

    await runTest('SearchController suppresses duplicate identical result snapshots', async () => {
        const events = [];
        const local = {
            id: 'applications',
            isRemote: false,
            async search() {
                return {ids: ['a'], items: [makeItem('applications', 'a', 'Alpha')]};
            },
        };
        const p2 = {
            id: 'settings',
            isRemote: true,
            async search() {
                await delay(5);
                return {ids: [], items: []};
            },
        };

        const controller = new SearchController([local, p2], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('a');
        await delay(40);
        // p2 finishing changes isPending from true -> false so exactly 2 events fire.
        assertEqual(events.length, 2, 'distinct pending state emits once each');
        // Calling setProviders with identical instance order should not re-emit.
        controller.setProviders([local, p2]);
        assertEqual(events.length, 2, 'identical provider list must not trigger redundant publish');
        controller.destroy();
    });

    await runTest('SearchController keeps deterministic provider order regardless of arrival', async () => {
        const events = [];
        const first = {
            id: 'settings',
            isRemote: true,
            async search() {
                await delay(40);
                return {ids: ['s1'], items: [makeItem('settings', 's1')]};
            },
        };
        const second = {
            id: 'nautilus',
            isRemote: true,
            async search() {
                await delay(5);
                return {ids: ['n1'], items: [makeItem('nautilus', 'n1')]};
            },
        };

        const controller = new SearchController([first, second], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('test');
        await delay(80);

        const last = events[events.length - 1];
        assertEqual(last.items.map(i => i.providerId), ['settings', 'nautilus'],
            'final order must follow configured provider order');
        controller.destroy();
    });

    await runTest('SearchController debounces rapid typing for remote providers', async () => {
        let localCalls = 0;
        let remoteCalls = 0;
        const local = {
            id: 'applications',
            isRemote: false,
            async search() {
                localCalls++;
                return {ids: [], items: []};
            },
        };
        const remote = {
            id: 'nautilus',
            isRemote: true,
            async search(terms) {
                remoteCalls++;
                assertEqual(terms, ['fir'], 'only final debounced query should hit remote');
                return {ids: ['f1'], items: [makeItem('nautilus', 'f1')]};
            },
        };

        const controller = new SearchController([local, remote], {
            onResults: () => {},
        }, {remoteDebounceMs: 40, remoteAggregateMs: 10});

        controller.search('f');
        await delay(5);
        controller.search('fi');
        await delay(5);
        controller.search('fir');
        await delay(90);

        assertEqual(localCalls, 3, 'local provider must run immediately on every keystroke');
        assertEqual(remoteCalls, 1, 'remote provider must be debounced');
        controller.destroy();
    });

    await runTest('SearchController isolates provider failures and discards late cancelled results', async () => {
        const events = [];
        const errors = [];
        let cancelledSeen = false;
        const failing = {
            id: 'broken',
            isRemote: true,
            async search() {
                throw new Error('boom');
            },
        };
        const slow = {
            id: 'slow',
            isRemote: true,
            async search(terms, cancellable) {
                cancellable.connect(() => {
                    cancelledSeen = true;
                });
                await delay(40);
                return {ids: [terms[0]], items: [makeItem('slow', terms[0])]};
            },
        };

        const controller = new SearchController([failing, slow], {
            onResults: payload => events.push(payload),
        }, {
            remoteDebounceMs: 0,
            remoteAggregateMs: 0,
            onError: (id, e) => errors.push({id, msg: String(e)}),
        });

        controller.search('old');
        await delay(10);
        controller.search('new');
        await delay(80);

        assert(cancelledSeen, 'previous query cancellable must be cancelled');
        assert(errors.length >= 1 && errors[0].id === 'broken', 'error hook should capture provider failure');
        const last = events[events.length - 1];
        assertEqual(last.query, 'new', 'late response from old query must be ignored');
        assertEqual(last.items.map(i => i.id), ['new'], 'only new query result should appear');
        controller.destroy();
    });

    await runTest('SearchController handles empty pending then final empty state cleanly', async () => {
        const events = [];
        const local = {
            id: 'applications',
            isRemote: false,
            async search() {
                return {ids: [], items: []};
            },
        };
        const slowRemote = {
            id: 'settings',
            isRemote: true,
            async search() {
                await delay(40);
                return {ids: [], items: []};
            },
        };

        const controller = new SearchController([local, slowRemote], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('zzzz');
        await delay(80);

        assertEqual(events.length, 2, 'should emit pending empty then settled empty');
        assertEqual(events[0].isPending, true, 'first empty state must be marked pending');
        assertEqual(events[0].items.length, 0);
        assertEqual(events[1].isPending, false, 'second empty state must be settled');
        assertEqual(events[1].items.length, 0);
        controller.destroy();
    });

    await runTest('SearchController cancel, clear, reopen, and destroy prevent stale callbacks', async () => {
        const events = [];
        let cleared = 0;
        const slow = {
            id: 'slow',
            isRemote: true,
            async search(terms) {
                await delay(30);
                return {ids: [terms[0]], items: [makeItem('slow', terms[0])]};
            },
        };

        const controller = new SearchController([slow], {
            onResults: payload => events.push(payload),
            onCleared: () => cleared++,
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('hello');
        controller.search('');
        assertEqual(cleared, 1, 'clearing input should invoke onCleared immediately');
        await delay(50);
        assert(events.every(e => e.items.length === 0), 'cleared query must not publish late results');

        // Simulate close & reopen with a new query while previous request is in flight.
        events.length = 0;
        controller.search('stale');
        controller.cancel();
        controller.search('fresh');
        await delay(60);
        const freshResults = events.filter(e => !e.isPending);
        assertEqual(freshResults.length, 1, 'only fresh query after reopen should settle with results');
        assertEqual(freshResults[0].query, 'fresh');

        events.length = 0;
        controller.search('afterDestroy');
        controller.destroy();
        await delay(60);
        assert(events.every(e => e.items.length === 0), 'destroyed controller must not publish late results');
    });

    await runTest('SearchController setProviders cancels removed provider and drops its results', async () => {
        const events = [];
        const p1 = {
            id: 'applications',
            isRemote: false,
            async search() {
                return {ids: ['a'], items: [makeItem('applications', 'a')]};
            },
        };
        const p2 = {
            id: 'settings',
            isRemote: true,
            async search() {
                return {ids: ['s'], items: [makeItem('settings', 's')]};
            },
        };

        const controller = new SearchController([p1, p2], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('foo');
        await delay(25);
        assertEqual(events[events.length - 1].items.length, 2, 'both providers present initially');

        controller.setProviders([p1]);
        assertEqual(events[events.length - 1].items.map(i => i.providerId), ['applications'],
            'disabled provider results must be removed immediately');
        controller.destroy();
    });

    await runTest('SearchController replaces provider instance safely when provider ID is unchanged', async () => {
        const events = [];
        let oldCancelled = false;
        let oldPrevIdsSeen = 'unset';
        let newPrevIdsSeen = 'unset';

        const oldProvider = {
            id: 'settings',
            isRemote: true,
            async search(_terms, cancellable, previousIds) {
                oldPrevIdsSeen = previousIds;
                cancellable.connect(() => {
                    oldCancelled = true;
                });
                await delay(40);
                return {ids: ['old'], items: [makeItem('settings', 'old', 'Old Result')]};
            },
        };

        const newProvider = {
            id: 'settings',
            isRemote: true,
            async search(_terms, _cancellable, previousIds) {
                newPrevIdsSeen = previousIds;
                return {ids: ['new'], items: [makeItem('settings', 'new', 'New Result')]};
            },
        };

        const controller = new SearchController([oldProvider], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('bl');
        await delay(5);
        controller.setProviders([newProvider]);
        await delay(60);

        assert(oldCancelled, 'replaced provider instance request must be cancelled');
        assertEqual(oldPrevIdsSeen, null, 'initial old provider search has no previousIds');
        assertEqual(events.every(e => !e.items.some(i => i.id === 'old')), true,
            'late result from replaced provider instance must be discarded');

        controller.search('blu');
        await delay(25);
        assertEqual(newPrevIdsSeen, null, 'replaced provider must not inherit old subsearch state');
        assertEqual(events[events.length - 1].items.map(i => i.id), ['new']);
        controller.destroy();
    });

    await runTest('SearchController passes full previous IDs only for valid subsearches', async () => {
        const seenPrev = [];
        const provider = {
            id: 'applications',
            isRemote: false,
            async search(terms, _cancellable, previousIds) {
                seenPrev.push({query: terms.join(' '), previousIds});
                return {ids: ['a', 'b', 'c', 'd', 'e', 'f'], items: []};
            },
        };

        const controller = new SearchController([provider], {onResults: () => {}});
        controller.search('fi');
        await delay(10);
        controller.search('fir');
        await delay(10);
        controller.search('calc');
        await delay(10);

        assertEqual(seenPrev[0].previousIds, null, 'initial search has no previousIds');
        assertEqual(seenPrev[1].previousIds, ['a', 'b', 'c', 'd', 'e', 'f'],
            'prefix refinement must reuse full previous IDs');
        assertEqual(seenPrev[2].previousIds, null, 'unrelated query must reset subsearch');
        controller.destroy();
    });

    await runTest('PresentationController holds tail briefly on pending shrink and expands immediately', () => {
        const clock = makeFakeClock();
        const snapshots = [];
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            maxVisibleRows: 8,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: snap => snapshots.push(snap),
        });

        const eight = Array.from({length: 8}, (_, i) => makeItem('applications', `app${i}.desktop`, `App ${i}`));
        pc.onSearchUpdate({query: 'a', querySeq: 1, items: eight, isNewQuery: true, isPending: false});
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 8, 'initial 8 shown');

        // Narrowing to 1 local result with same top key while remote is pending retains tail.
        const one = [eight[0]];
        pc.onSearchUpdate({query: 'ap', querySeq: 2, items: one, isNewQuery: true, isPending: true});
        const held = snapshots[snapshots.length - 1];
        assertEqual(held.mode, 'results');
        assertEqual(held.actionableItems.length, 1, 'only current-query local item is actionable');
        assertEqual(held.displayItems.length, 8, 'previous tail retained visually during shrink-hold');

        // 50ms later 8 combined results arrive -> cancels shrink timer, zero collapse.
        clock.advanceBy(50);
        pc.onSearchUpdate({query: 'ap', querySeq: 2, items: eight, isNewQuery: false, isPending: false});
        assertEqual(snapshots[snapshots.length - 1].actionableItems.length, 8);
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 8);
        assertEqual(clock.pendingCount(), 0, 'no dangling shrink timer');
        pc.destroy();
    });

    await runTest('PresentationController retains non-interactive handover then settles to compact pending', () => {
        const clock = makeFakeClock();
        const snapshots = [];
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: snap => snapshots.push(snap),
        });

        const eight = Array.from({length: 8}, (_, i) => makeItem('applications', `app${i}.desktop`, `App ${i}`));
        pc.onSearchUpdate({query: 'fi', querySeq: 1, items: eight, isNewQuery: true, isPending: false});

        // Empty pending query enters non-interactive handover with retained rows.
        pc.onSearchUpdate({query: 'kon', querySeq: 2, items: [], isNewQuery: true, isPending: true});
        const handover = snapshots[snapshots.length - 1];
        assertEqual(handover.mode, 'handover', 'must enter handover instead of empty panel');
        assertEqual(handover.actionableItems.length, 0, 'handover rows must not be actionable');
        assertEqual(handover.displayItems.length, 8, 'previous rows retained during handover');

        // Continuous typing at t=100 must NOT extend deadline beyond t=200.
        clock.advanceBy(100);
        pc.onSearchUpdate({query: 'konr', querySeq: 3, items: [], isNewQuery: true, isPending: true});
        clock.advanceBy(100);
        const pending = snapshots[snapshots.length - 1];
        assertEqual(pending.mode, 'pending', 'must transition to compact pending at bounded deadline');
        assertEqual(pending.statusText, 'Searching…');
        assertEqual(pending.displayItems.length, 0);
        assertEqual(clock.pendingCount(), 0, 'no dangling handover timer');

        // Final results arrive -> transitions cleanly back to results.
        const konrad = [makeItem('nautilus', 'k1', 'Konrad 1'), makeItem('nautilus', 'k2', 'Konrad 2')];
        pc.onSearchUpdate({query: 'konr', querySeq: 3, items: konrad, isNewQuery: false, isPending: false});
        assertEqual(snapshots[snapshots.length - 1].mode, 'results');
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 2);
        pc.destroy();
    });

    await runTest('PresentationController handles first search, empty completion, and handover-to-results', () => {
        const clock = makeFakeClock();
        const snapshots = [];
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: snap => snapshots.push(snap),
        });

        // Empty input -> first search with no immediate results stays idle briefly.
        pc.onSearchUpdate({query: 'z', querySeq: 1, items: [], isNewQuery: true, isPending: true});
        assertEqual(snapshots.length, 0, 'should not flash Searching… immediately on first search');
        assertEqual(pc.mode, 'idle');

        // Immediate app result cancels pending idle timer and expands right away.
        const firefox = makeItem('applications', 'firefox.desktop', 'Firefox');
        pc.onSearchUpdate({query: 'f', querySeq: 2, items: [firefox], isNewQuery: true, isPending: true});
        assertEqual(snapshots[snapshots.length - 1].mode, 'results');
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 1);
        assertEqual(clock.pendingCount(), 0, 'handover timer cancelled on results');

        // 8 results -> 0 pending -> 3 final results within handover window (zero empty frame).
        const eight = Array.from({length: 8}, (_, i) => makeItem('applications', `a${i}.desktop`, `A${i}`));
        pc.onSearchUpdate({query: 'a', querySeq: 3, items: eight, isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'kon', querySeq: 4, items: [], isNewQuery: true, isPending: true});
        assertEqual(snapshots[snapshots.length - 1].mode, 'handover');
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 8);
        clock.advanceBy(80);
        const three = [
            makeItem('nautilus', 'k1', 'Konrad 1'),
            makeItem('nautilus', 'k2', 'Konrad 2'),
            makeItem('nautilus', 'k3', 'Konrad 3'),
        ];
        pc.onSearchUpdate({query: 'kon', querySeq: 4, items: three, isNewQuery: false, isPending: false});
        assertEqual(snapshots[snapshots.length - 1].mode, 'results');
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 3);
        assertEqual(clock.pendingCount(), 0);

        // Completed search without results transitions to compact 'no-results', never 'idle'.
        pc.onSearchUpdate({query: 'zzzzz', querySeq: 5, items: [], isNewQuery: true, isPending: false});
        assertEqual(snapshots[snapshots.length - 1].mode, 'no-results');
        assertEqual(snapshots[snapshots.length - 1].statusText, 'No results');
        assertEqual(snapshots[snapshots.length - 1].actionableItems.length, 0);

        // Invariant: never emit empty displayItems while in 'results' or 'handover',
        // and never transition back to 'idle' during non-empty queries.
        for (const snap of snapshots) {
            if (snap.mode === 'results' || snap.mode === 'handover')
                assert(snap.displayItems.length > 0, `${snap.mode} must never have empty displayItems`);
            assert(snap.mode !== 'idle', 'non-empty search must never emit idle');
        }
        pc.destroy();
    });

    await runTest('PresentationController clears handover immediately, prunes disabled providers, and respects shrink deadline', () => {
        const clock = makeFakeClock();
        const snapshots = [];
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            maxVisibleRows: 8,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: snap => snapshots.push(snap),
        });

        // 8 -> 1 (same top key) with prolonged pending provider settles at shrink deadline (120ms, not 2500ms).
        const eight = Array.from({length: 8}, (_, i) => makeItem('applications', `a${i}.desktop`, `A${i}`));
        pc.onSearchUpdate({query: 'f', querySeq: 1, items: eight, isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'fi', querySeq: 2, items: [eight[0]], isNewQuery: true, isPending: true});
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 8);
        clock.advanceBy(120);
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 1,
            'shrink-hold must settle at 120ms even while provider stays pending');

        // Disabled provider during handover immediately disappears from retained snapshot.
        const remote = makeItem('settings', 'bluetooth', 'Bluetooth');
        pc.onSearchUpdate({query: 'bl', querySeq: 3, items: [remote], isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'zz', querySeq: 4, items: [], isNewQuery: true, isPending: true});
        assertEqual(snapshots[snapshots.length - 1].mode, 'handover');
        pc.onProvidersChanged(['applications']);
        assertEqual(snapshots[snapshots.length - 1].mode, 'pending',
            'removing the only retained provider during handover must switch to compact pending');
        assertEqual(snapshots[snapshots.length - 1].displayItems.length, 0);

        // Clearing input during handover cancels timer and transitions to idle.
        pc.onSearchUpdate({query: 'f', querySeq: 5, items: eight, isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'q', querySeq: 6, items: [], isNewQuery: true, isPending: true});
        assertEqual(snapshots[snapshots.length - 1].mode, 'handover');
        pc.onCleared();
        assertEqual(snapshots[snapshots.length - 1].mode, 'idle');
        assertEqual(clock.pendingCount(), 0, 'clearing must cancel all pending timers');

        // Reset / destroy prevents delayed callbacks.
        pc.onSearchUpdate({query: 'f', querySeq: 7, items: eight, isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'q', querySeq: 8, items: [], isNewQuery: true, isPending: true});
        const countBeforeReset = snapshots.length;
        pc.reset();
        clock.advanceBy(500);
        assertEqual(snapshots.length, countBeforeReset, 'reset must cancel pending handover callbacks');

        pc.onSearchUpdate({query: 'x', querySeq: 9, items: [], isNewQuery: true, isPending: true});
        const countBeforeDestroy = snapshots.length;
        pc.destroy();
        clock.advanceBy(500);
        assertEqual(snapshots.length, countBeforeDestroy, 'destroy must prevent delayed callbacks');
    });

    await runTest('PresentationController rejects stale handover activation and refreshes reused item callbacks', () => {
        const clock = makeFakeClock();
        let lastSnap = null;
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: snap => {
                lastSnap = snap;
            },
        });

        let activated = null;
        const itemQ1 = {
            ...makeItem('applications', 'firefox.desktop', 'Firefox'),
            querySeq: 1,
            activate: () => {
                activated = 'q1';
            },
        };
        pc.onSearchUpdate({query: 'f', querySeq: 1, items: [itemQ1], isNewQuery: true, isPending: false});

        // Enter during handover must not activate retained item.
        pc.onSearchUpdate({query: 'z', querySeq: 2, items: [], isNewQuery: true, isPending: true});
        assertEqual(lastSnap.mode, 'handover');
        assertEqual(lastSnap.actionableItems.length, 0);
        const handoverAttempt = executeActivation({
            item: lastSnap.actionableItems[0] ?? null,
            isOpen: true,
            expectedQuerySeq: 2,
        });
        assertEqual(handoverAttempt, false, 'handover must block activation');

        // Reusing same identity in query 3 updates activation callback & querySeq.
        const itemQ3 = {
            ...makeItem('applications', 'firefox.desktop', 'Firefox'),
            querySeq: 3,
            activate: () => {
                activated = 'q3';
            },
        };
        pc.onSearchUpdate({query: 'fi', querySeq: 3, items: [itemQ3], isNewQuery: true, isPending: true});
        const localAttempt = executeActivation({
            item: lastSnap.actionableItems[0],
            isOpen: true,
            expectedQuerySeq: 3,
        });
        assert(localAttempt, 'current-query local result must activate while remote is pending');
        assertEqual(activated, 'q3', 'reused identity must invoke latest query callback');
        pc.destroy();
    });

    await runTest('executeActivation activates default and manual selections after closing', () => {
        const order = [];
        let isOpen = true;
        let isActivating = false;

        const defaultItem = {
            ...makeItem('applications', 'firefox.desktop', 'Firefox'),
            querySeq: 3,
            activate: () => order.push('activate:firefox'),
        };
        const manualItem = {
            ...makeItem('settings', 'bluetooth', 'Bluetooth'),
            querySeq: 3,
            activate: () => order.push('activate:bluetooth'),
        };

        const runDefault = executeActivation({
            item: defaultItem,
            isOpen,
            isActivating,
            expectedQuerySeq: 3,
            onBeforeClose: () => {
                isActivating = true;
                order.push('beforeClose');
            },
            onClose: () => {
                isOpen = false;
                order.push('close');
            },
            onAfterActivate: () => {
                isActivating = false;
                order.push('after');
            },
        });
        assert(runDefault, 'default selection must activate');
        assertEqual(order, ['beforeClose', 'close', 'activate:firefox', 'after'],
            'close/grab release must run before native activation');

        // Manual selection on reopened overlay.
        order.length = 0;
        isOpen = true;
        const runManual = executeActivation({
            item: manualItem,
            isOpen,
            isActivating,
            expectedQuerySeq: 3,
            onBeforeClose: () => {
                isActivating = true;
            },
            onClose: () => {
                isOpen = false;
                order.push('close');
            },
            onAfterActivate: () => {
                isActivating = false;
            },
        });
        assert(runManual, 'manual selection must activate');
        assertEqual(order, ['close', 'activate:bluetooth'],
            'manual selection must invoke the selected item');
    });

    await runTest('executeActivation rejects empty, closed, and stale querySeq items', () => {
        let called = 0;
        let closed = 0;
        const staleItem = {
            ...makeItem('applications', 'old.desktop', 'Old'),
            querySeq: 1,
            activate: () => called++,
        };

        assertEqual(executeActivation({
            item: null,
            isOpen: true,
            expectedQuerySeq: 2,
            onClose: () => closed++,
        }), false, 'empty selection must do nothing');

        assertEqual(executeActivation({
            item: staleItem,
            isOpen: true,
            expectedQuerySeq: 2,
            onClose: () => closed++,
        }), false, 'stale querySeq handover item must be rejected');

        assertEqual(executeActivation({
            item: {...staleItem, querySeq: 2},
            isOpen: false,
            expectedQuerySeq: 2,
            onClose: () => closed++,
        }), false, 'closed overlay must not activate');

        assertEqual(called, 0, 'rejected items must never invoke activate');
        assertEqual(closed, 0, 'rejected items must not close overlay');
    });

    await runTest('executeActivation prevents duplicate and re-entrant activations', () => {
        let activations = 0;
        let isOpen = true;
        let isActivating = false;

        const item = {
            ...makeItem('applications', 'app.desktop', 'App'),
            querySeq: 5,
            activate: () => {
                activations++;
                // Attempt re-entrant duplicate activation while inside callback.
                const dup = executeActivation({
                    item,
                    isOpen: true,
                    isActivating,
                    expectedQuerySeq: 5,
                });
                assertEqual(dup, false, 're-entrant activation must be blocked');
            },
        };

        assert(executeActivation({
            item,
            isOpen,
            isActivating,
            expectedQuerySeq: 5,
            onBeforeClose: () => {
                isActivating = true;
            },
            onClose: () => {
                isOpen = false;
            },
            onAfterActivate: () => {
                isActivating = false;
            },
        }), 'initial activation should succeed');

        assertEqual(activations, 1, 'activation must run strictly once');
        assertEqual(isActivating, false, 'activation flag must reset after completion');

        // Second attempt after close must be ignored.
        assertEqual(executeActivation({
            item,
            isOpen,
            isActivating,
            expectedQuerySeq: 5,
        }), false, 'post-close duplicate activation must be blocked');
        assertEqual(activations, 1, 'total activations must remain 1');
    });

    await runTest('SearchController attaches querySeq and emits updated clipboardText snapshots', async () => {
        const events = [];
        let value = '4';
        const calc = {
            id: 'calculator',
            isRemote: true,
            async search() {
                return {
                    ids: ['expr'],
                    items: [{
                        ...makeItem('calculator', 'expr', 'Result'),
                        description: `= ${value}`,
                        clipboardText: value,
                        activate: () => value,
                    }],
                };
            },
        };

        const controller = new SearchController([calc], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('2+2');
        await delay(20);
        const firstSeq = controller.currentQuerySeq;
        const firstSettled = events[events.length - 1];
        assertEqual(firstSettled.items[0].querySeq, firstSeq, 'published item must carry querySeq');
        assertEqual(firstSettled.items[0].clipboardText, '4');

        value = '500';
        controller.search('125*4');
        await delay(20);
        const secondSeq = controller.currentQuerySeq;
        const secondSettled = events[events.length - 1];
        assert(secondSeq !== firstSeq, 'new query must advance querySeq');
        assertEqual(secondSettled.items[0].querySeq, secondSeq, 'new item must carry new querySeq');
        assertEqual(secondSettled.items[0].clipboardText, '500', 'updated clipboardText must not be suppressed');
        controller.destroy();
    });

    await runTest('SearchController pending remote provider does not block or break local activation', async () => {
        const events = [];
        let remoteCancelled = false;
        let activated = null;

        const local = {
            id: 'applications',
            isRemote: false,
            async search(terms) {
                return {
                    ids: ['firefox.desktop'],
                    items: [{
                        ...makeItem('applications', 'firefox.desktop', 'Firefox'),
                        activate: () => {
                            activated = terms.join(' ');
                        },
                    }],
                };
            },
        };
        const slowRemote = {
            id: 'nautilus',
            isRemote: true,
            async search(_terms, cancellable) {
                cancellable.connect(() => {
                    remoteCancelled = true;
                });
                await delay(80);
                return {ids: ['f1'], items: [makeItem('nautilus', 'f1', 'File')]};
            },
        };

        const controller = new SearchController([local, slowRemote], {
            onResults: payload => events.push(payload),
        }, {remoteDebounceMs: 0, remoteAggregateMs: 0});

        controller.search('fire');
        await delay(15);
        assertEqual(events[0].isPending, true, 'remote provider should still be pending');

        const localItem = events[0].items[0];
        const didActivate = executeActivation({
            item: localItem,
            isOpen: true,
            isActivating: false,
            expectedQuerySeq: controller.currentQuerySeq,
            onClose: () => controller.cancel(),
        });
        assert(didActivate, 'local result must activate while remote is pending');
        assert(remoteCancelled, 'closing during activation must cancel pending remote provider');
        assertEqual(activated, 'fire', 'captured activation callback must still run cleanly after cancel');

        await delay(90);
        assertEqual(events.length, 1, 'cancelled slow remote must not emit after activation');
        controller.destroy();
    });

    await runTest('ScrollbarVisibilityController stays hidden until user scrolls and auto-hides after inactivity', () => {
        const clock = makeFakeClock();
        const events = [];
        const sc = new ScrollbarVisibilityController({
            inactivityDelayMs: SCROLLBAR_INACTIVITY_MS,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onVisibilityChange: evt => events.push(evt),
        });

        // Initially hidden; becoming scrollable (provider/layout updates) must NOT reveal it.
        assertEqual(sc.visible, false, 'initially hidden');
        sc.setScrollable(true);
        sc.setScrollable(true);
        assertEqual(sc.visible, false, 'layout/provider updates must not reveal scrollbar');
        assertEqual(events.length, 0);

        // User scrolls -> reveals with fade-in.
        sc.onUserScroll();
        assertEqual(sc.visible, true);
        assertEqual(events[events.length - 1], {visible: true, animate: true});

        // Repeated scroll after 500ms extends the 800ms deadline.
        clock.advanceBy(500);
        sc.onUserScroll();
        clock.advanceBy(500);
        assertEqual(sc.visible, true, 'repeated scrolling must extend visibility');

        // Remaining 300ms passes -> auto-hides with fade-out.
        clock.advanceBy(300);
        assertEqual(sc.visible, false, 'inactivity must hide scrollbar');
        assertEqual(events[events.length - 1], {visible: false, animate: true});

        // Scrolling again restores visibility.
        sc.onUserScroll();
        assertEqual(sc.visible, true, 'scrolling after hide must restore visibility');
        assertEqual(clock.pendingCount(), 1, 'only one hide timer should be active');
        sc.destroy();
    });

    await runTest('ScrollbarVisibilityController handles pointer gutter, dragging, non-scrollable, and new queries', () => {
        const clock = makeFakeClock();
        const events = [];
        const sc = new ScrollbarVisibilityController({
            inactivityDelayMs: SCROLLBAR_INACTIVITY_MS,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onVisibilityChange: evt => events.push(evt),
        });

        sc.setScrollable(true);

        // Pointer enters gutter -> stays visible indefinitely while hovered.
        sc.onPointerEnterZone();
        clock.advanceBy(2000);
        assertEqual(sc.visible, true, 'pointer in gutter keeps scrollbar visible');

        // New query while pointer is in gutter must keep scrollbar visible.
        sc.onNewQuery();
        assertEqual(sc.visible, true, 'new query must not hide hovered scrollbar');

        // Active drag keeps scrollbar visible even after pointer leaves gutter.
        sc.onDragStart();
        sc.onPointerLeaveZone();
        clock.advanceBy(2000);
        assertEqual(sc.visible, true, 'dragging prevents hiding');

        // Drag ends without pointer in zone -> hides after inactivity.
        sc.onDragEnd();
        clock.advanceBy(SCROLLBAR_INACTIVITY_MS);
        assertEqual(sc.visible, false, 'hides after drag ends and inactivity expires');

        // New query dismisses scrolling-triggered visibility immediately.
        sc.onUserScroll();
        assertEqual(sc.visible, true);
        sc.onNewQuery();
        assertEqual(sc.visible, false, 'new query dismisses scroll-triggered scrollbar');
        assertEqual(clock.pendingCount(), 0, 'hide timer cancelled on new query');

        // Non-scrollable content hides immediately without animation.
        sc.onUserScroll();
        sc.setScrollable(false);
        assertEqual(sc.visible, false);
        assertEqual(events[events.length - 1], {visible: false, animate: false});
        sc.destroy();
    });

    await runTest('ScrollbarVisibilityController respects alwaysVisible and cleans up on reset/destroy', () => {
        const clock = makeFakeClock();
        const events = [];
        const sc = new ScrollbarVisibilityController({
            inactivityDelayMs: SCROLLBAR_INACTIVITY_MS,
            alwaysVisible: false,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onVisibilityChange: evt => events.push(evt),
        });

        // Respects overlay-scrolling = false (alwaysVisible = true).
        sc.setScrollable(true);
        sc.setAlwaysVisible(true);
        assertEqual(sc.visible, true, 'alwaysVisible reveals scrollable bar immediately');
        clock.advanceBy(2000);
        assertEqual(sc.visible, true, 'alwaysVisible never auto-hides');
        sc.onNewQuery();
        assertEqual(sc.visible, true, 'new query does not hide alwaysVisible bar');

        // Turning alwaysVisible back off schedules hide.
        sc.setAlwaysVisible(false);
        clock.advanceBy(SCROLLBAR_INACTIVITY_MS);
        assertEqual(sc.visible, false);

        // Reset cancels pending timer and forces hidden immediately.
        sc.onUserScroll();
        sc.reset();
        assertEqual(sc.visible, false);
        assertEqual(events[events.length - 1], {visible: false, animate: false});
        assertEqual(clock.pendingCount(), 0);

        // Destroy cancels pending timer and emits nothing further.
        sc.setScrollable(true);
        sc.onUserScroll();
        const countBeforeDestroy = events.length;
        sc.destroy();
        clock.advanceBy(2000);
        assertEqual(events.length, countBeforeDestroy, 'destroyed controller must not emit');
    });

    await runTest('viewportMath clamps visible count, computes 3/5/8/12 row heights, and handles scroll clamping', () => {
        assertEqual(DEFAULT_MAX_VISIBLE_RESULTS, 5, 'default max visible results must be 5');
        assertEqual(clampVisibleResults(1), 3, 'values below min clamp to 3');
        assertEqual(clampVisibleResults(50), 12, 'values above max clamp to 12');
        assertEqual(clampVisibleResults(NaN), 5, 'invalid values fall back to default 5');

        const heightsWithDesc = Array.from({length: 12}, () => 52);
        const heightsCompact = Array.from({length: 12}, () => 40);

        assertEqual(computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 3, spacing: 2}), 160);
        assertEqual(computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 5, spacing: 2}), 268);
        assertEqual(computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 8, spacing: 2}), 430);
        assertEqual(computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 12, spacing: 2}), 646);

        // Work-area constraint overrides configured row count.
        assertEqual(
            computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 12, spacing: 2, maxAvailableHeight: 300}),
            300,
            'work area height must override maxVisibleRows',
        );

        // Hiding descriptions yields a more compact viewport.
        assert(
            computeViewportHeight({rowHeights: heightsCompact, maxVisibleRows: 5, spacing: 2}) <
                computeViewportHeight({rowHeights: heightsWithDesc, maxVisibleRows: 5, spacing: 2}),
            'compact rows must yield smaller viewport height',
        );

        // Scroll clamping keeps selected row visible when viewport shrinks from 8 to 5 rows.
        assertEqual(computeScrollTarget({current: 0, pageSize: 268, upper: 646, itemTop: 320, itemBottom: 372}), 104);
        assertEqual(computeScrollTarget({current: 104, pageSize: 268, upper: 646, itemTop: 150, itemBottom: 202}), null);
        assertEqual(computeScrollTarget({current: 400, pageSize: 268, upper: 430, itemTop: 0, itemBottom: 52}), 0);
    });

    await runTest('PresentationController visible limit does not truncate actionable results', () => {
        const snapshots = [];
        const pc = new PresentationController({
            maxVisibleRows: 5,
            onPresent: snap => snapshots.push(snap),
        });

        const ten = Array.from({length: 10}, (_, i) => makeItem('applications', `app${i}.desktop`, `App ${i}`));
        pc.onSearchUpdate({query: 'app', querySeq: 1, items: ten, isNewQuery: true, isPending: false});

        const snap = snapshots[snapshots.length - 1];
        assertEqual(snap.actionableItems.length, 10, 'all 10 results must remain actionable');
        assertEqual(snap.displayItems.length, 10, 'all 10 results remain scrollable');
        pc.destroy();
    });

    await runTest('GSettings schema exposes all 22 keys with defaults on isolated backend', () => {
        const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
        const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false,
        );
        const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
        assert(schema !== null, 'compiled Lumon schema must load');

        const backend = Gio.memory_settings_backend_new();
        const settings = new Gio.Settings({settings_schema: schema, backend});

        assertEqual(schema.list_keys().length, 22, 'schema must contain 22 keys');
        assertEqual(settings.get_string('theme'), 'system', 'fresh installs default to GNOME styling');
        assertEqual(settings.set_string('theme', 'yaru-dark'), true);
        assertEqual(settings.get_string('theme'), 'yaru-dark');
        settings.reset('theme');
        assertEqual(settings.get_string('theme'), 'system');
        assertEqual(settings.get_string('search-field-shape'), 'pill');
        assertEqual(settings.get_string('outer-corner-style'), 'compact');
        assertEqual(settings.set_string('search-field-shape', 'rounded'), true);
        assertEqual(settings.set_string('outer-corner-style', 'soft'), true);
        assertEqual(settings.get_string('search-field-shape'), 'rounded');
        assertEqual(settings.get_string('outer-corner-style'), 'soft');
        settings.reset('search-field-shape');
        settings.reset('outer-corner-style');

        assertEqual(settings.get_strv('toggle-shortcut'), ['<Super>f']);
        assertEqual(settings.get_int('width'), 640);
        assertEqual(settings.get_int('max-visible-results'), 5);
        assertEqual(settings.get_boolean('show-result-descriptions'), true);
        assertEqual(settings.get_boolean('close-on-outside-click'), true);

        // Shortcut default matching and reset on isolated backend.
        assertEqual(matchesDefaultShortcut(settings, 'toggle-shortcut'), true);
        settings.set_strv('toggle-shortcut', ['<Alt>space']);
        assertEqual(matchesDefaultShortcut(settings, 'toggle-shortcut'), false);
        settings.reset('toggle-shortcut');
        assertEqual(settings.get_strv('toggle-shortcut'), ['<Super>f']);
        assertEqual(matchesDefaultShortcut(settings, 'toggle-shortcut'), true);

        // Listener cleanup check.
        let calls = 0;
        const id = settings.connect('changed::close-on-outside-click', () => {
            calls++;
        });
        settings.set_boolean('close-on-outside-click', false);
        assertEqual(calls, 1);
        settings.disconnect(id);
        settings.set_boolean('close-on-outside-click', true);
        assertEqual(calls, 1, 'disconnected settings listener must not fire');
    });

    await runTest('shortcutUtils normalizes aliases and validates safe shortcut inputs', () => {
        assertEqual(normalizeAccelerator('<Primary><Mod1>space'), '<Control><Alt>space');
        assertEqual(normalizeAccelerator('<Mod4>F'), '<Super>f');

        // Bare Escape cancels recording.
        assertEqual(validateShortcutInput({keyval: 0xff1b, modifiers: 0, accelerator: 'Escape', isValidAccel: true}).action, 'cancel');

        // Modifier-only rejected.
        assertEqual(validateShortcutInput({keyval: 0xffeb, modifiers: 1 << 26, accelerator: '', isValidAccel: false}).valid, false);

        // Bare printable and Shift-only printable keys rejected.
        assertEqual(validateShortcutInput({keyval: 0x0061, modifiers: 0, accelerator: 'a', isValidAccel: false}).reason, 'needs-modifier');
        assertEqual(validateShortcutInput({keyval: 0x0041, modifiers: 1 << 0, accelerator: '<Shift>a', isValidAccel: false}).reason, 'needs-modifier');

        // Function key and Super/Control combinations accepted.
        assertEqual(validateShortcutInput({keyval: 0xffc1, modifiers: 0, accelerator: 'F4', isValidAccel: true}).valid, true);
        assertEqual(validateShortcutInput({keyval: 0x0066, modifiers: 1 << 26, accelerator: '<Super>f', isValidAccel: true}).valid, true);

        // Conflict lookup with empty schema list returns null safely.
        assertEqual(findShortcutConflict('<Super>f', {schemaIds: []}), null);
    });

    await runTest('positionMath computes all nine anchors, default top-center 15%, alignment, and directions', () => {
        const workArea = {x: 0, y: 32, width: 1920, height: 1048};
        const collapsedHeight = 60;

        assertEqual(DEFAULT_ANCHOR, 'top-center');
        assertEqual(ANCHORS.length, 9);

        const expected = {};
        for (const anchor of ANCHORS) {
            const g = computeAnchorGeometry({
                workArea,
                scaleFactor: 1,
                desiredWidth: 640,
                collapsedHeight,
                positionPreset: anchor,
                edgeMarginPercent: 15,
                offsetX: 0,
                offsetY: 0,
                minResultsHeight: MIN_USABLE_RESULTS_PX,
            });
            expected[anchor] = g;
        }

        // Horizontal alignment (vertical edge percentage never affects horizontal X).
        assertEqual(expected['top-left'].x, BASE_MARGIN_PX, 'top-left aligned to left margin');
        assertEqual(expected['center-left'].x, BASE_MARGIN_PX, 'center-left aligned to left margin');
        assertEqual(expected['bottom-left'].x, BASE_MARGIN_PX, 'bottom-left aligned to left margin');

        assertEqual(expected['top-center'].x, 640, 'top-center horizontally centered');
        assertEqual(expected['center'].x, 640, 'center horizontally centered');
        assertEqual(expected['bottom-center'].x, 640, 'bottom-center horizontally centered');

        assertEqual(expected['top-right'].x, 1920 - 640 - BASE_MARGIN_PX, 'top-right aligned to right margin');
        assertEqual(expected['center-right'].x, 1920 - 640 - BASE_MARGIN_PX, 'center-right aligned to right margin');
        assertEqual(expected['bottom-right'].x, 1920 - 640 - BASE_MARGIN_PX, 'bottom-right aligned to right margin');

        // Vertical alignment.
        const expectedTopY = 32 + Math.round(1048 * 0.15);
        assertEqual(expected['top-left'].entryY, expectedTopY);
        assertEqual(expected['top-center'].entryY, expectedTopY);
        assertEqual(expected['top-right'].entryY, expectedTopY);

        const expectedCenterY = 32 + Math.round((1048 - collapsedHeight) / 2);
        assertEqual(expected['center-left'].entryY, expectedCenterY);
        assertEqual(expected['center'].entryY, expectedCenterY);
        assertEqual(expected['center-right'].entryY, expectedCenterY);

        const expectedBottomEntryBottom = 32 + 1048 - Math.round(1048 * 0.15);
        assertEqual(expected['bottom-left'].entryBottom, expectedBottomEntryBottom);
        assertEqual(expected['bottom-center'].entryBottom, expectedBottomEntryBottom);
        assertEqual(expected['bottom-right'].entryBottom, expectedBottomEntryBottom);

        // Expansion directions and anchorBoxY.
        for (const anchor of ['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right']) {
            assertEqual(expected[anchor].expandDirection, 'down', `${anchor} expands downward`);
            assertEqual(expected[anchor].anchorBoxY, expected[anchor].entryY, `${anchor} anchorBox starts at entryY`);
        }
        for (const anchor of ['bottom-left', 'bottom-center', 'bottom-right']) {
            assertEqual(expected[anchor].expandDirection, 'up', `${anchor} expands upward`);
            assertEqual(
                expected[anchor].anchorBoxY + expected[anchor].maxHeight,
                expected[anchor].entryBottom,
                `${anchor} anchorBox bottom aligns with entryBottom`,
            );
        }

        // Edge-distance applicability.
        assertEqual(getAnchorAxes('center-left').usesEdgeDistance, false);
        assertEqual(getAnchorAxes('center').usesEdgeDistance, false);
        assertEqual(getAnchorAxes('center-right').usesEdgeDistance, false);
        assertEqual(getAnchorAxes('top-center').usesEdgeDistance, true);
        assertEqual(getAnchorAxes('bottom-center').usesEdgeDistance, true);
    });

    await runTest('positionMath keeps entry stationary, handles offsets, clamping, negative coords, portrait, and scaling', () => {
        const workArea = {x: 0, y: 32, width: 1920, height: 1048};
        const collapsedHeight = 60;

        // Entry stays strictly stationary when results change height (computed from collapsedHeight).
        const topGeom = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'top-center',
            edgeMarginPercent: 15,
        });
        const bottomGeom = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'bottom-center',
            edgeMarginPercent: 15,
        });
        const h1 = computeViewportHeight({rowHeights: [52], maxVisibleRows: 5, maxAvailableHeight: topGeom.availableResultsHeight});
        const h5 = computeViewportHeight({rowHeights: [52, 52, 52, 52, 52], maxVisibleRows: 5, maxAvailableHeight: topGeom.availableResultsHeight});
        assert(h5 > h1, 'result viewport grows with more rows');
        assertEqual(topGeom.entryY, computeAnchorGeometry({workArea, collapsedHeight, positionPreset: 'top-center', edgeMarginPercent: 15}).entryY);
        assertEqual(bottomGeom.entryBottom, computeAnchorGeometry({workArea, collapsedHeight, positionPreset: 'bottom-center', edgeMarginPercent: 15}).entryBottom);

        // Positive and negative offsets.
        const pos = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'center',
            offsetX: 100,
            offsetY: -50,
        });
        const neg = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'center',
            offsetX: -120,
            offsetY: 80,
        });
        assertEqual(pos.x, 740);
        assertEqual(pos.entryY, 32 + Math.round((1048 - 60) / 2) - 50);
        assertEqual(neg.x, 520);
        assertEqual(neg.entryY, 32 + Math.round((1048 - 60) / 2) + 80);

        // Extreme offset clamping + minimum usable results headroom safeguard.
        const extremeDown = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'top-center',
            offsetX: 2000,
            offsetY: 2000,
            minResultsHeight: 56,
        });
        assertEqual(extremeDown.x, 1920 - 640 - BASE_MARGIN_PX, 'extreme X clamps to right margin');
        assert(extremeDown.availableResultsHeight >= 56, 'extreme downward offset preserves min usable results headroom');

        const extremeUp = computeAnchorGeometry({
            workArea,
            collapsedHeight,
            positionPreset: 'bottom-center',
            offsetX: -2000,
            offsetY: -2000,
            minResultsHeight: 56,
        });
        assertEqual(extremeUp.x, BASE_MARGIN_PX, 'extreme negative X clamps to left margin');
        assert(extremeUp.availableResultsHeight >= 56, 'extreme upward offset preserves min usable results headroom');

        // Negative monitor coordinates (left/above primary monitor).
        const negWorkArea = {x: -1920, y: -200, width: 1920, height: 1080};
        const negMon = computeAnchorGeometry({
            workArea: negWorkArea,
            collapsedHeight,
            positionPreset: 'top-left',
        });
        assertEqual(negMon.x, -1920 + BASE_MARGIN_PX);
        assert(negMon.entryY >= -200 && negMon.entryY < 880, 'negative Y monitor coordinates preserved');

        // Multiple resolutions & portrait display.
        const small = computeAnchorGeometry({workArea: {x: 0, y: 28, width: 1366, height: 740}, collapsedHeight, positionPreset: 'top-center'});
        const uhd = computeAnchorGeometry({workArea: {x: 0, y: 32, width: 3840, height: 2128}, collapsedHeight, positionPreset: 'top-center'});
        const portrait = computeAnchorGeometry({workArea: {x: 0, y: 32, width: 1080, height: 1888}, collapsedHeight, positionPreset: 'bottom-center'});
        assertEqual(small.width, 640);
        assertEqual(uhd.width, 640);
        assertEqual(portrait.x, 220);
        assertEqual(portrait.expandDirection, 'up');

        // Scale factors (1, 1.25, 1.5, 2) without double-scaling work area.
        const scaled125 = computeAnchorGeometry({workArea: {x: 0, y: 32, width: 2560, height: 1408}, scaleFactor: 1.25, desiredWidth: 640, collapsedHeight: 75, positionPreset: 'top-left'});
        const scaled150 = computeAnchorGeometry({workArea: {x: 0, y: 32, width: 2560, height: 1408}, scaleFactor: 1.5, desiredWidth: 640, collapsedHeight: 90, positionPreset: 'top-left'});
        const scaled200 = computeAnchorGeometry({workArea: {x: 0, y: 32, width: 2560, height: 1408}, scaleFactor: 2, desiredWidth: 640, collapsedHeight: 120, positionPreset: 'top-left'});
        assertEqual(scaled125.width, 800);
        assertEqual(scaled125.x, 20);
        assertEqual(scaled150.width, 960);
        assertEqual(scaled200.width, 1280);

        // Work-area dock + top-bar insets constrain available results height for 3/5/12 rows.
        const constrained = computeAnchorGeometry({workArea: {x: 0, y: 40, width: 1920, height: 420}, collapsedHeight: 60, positionPreset: 'top-center', edgeMarginPercent: 20});
        const twelveHeights = Array.from({length: 12}, () => 52);
        const h3 = computeViewportHeight({rowHeights: twelveHeights, maxVisibleRows: 3, spacing: 2, maxAvailableHeight: constrained.availableResultsHeight});
        const h12 = computeViewportHeight({rowHeights: twelveHeights, maxVisibleRows: 12, spacing: 2, maxAvailableHeight: constrained.availableResultsHeight});
        assertEqual(h3, 160);
        assert(h12 <= constrained.availableResultsHeight, '12-row viewport clamped to work-area headroom');
    });

    await runTest('resolveTargetMonitor handles connector fallback, legacy index, lock, and label formatting', () => {
        const monitors = [
            {index: 0, connector: 'DP-1', x: 0, y: 0, width: 2560, height: 1440},
            {index: 1, connector: 'DP-2', x: 2560, y: 0, width: 1920, height: 1080},
        ];

        // Connected connector resolves directly.
        const byConn = resolveTargetMonitor({
            mode: 'connector',
            monitorConnector: 'DP-2',
            monitors,
            currentMonitorIndex: 0,
            primaryMonitorIndex: 0,
        });
        assertEqual(byConn.monitor.connector, 'DP-2');
        assertEqual(byConn.usedFallback, false);

        // Disconnected connector falls back without mutating preferred connector.
        const disconnected = resolveTargetMonitor({
            mode: 'connector',
            monitorConnector: 'HDMI-1',
            monitors,
            currentMonitorIndex: 1,
            primaryMonitorIndex: 0,
        });
        assertEqual(disconnected.monitor.connector, 'DP-2');
        assertEqual(disconnected.usedFallback, true);

        // Preferred monitor restored when reconnected.
        const reconnected = resolveTargetMonitor({
            mode: 'connector',
            monitorConnector: 'HDMI-1',
            monitors: [...monitors, {index: 2, connector: 'HDMI-1', x: -1920, y: 0, width: 1920, height: 1080}],
            currentMonitorIndex: 0,
            primaryMonitorIndex: 0,
        });
        assertEqual(reconnected.monitor.connector, 'HDMI-1');
        assertEqual(reconnected.usedFallback, false);

        // Legacy index fallback.
        const badIndex = resolveTargetMonitor({
            mode: 'index',
            monitorIndex: 5,
            monitors,
            currentMonitorIndex: 0,
            primaryMonitorIndex: 0,
        });
        assertEqual(badIndex.monitor.index, 0);
        assertEqual(badIndex.usedFallback, true);

        // 'current' monitor stays locked while open even if pointer moves.
        const locked = resolveTargetMonitor({
            mode: 'current',
            monitors,
            currentMonitorIndex: 1,
            primaryMonitorIndex: 0,
            lockedMonitor: {index: 0, connector: 'DP-1'},
        });
        assertEqual(locked.monitor.connector, 'DP-1');

        // Monitor label formatting avoids repeated manufacturer prefix and disambiguates duplicates.
        assertEqual(
            formatMonitorLabel({manufacturer: 'MSI', model: 'MAG 273Q X24', connector: 'DP-1'}),
            'MSI MAG 273Q X24 (DP-1)',
        );
        assertEqual(
            formatMonitorLabel({manufacturer: 'Dell', model: 'Dell U2723QE', connector: 'DP-2'}),
            'Dell U2723QE (DP-2)',
        );
        assertEqual(
            formatMonitorLabel({manufacturer: 'LG', model: 'UltraGear', connector: 'DP-1', width: 2560, height: 1440, duplicateBaseName: true}),
            'LG UltraGear (DP-1) — 2560×1440',
        );
    });

    await runTest('legacy presets, resetPositionSettings, and upward navigation/scroll math behave correctly', () => {
        // Legacy preset compatibility.
        assertEqual(normalizeAnchor('top'), 'top-center');
        assertEqual(normalizeAnchor('center'), 'center');
        assertEqual(normalizeAnchor('custom'), 'top-center');
        assertEqual(getExpansionDirection('bottom-right'), 'up');
        assertEqual(getExpansionDirection('top'), 'down');

        const legacyCustomGeom = computeAnchorGeometry({
            workArea: {x: 0, y: 32, width: 1920, height: 1048},
            collapsedHeight: 60,
            positionPreset: 'custom',
            edgeMarginPercent: 25,
            offsetY: 120,
        });
        assertEqual(legacyCustomGeom.entryY, 32 + 120, 'legacy custom uses 0% edge margin plus offsetY');

        // Reset Position resets ONLY the 7 positioning keys and preserves all others.
        const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
        const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false,
        );
        const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
        const backend = Gio.memory_settings_backend_new();
        const settings = new Gio.Settings({settings_schema: schema, backend});

        assertEqual(isPositionDefault(settings), true);
        settings.set_strv('toggle-shortcut', ['<Alt>space']);
        settings.set_int('width', 800);
        settings.set_int('max-visible-results', 9);
        settings.set_boolean('show-result-descriptions', false);
        settings.set_boolean('close-on-outside-click', false);

        settings.set_string('monitor-mode', 'connector');
        settings.set_string('monitor-connector', 'DP-2');
        settings.set_int('monitor-index', 2);
        settings.set_string('position-preset', 'bottom-right');
        settings.set_int('top-margin-percent', 22);
        settings.set_int('offset-x', 45);
        settings.set_int('offset-y', -30);
        assertEqual(isPositionDefault(settings), false);

        resetPositionSettings(settings);
        assertEqual(isPositionDefault(settings), true);
        assertEqual(POSITION_SETTING_KEYS.length, 7);
        assertEqual(settings.get_string('monitor-mode'), 'current');
        assertEqual(settings.get_string('monitor-connector'), '');
        assertEqual(settings.get_int('monitor-index'), 0);
        assertEqual(settings.get_string('position-preset'), 'top-center');
        assertEqual(settings.get_int('top-margin-percent'), 15);
        assertEqual(settings.get_int('offset-x'), 0);
        assertEqual(settings.get_int('offset-y'), 0);

        // Non-positioning settings must remain untouched.
        assertEqual(settings.get_strv('toggle-shortcut'), ['<Alt>space']);
        assertEqual(settings.get_int('width'), 800);
        assertEqual(settings.get_int('max-visible-results'), 9);
        assertEqual(settings.get_boolean('show-result-descriptions'), false);
        assertEqual(settings.get_boolean('close-on-outside-click'), false);

        // Legacy 'top' and 'custom' remain valid schema choices.
        settings.set_string('position-preset', 'top');
        assertEqual(settings.get_string('position-preset'), 'top');
        settings.set_string('position-preset', 'custom');
        assertEqual(settings.get_string('position-preset'), 'custom');

        // Upward expansion navigation mapping & scroll defaults.
        assertEqual(computeNextLogicalIndex({currentIndex: 0, count: 4, direction: 'down', expandDirection: 'down'}), 1);
        assertEqual(computeNextLogicalIndex({currentIndex: 0, count: 4, direction: 'up', expandDirection: 'down'}), 3);

        // In upward expansion, logical 0 sits at the bottom next to entry:
        // pressing Up moves away from entry (0 -> 1 -> 2 -> 3 -> 0);
        // pressing Down moves toward entry (0 -> 3 -> 2 -> 1 -> 0).
        assertEqual(computeNextLogicalIndex({currentIndex: 0, count: 4, direction: 'up', expandDirection: 'up'}), 1);
        assertEqual(computeNextLogicalIndex({currentIndex: 3, count: 4, direction: 'up', expandDirection: 'up'}), 0);
        assertEqual(computeNextLogicalIndex({currentIndex: 0, count: 4, direction: 'down', expandDirection: 'up'}), 3);
        assertEqual(computeNextLogicalIndex({currentIndex: 2, count: 4, direction: 'down', expandDirection: 'up'}), 1);
        assertEqual(computeNextLogicalIndex({currentIndex: 0, count: 0, direction: 'up', expandDirection: 'up'}), -1);

        // Default scroll positions and clamping in both directions.
        assertEqual(computeDefaultScrollValue({expandDirection: 'down', upper: 646, pageSize: 268}), 0);
        assertEqual(computeDefaultScrollValue({expandDirection: 'up', upper: 646, pageSize: 268}), 378);
        assertEqual(computeDefaultScrollValue({expandDirection: 'up', upper: 200, pageSize: 268}), 0);
        assertEqual(computeScrollTarget({current: 378, pageSize: 268, upper: 646, itemTop: 590, itemBottom: 642}), null);
        assertEqual(computeScrollTarget({current: 378, pageSize: 268, upper: 646, itemTop: 100, itemBottom: 152}), 100);
    });

    await runTest('providerConfig enforces GNOME privacy rules, custom ordering, and preserves hidden preferences', () => {
        const discovered = [
            {id: 'org.gnome.Settings.desktop', name: 'Settings', defaultEnabled: true, parentalAllowed: true},
            {id: 'org.gnome.Nautilus.desktop', name: 'Files', defaultEnabled: true, parentalAllowed: true},
            {id: 'org.gnome.Calculator.desktop', name: 'Calculator', defaultEnabled: true, parentalAllowed: true},
            {id: 'org.gnome.Characters.desktop', name: 'Characters', defaultEnabled: true, parentalAllowed: true},
            {id: 'org.gnome.Weather.desktop', name: 'Weather', defaultEnabled: false, parentalAllowed: true},
            {id: 'org.gnome.Boxes.desktop', name: 'Boxes', defaultEnabled: true, parentalAllowed: false},
            // Duplicate entry must be ignored.
            {id: 'org.gnome.Nautilus.desktop', name: 'Files Duplicate', defaultEnabled: true, parentalAllowed: true},
        ];

        // Default GNOME sync respects disabled, defaultDisabled, and parental controls.
        const syncPlan = resolveRemoteProviderPlan({
            discoveredProviders: discovered,
            gnomeSettings: {
                disableExternal: false,
                disabled: ['org.gnome.Characters.desktop'],
                enabled: [],
                sortOrder: ['org.gnome.Settings.desktop', 'org.gnome.Nautilus.desktop'],
            },
            lumonSettings: {
                followGnome: true,
                disabledProviders: ['org.gnome.Calculator.desktop'],
                providerOrder: ['org.gnome.Calculator.desktop', 'org.gnome.Nautilus.desktop'],
            },
        });
        assertEqual(
            syncPlan.activeIds,
            ['org.gnome.Settings.desktop', 'org.gnome.Nautilus.desktop', 'org.gnome.Calculator.desktop'],
            'sync mode ignores custom disable/order while preserving GNOME privacy rules',
        );
        assertEqual(
            syncPlan.all.find(p => p.id === 'org.gnome.Characters.desktop').restrictionReason,
            'gnome-disabled',
        );
        assertEqual(
            syncPlan.all.find(p => p.id === 'org.gnome.Boxes.desktop').restrictionReason,
            'parental-controls',
        );

        // Switching to custom mode applies saved custom order and disables,
        // ignores duplicates/unknowns, appends newly discovered providers, and
        // never bypasses GNOME-disabled or parental-control restrictions.
        const customPlan = resolveRemoteProviderPlan({
            discoveredProviders: discovered,
            gnomeSettings: {
                disableExternal: false,
                disabled: ['org.gnome.Characters.desktop'],
                enabled: [],
                sortOrder: ['org.gnome.Settings.desktop', 'org.gnome.Nautilus.desktop'],
            },
            lumonSettings: {
                followGnome: false,
                disabledProviders: ['org.gnome.Calculator.desktop', 'org.gnome.Characters.desktop'],
                providerOrder: [
                    'unknown.desktop',
                    'org.gnome.Nautilus.desktop',
                    'org.gnome.Nautilus.desktop',
                    'org.gnome.Settings.desktop',
                ],
            },
        });
        assertEqual(
            customPlan.activeIds,
            ['org.gnome.Nautilus.desktop', 'org.gnome.Settings.desktop'],
            'custom order and disable apply without bypassing GNOME restrictions',
        );
        assertEqual(
            customPlan.all[0].id,
            'org.gnome.Nautilus.desktop',
            'custom order places Nautilus before Settings',
        );
        assertEqual(
            customPlan.all[1].id,
            'org.gnome.Settings.desktop',
        );

        // Newly discovered provider appends after custom-ordered items without disrupting order.
        const withNew = resolveRemoteProviderPlan({
            discoveredProviders: [
                ...discovered,
                {id: 'org.gnome.clocks.desktop', name: 'Clocks', defaultEnabled: true, parentalAllowed: true},
            ],
            gnomeSettings: {disableExternal: false, disabled: [], enabled: [], sortOrder: []},
            lumonSettings: {
                followGnome: false,
                disabledProviders: [],
                providerOrder: ['org.gnome.Nautilus.desktop', 'org.gnome.Settings.desktop'],
            },
        });
        assertEqual(withNew.activeIds[0], 'org.gnome.Nautilus.desktop');
        assertEqual(withNew.activeIds[1], 'org.gnome.Settings.desktop');
        assert(withNew.activeIds.includes('org.gnome.clocks.desktop'));

        // Global disable-external disables all remote providers regardless of custom settings.
        const globalOff = resolveRemoteProviderPlan({
            discoveredProviders: discovered,
            gnomeSettings: {disableExternal: true, disabled: [], enabled: ['org.gnome.Weather.desktop'], sortOrder: []},
            lumonSettings: {followGnome: false, disabledProviders: [], providerOrder: []},
        });
        assertEqual(globalOff.activeIds, [], 'disable-external blocks all remote providers');
        assertEqual(globalOff.all[0].restrictionReason, 'gnome-external-disabled');

        // Reordering and toggling preserve temporarily unavailable provider IDs.
        const reordered = reorderProviderList(
            ['a.desktop', 'b.desktop', 'c.desktop'],
            ['temp-missing.desktop', 'b.desktop', 'a.desktop'],
            2,
            0,
        );
        assertEqual(reordered, ['c.desktop', 'a.desktop', 'b.desktop', 'temp-missing.desktop']);

        const disabledNext = toggleDisabledProvider(['temp-missing.desktop'], 'a.desktop', false);
        assertEqual(disabledNext, ['temp-missing.desktop', 'a.desktop']);
        const enabledNext = toggleDisabledProvider(disabledNext, 'a.desktop', true);
        assertEqual(enabledNext, ['temp-missing.desktop']);

        // Per-provider result limit clamp.
        assertEqual(DEFAULT_MAX_RESULTS_PER_PROVIDER, 5);
        assertEqual(clampMaxResultsPerProvider(0), 1);
        assertEqual(clampMaxResultsPerProvider(99), 20);
        assertEqual(clampMaxResultsPerProvider(NaN), 5);
    });

    await runTest('queryParser handles disabled prefixes, all four prefixes, whitespace, prefix-only, and unknown prefixes', () => {
        assertEqual(PREFIX_LIST.length, 4);

        // Disabled by default: treats @firefox literally.
        const off = parseSearchQuery('@firefox', {enablePrefixes: false});
        assertEqual(off.isPrefixed, false);
        assertEqual(off.terms, ['@firefox']);
        assertEqual(off.categoryKey, 'global');

        // All four recognized prefixes + whitespace trimming.
        const apps = parseSearchQuery('  @ firefox  ', {enablePrefixes: true});
        assertEqual(apps.isPrefixed, true);
        assertEqual(apps.category, 'applications');
        assertEqual(apps.localFilter, 'apps-only');
        assertEqual(apps.terms, ['firefox']);

        const files = parseSearchQuery('/battle', {enablePrefixes: true});
        assertEqual(files.targetProviderIds, ['org.gnome.Nautilus.desktop']);
        assertEqual(files.terms, ['battle']);

        const calc = parseSearchQuery('= 125 * 4', {enablePrefixes: true});
        assertEqual(calc.targetProviderIds, ['org.gnome.Calculator.desktop']);
        assertEqual(calc.terms, ['125', '*', '4']);

        const settings = parseSearchQuery(': bluetooth', {enablePrefixes: true});
        assertEqual(settings.targetProviderIds, ['org.gnome.Settings.desktop']);
        assertEqual(settings.terms, ['bluetooth']);

        // Prefix-only input shows contextual hint and never triggers unrestricted search.
        const prefixOnly = parseSearchQuery('=', {enablePrefixes: true});
        assertEqual(prefixOnly.isPrefixOnly, true);
        assertEqual(prefixOnly.hint, 'Enter a calculation…');
        assertEqual(prefixOnly.terms, []);

        // Unrecognized leading symbol stays a normal global search.
        const unknown = parseSearchQuery('#hashtag', {enablePrefixes: true});
        assertEqual(unknown.isPrefixed, false);
        assertEqual(unknown.terms, ['#hashtag']);
    });

    await runTest('SearchController isolates targeted prefixes, blocks unavailable providers, and handles local/empty states', async () => {
        const calls = [];
        const events = [];

        const appProvider = {
            id: 'applications',
            isRemote: false,
            async search(terms, _cancellable, prevIds, options) {
                calls.push({id: 'applications', terms, prevIds, options});
                if (options?.localFilter === 'apps-only')
                    return {ids: ['firefox.desktop'], items: [makeItem('applications', 'firefox.desktop', 'Firefox')]};
                return {
                    ids: ['firefox.desktop', 'lock-screen'],
                    items: [
                        makeItem('applications', 'firefox.desktop', 'Firefox'),
                        makeItem('applications', 'lock-screen', 'Lock'),
                    ],
                };
            },
        };
        const calcProvider = {
            id: 'org.gnome.Calculator.desktop',
            isRemote: true,
            async search(terms, _cancellable, prevIds) {
                calls.push({id: 'calculator', terms, prevIds});
                return {
                    ids: ['expr'],
                    items: [{
                        ...makeItem('org.gnome.Calculator.desktop', 'expr', '500'),
                        clipboardText: '500',
                    }],
                };
            },
        };
        const settingsProvider = {
            id: 'org.gnome.Settings.desktop',
            isRemote: true,
            async search(terms) {
                calls.push({id: 'settings', terms});
                return {
                    ids: ['bt'],
                    items: [makeItem('org.gnome.Settings.desktop', 'bt', 'Bluetooth')],
                };
            },
        };

        const controller = new SearchController(
            [appProvider, calcProvider, settingsProvider],
            {onResults: payload => events.push(payload)},
            {
                remoteDebounceMs: 0,
                remoteAggregateMs: 0,
                enableSearchPrefixes: true,
                localCapabilities: {searchApplications: true, searchSystemActions: true},
            },
        );

        // @firefox targets applications only with apps-only filter; remotes untouched.
        controller.search('@firefox');
        await delay(15);
        assertEqual(calls.length, 1);
        assertEqual(calls[0].id, 'applications');
        assertEqual(calls[0].options.localFilter, 'apps-only');
        assertEqual(events[events.length - 1].items.length, 1);

        // =125*4 targets calculator only, preserves clipboardText, clears prior subsearch.
        calls.length = 0;
        controller.search('=125*4');
        await delay(15);
        assertEqual(calls.length, 1);
        assertEqual(calls[0].id, 'calculator');
        assertEqual(calls[0].prevIds, null, 'category switch must clear previous subsearch IDs');
        assertEqual(events[events.length - 1].items[0].clipboardText, '500');

        // Prefix-only emits hint without dispatching providers.
        calls.length = 0;
        controller.search('/');
        await delay(10);
        assertEqual(calls.length, 0);
        assertEqual(events[events.length - 1].statusMessage, 'File search is unavailable');

        // /document when Nautilus is unavailable never leaks to unrelated providers.
        calls.length = 0;
        controller.search('/document');
        await delay(15);
        assertEqual(calls.length, 0, 'unavailable targeted provider must not leak to others');
        assertEqual(events[events.length - 1].statusMessage, 'File search is unavailable');

        // Switching from category A to B marks categoryChanged and drops handover rows.
        const pcEvents = [];
        const pc = new PresentationController({onPresent: snap => pcEvents.push(snap)});
        const q1Seq = 1;
        pc.onSearchUpdate({
            query: 'firefox',
            querySeq: q1Seq,
            items: [{...makeItem('applications', 'firefox.desktop', 'Firefox'), querySeq: q1Seq}],
            isNewQuery: true,
            isPending: false,
        });
        pc.onSearchUpdate({
            query: 'bluetooth',
            querySeq: 2,
            items: [],
            isNewQuery: true,
            isPending: true,
            categoryChanged: true,
        });
        assertEqual(pcEvents[pcEvents.length - 1].displayItems.length, 0, 'category change clears stale handover');
        assertEqual(
            executeActivation({
                item: {...makeItem('applications', 'firefox.desktop', 'Firefox'), querySeq: q1Seq},
                isOpen: true,
                expectedQuerySeq: 2,
            }),
            false,
            'stale item from previous category must be rejected',
        );

        // Local apps disabled blocks @firefox cleanly.
        controller.setProviders([calcProvider], {
            localCapabilities: {searchApplications: false, searchSystemActions: true},
            needsRequery: false,
        });
        calls.length = 0;
        controller.search('@firefox');
        await delay(15);
        assertEqual(calls.length, 0);
        assertEqual(events[events.length - 1].statusMessage, 'Application search is unavailable');

        // All providers disabled shows "No search providers enabled".
        controller.setProviders([], {
            localCapabilities: {searchApplications: false, searchSystemActions: false},
            needsRequery: false,
        });
        controller.search('anything');
        await delay(15);
        assertEqual(events[events.length - 1].statusMessage, 'No search providers enabled');

        pc.destroy();
        controller.destroy();
    });

    await runTest('resetAllLumonSettings resets all 22 Lumon keys cleanly without leaving delay stuck', () => {
        const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
        const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false,
        );
        const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
        const backend = Gio.memory_settings_backend_new();
        const settings = new Gio.Settings({settings_schema: schema, backend});

        settings.set_strv('toggle-shortcut', ['<Alt>space']);
        settings.set_string('theme', 'yaru-dark');
        settings.set_string('search-field-shape', 'rounded');
        settings.set_string('outer-corner-style', 'soft');
        settings.set_int('width', 900);
        settings.set_int('max-visible-results', 10);
        settings.set_boolean('show-result-descriptions', false);
        settings.set_boolean('close-on-outside-click', false);
        settings.set_string('monitor-mode', 'connector');
        settings.set_string('monitor-connector', 'DP-2');
        settings.set_string('position-preset', 'bottom-right');
        settings.set_int('top-margin-percent', 25);
        settings.set_int('offset-x', 80);
        settings.set_int('offset-y', -40);
        settings.set_boolean('follow-gnome-search-settings', false);
        settings.set_boolean('search-applications', false);
        settings.set_boolean('search-system-actions', false);
        settings.set_strv('disabled-providers', ['org.gnome.Characters.desktop']);
        settings.set_strv('provider-order', ['org.gnome.Calculator.desktop']);
        settings.set_int('max-results-per-provider', 12);
        settings.set_boolean('enable-search-prefixes', true);

        const resetKeys = resetAllLumonSettings(settings);
        assertEqual(resetKeys.length, 22);
        assertEqual(settings.get_string('theme'), 'system');
        assertEqual(settings.get_string('search-field-shape'), 'pill');
        assertEqual(settings.get_string('outer-corner-style'), 'compact');
        assertEqual(settings.get_has_unapplied(), false, 'settings must not stay in delayed-apply mode');
        assertEqual(settings.get_strv('toggle-shortcut'), ['<Super>f']);
        assertEqual(settings.get_int('width'), 640);
        assertEqual(settings.get_int('max-visible-results'), 5);
        assertEqual(settings.get_boolean('show-result-descriptions'), true);
        assertEqual(settings.get_boolean('close-on-outside-click'), true);
        assertEqual(settings.get_string('monitor-mode'), 'current');
        assertEqual(settings.get_string('monitor-connector'), '');
        assertEqual(settings.get_string('position-preset'), 'top-center');
        assertEqual(settings.get_int('top-margin-percent'), 15);
        assertEqual(settings.get_int('offset-x'), 0);
        assertEqual(settings.get_int('offset-y'), 0);
        assertEqual(settings.get_boolean('follow-gnome-search-settings'), true);
        assertEqual(settings.get_boolean('search-applications'), true);
        assertEqual(settings.get_boolean('search-system-actions'), true);
        assertEqual(settings.get_strv('disabled-providers'), []);
        assertEqual(settings.get_strv('provider-order'), []);
        assertEqual(settings.get_int('max-results-per-provider'), 5);
        assertEqual(settings.get_boolean('enable-search-prefixes'), false);
    });

    await runTest('resets and batched writes never leave shared Gio.Settings in delayed-apply mode', () => {
        const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
        const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false,
        );
        const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
        const backend = Gio.memory_settings_backend_new();
        const shared = Gio.Settings.new_full(schema, backend, null);
        const observer = Gio.Settings.new_full(schema, backend, null);

        const observedChanges = [];
        const obsIds = [
            observer.connect('changed::width', () => observedChanges.push(['width', observer.get_int('width')])),
            observer.connect('changed::position-preset', () => observedChanges.push(['position-preset', observer.get_string('position-preset')])),
            observer.connect('changed::offset-x', () => observedChanges.push(['offset-x', observer.get_int('offset-x')])),
            observer.connect('changed::enable-search-prefixes', () => observedChanges.push(['enable-search-prefixes', observer.get_boolean('enable-search-prefixes')])),
        ];

        try {
            // 1. runBatchedSettings (used by positionPage multi-key writes)
            runBatchedSettings(shared, target => {
                target.set_string('position-preset', 'bottom-left');
                target.set_int('offset-x', 25);
            });
            assertEqual(shared.delay_apply, false, 'shared settings must stay immediate after runBatchedSettings');
            assertEqual(shared.get_has_unapplied(), false);
            assertEqual(observer.get_string('position-preset'), 'bottom-left');
            assertEqual(observer.get_int('offset-x'), 25);

            // 2. resetPositionSettings leaves unrelated settings intact and shared immediate
            shared.set_int('width', 780);
            resetPositionSettings(shared);
            assertEqual(shared.delay_apply, false, 'shared settings must stay immediate after resetPositionSettings');
            assertEqual(shared.get_has_unapplied(), false);
            assertEqual(observer.get_string('position-preset'), 'top-center');
            assertEqual(observer.get_int('offset-x'), 0);
            assertEqual(observer.get_int('width'), 780, 'resetPositionSettings must preserve unrelated width');

            // Subsequent write on shared propagates immediately to observer
            shared.set_int('offset-x', 42);
            assertEqual(shared.get_has_unapplied(), false);
            assertEqual(observer.get_int('offset-x'), 42, 'post-resetPositionSettings write must propagate immediately');

            // 3. resetAllLumonSettings resets all keys and leaves shared immediate
            shared.set_boolean('enable-search-prefixes', true);
            resetAllLumonSettings(shared);
            assertEqual(shared.delay_apply, false, 'shared settings must stay immediate after resetAllLumonSettings');
            assertEqual(shared.get_has_unapplied(), false);
            assertEqual(observer.get_int('width'), 640);
            assertEqual(observer.get_int('offset-x'), 0);
            assertEqual(observer.get_boolean('enable-search-prefixes'), false);

            // Subsequent write on shared propagates immediately to observer
            observedChanges.length = 0;
            shared.set_int('width', 900);
            shared.set_boolean('enable-search-prefixes', true);
            assertEqual(shared.delay_apply, false);
            assertEqual(shared.get_has_unapplied(), false);
            assertEqual(observer.get_int('width'), 900, 'post-resetAllLumonSettings write must propagate immediately');
            assertEqual(observer.get_boolean('enable-search-prefixes'), true);
            assertEqual(observedChanges, [
                ['width', 900],
                ['enable-search-prefixes', true],
            ], 'observer must receive immediate changed signals');
        } finally {
            for (const id of obsIds)
                observer.disconnect(id);
        }
    });

    await runTest('computeReorderTarget enforces boundaries and skips restricted providers', () => {
        const list = [
            {id: 'restricted-top.desktop', gnomeAllowed: false},
            {id: 'a.desktop', gnomeAllowed: true, effectiveEnabled: true},
            {id: 'restricted-mid.desktop', gnomeAllowed: false},
            {id: 'b.desktop', gnomeAllowed: true, effectiveEnabled: false},
            {id: 'c.desktop', gnomeAllowed: true, effectiveEnabled: true},
            {id: 'restricted-bot.desktop', gnomeAllowed: false},
        ];

        // Restricted providers are never movable.
        assertEqual(computeReorderTarget(list, 0, -1), null);
        assertEqual(computeReorderTarget(list, 0, 1), null);
        assertEqual(computeReorderTarget(list, 2, -1), null);
        assertEqual(computeReorderTarget(list, 5, -1), null);

        // First movable provider (index 1) cannot move above index 0 (restricted).
        assertEqual(computeReorderTarget(list, 1, -1), null, 'first movable must disable Move Up');
        // Moving down skips restricted-mid.desktop to index 3 (Lumon-disabled but allowed).
        assertEqual(computeReorderTarget(list, 1, 1), 3, 'Move Down skips restricted row');
        // Lumon-disabled provider (index 3) remains reorderable in both directions.
        assertEqual(computeReorderTarget(list, 3, -1), 1);
        assertEqual(computeReorderTarget(list, 3, 1), 4);
        // Last movable provider (index 4) cannot move past restricted-bot.desktop.
        assertEqual(computeReorderTarget(list, 4, 1), null, 'last movable must disable Move Down');
        assertEqual(computeReorderTarget(list, 4, -1), 3);

        // Out-of-bounds and invalid direction return null safely.
        assertEqual(computeReorderTarget(list, -1, 1), null);
        assertEqual(computeReorderTarget(list, 99, -1), null);
        assertEqual(computeReorderTarget(list, 1, 0), null);

        // Persisting order keeps restricted/disabled/hidden provider selections intact.
        const visibleIds = list.map(p => p.id);
        const reordered = reorderProviderList(visibleIds, ['uninstalled.desktop'], 1, 3);
        assertEqual(reordered[1], 'restricted-mid.desktop');
        assertEqual(reordered[2], 'b.desktop');
        assertEqual(reordered[3], 'a.desktop');
        assert(reordered.includes('uninstalled.desktop'), 'temporarily absent provider preserved');
    });

    await runTest('bundled SVG logo and About dialog comments preserve approved branding', () => {
        const iconPath = GLib.build_filenamev([
            GLib.get_current_dir(),
            'icons',
            'hicolor',
            'scalable',
            'apps',
            `${LUMON_ICON_NAME}.svg`,
        ]);
        const [ok, bytes] = GLib.file_get_contents(iconPath);
        assert(ok, 'bundled Lumon SVG asset must exist');
        const svg = new TextDecoder().decode(bytes);
        assert(svg.includes('<svg'), 'asset must be valid SVG markup');
        assert(svg.includes('viewBox="0 0 512 512"'), 'SVG must preserve 512x512 viewBox');
        assert(svg.includes('fill="#00777E"'), 'SVG must preserve approved petrol fill');
        assert(svg.includes('<path '), 'SVG must contain approved vector path');

        assertEqual(APPROVED_EASTER_EGG, 'Please enjoy each search result equally.');
        const comments = buildAboutComments('A <lightweight> & native search launcher.');
        assert(
            comments.includes('A &lt;lightweight&gt; &amp; native search launcher.'),
            'translated description must be safely markup-escaped',
        );
        assert(
            comments.includes('<i>Please enjoy each search result equally.</i>'),
            'approved phrase must appear italicized with exact wording and punctuation',
        );
    });

    await runTest('scripts/dev.sh cleans up isolated staging dirs and preserves exit codes (LUM-009)', async () => {
        const scriptPath = GLib.build_filenamev([GLib.get_current_dir(), 'tests', 'test_dev_sh.sh']);
        const proc = Gio.Subprocess.new(
            ['bash', scriptPath],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        );
        const [, stdout, stderr] = await new Promise((resolve, reject) => {
            proc.communicate_utf8_async(null, null, (source, res) => {
                try {
                    resolve(source.communicate_utf8_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        assert(proc.get_successful(), `test_dev_sh.sh failed:\n${stdout}\n${stderr}`);
    });

    await runTest('ExtensionLifecycle rolls back partial enable() failures, isolates cleanup, and degrades optional D-Bus (LUM-015)', () => {
        function makeHarness(failAt = null, throwInCleanup = null) {
            const log = [];
            const warnings = [];
            let nextSignal = 1;
            const connectedSignals = new Set();

            const maybeFail = (step, label) => {
                if (failAt === step)
                    throw new Error(`boom:${label}`);
            };
            const maybeCleanupFail = (step, label) => {
                if (throwInCleanup === step)
                    throw new Error(`cleanup-boom:${label}`);
            };

            const settings = {
                get_boolean: () => false,
                connect: () => {
                    maybeFail('connect-prefixes', 'connect-prefixes');
                    const id = nextSignal++;
                    connectedSignals.add(id);
                    log.push(`settings.connect:${id}`);
                    return id;
                },
                disconnect: id => {
                    maybeCleanupFail('connect-prefixes', 'connect-prefixes');
                    connectedSignals.delete(id);
                    log.push(`settings.disconnect:${id}`);
                },
            };

            const lifecycle = new ExtensionLifecycle({
                createSettings: () => {
                    log.push('settings.create');
                    return settings;
                },
                createProviderRegistry: () => {
                    maybeFail('providerRegistry', 'providerRegistry');
                    log.push('providerRegistry.create');
                    return {
                        getProviders: () => [],
                        getLocalCapabilities: () => ({searchApplications: true, searchSystemActions: true}),
                        destroy: () => {
                            maybeCleanupFail('providerRegistry', 'providerRegistry');
                            log.push('providerRegistry.destroy');
                        },
                    };
                },
                createSearchController: () => {
                    maybeFail('searchController', 'searchController');
                    log.push('searchController.create');
                    return {
                        setProviders: () => {},
                        setEnableSearchPrefixes: () => {},
                        destroy: () => {
                            maybeCleanupFail('searchController', 'searchController');
                            log.push('searchController.destroy');
                        },
                    };
                },
                createPositioner: () => {
                    maybeFail('positioner', 'positioner');
                    log.push('positioner.create');
                    return {
                        destroy: () => {
                            maybeCleanupFail('positioner', 'positioner');
                            log.push('positioner.destroy');
                        },
                    };
                },
                createOverlay: () => {
                    maybeFail('overlay', 'overlay');
                    log.push('overlay.create');
                    return {
                        isOpen: false,
                        open: () => true,
                        close: () => {},
                        reposition: () => {},
                        onProvidersChanged: () => {},
                        setSearchResults: () => {},
                        clearSearchResults: () => {},
                        destroy: () => {
                            maybeCleanupFail('overlay', 'overlay');
                            log.push('overlay.destroy');
                        },
                    };
                },
                createKeybindings: () => {
                    log.push('keybindings.create');
                    return {
                        enable: () => {
                            maybeFail('keybindings', 'keybindings');
                            log.push('keybindings.enable');
                        },
                        disable: () => {
                            maybeCleanupFail('keybindings', 'keybindings');
                            log.push('keybindings.disable');
                        },
                    };
                },
                createDbusPreview: () => ({
                    export: () => {
                        maybeFail('dbus', 'dbus');
                        log.push('dbus.export');
                    },
                    unexport: () => {
                        maybeCleanupFail('dbus', 'dbus');
                        log.push('dbus.unexport');
                    },
                }),
                getActionMode: () => 1,
                normalActionMode: 1,
                onWarn: msg => warnings.push(msg),
            });

            return {lifecycle, log, warnings, connectedSignals};
        }

        // Failure after each mandatory step preserves original error and rolls back prior resources.
        const cases = [
            {failAt: 'searchController', expected: ['providerRegistry.destroy']},
            {failAt: 'connect-prefixes', expected: ['searchController.destroy', 'providerRegistry.destroy']},
            {failAt: 'positioner', expected: ['settings.disconnect:1', 'searchController.destroy', 'providerRegistry.destroy']},
            {failAt: 'overlay', expected: ['settings.disconnect:1', 'searchController.destroy', 'providerRegistry.destroy', 'positioner.destroy']},
            {failAt: 'keybindings', expected: ['keybindings.disable', 'overlay.destroy', 'settings.disconnect:1', 'searchController.destroy', 'providerRegistry.destroy', 'positioner.destroy']},
        ];

        for (const c of cases) {
            const h = makeHarness(c.failAt);
            let caught = null;
            try {
                h.lifecycle.enable();
            } catch (e) {
                caught = e;
            }
            assert(caught !== null && caught.message === `boom:${c.failAt}`, `expected original error for ${c.failAt}`);
            assertEqual(h.connectedSignals.size, 0, `no leaked signals after failure at ${c.failAt}`);
            for (const step of c.expected)
                assert(h.log.includes(step), `expected cleanup step ${step} after failure at ${c.failAt}`);
            // Repeated disable() must be a safe no-op.
            const before = h.log.length;
            h.lifecycle.disable();
            assertEqual(h.log.length, before, `repeated disable() must be idempotent after ${c.failAt}`);
        }

        // Optional D-Bus export failure warns without throwing or disabling mandatory resources.
        const dbusFail = makeHarness('dbus');
        dbusFail.lifecycle.enable();
        assertEqual(dbusFail.warnings.length, 1, 'D-Bus failure must emit a single warning');
        assert(dbusFail.log.includes('keybindings.enable'), 'keybindings must remain active when D-Bus fails');
        assert(!dbusFail.log.includes('overlay.destroy'), 'overlay must stay alive when optional D-Bus fails');
        dbusFail.lifecycle.disable();
        assert(dbusFail.log.includes('overlay.destroy'), 'disable() still cleans up mandatory resources');
        assert(!dbusFail.log.includes('dbus.unexport'), 'failed D-Bus export must not be unexported');

        // Cleanup failure isolation preserves original initialization error and cleans remaining resources.
        const isolated = makeHarness('keybindings', 'overlay');
        let origErr = null;
        try {
            isolated.lifecycle.enable();
        } catch (e) {
            origErr = e;
        }
        assert(origErr !== null && origErr.message === 'boom:keybindings', 'cleanup failure must not mask original enable() error');
        assert(isolated.log.includes('providerRegistry.destroy'), 'providerRegistry must still be cleaned up if overlay.destroy throws');
        assert(isolated.log.includes('positioner.destroy'), 'positioner must still be cleaned up if overlay.destroy throws');
        assertEqual(isolated.connectedSignals.size, 0, 'settings signal must still disconnect if overlay.destroy throws');

        // Re-enabling after a failed enable() succeeds cleanly.
        let attempts = 0;
        const retry = new ExtensionLifecycle({
            createSettings: () => ({get_boolean: () => false, connect: () => 1, disconnect: () => {}}),
            createProviderRegistry: () => ({
                getProviders: () => [],
                getLocalCapabilities: () => ({searchApplications: true, searchSystemActions: true}),
                destroy: () => {},
            }),
            createSearchController: () => ({destroy: () => {}}),
            createPositioner: () => ({destroy: () => {}}),
            createOverlay: () => {
                if (++attempts === 1)
                    throw new Error('transient');
                return {isOpen: false, destroy: () => {}};
            },
            createKeybindings: () => ({enable: () => {}, disable: () => {}}),
            onWarn: () => {},
        });
        let firstFailed = false;
        try {
            retry.enable();
        } catch {
            firstFailed = true;
        }
        assert(firstFailed, 'first attempt should fail');
        retry.enable();
        retry.disable();
    });

    await runTest('OverlayState delegates modal focus to native stack and releases input immediately on close (LUM-016, LUM-017)', () => {
        function makeMockShellStack() {
            const stack = [];
            let currentFocus = {name: 'app-window', mapped: true};
            let popCount = 0;

            return {
                get focus() {
                    return currentFocus;
                },
                set focus(actor) {
                    currentFocus = actor;
                },
                get popCount() {
                    return popCount;
                },
                get depth() {
                    return stack.length;
                },
                pushModal(actor) {
                    const listeners = new Map();
                    let nextId = 1;
                    let revoked = false;
                    const grab = {
                        is_revoked: () => revoked,
                        revoke() {
                            revoked = true;
                            for (const fn of listeners.values())
                                fn();
                        },
                        connect(sig, fn) {
                            if (sig !== 'notify::revoked')
                                return 0;
                            const id = nextId++;
                            listeners.set(id, fn);
                            return id;
                        },
                        disconnect(id) {
                            listeners.delete(id);
                        },
                    };
                    stack.push({actor, grab, prevFocus: currentFocus});
                    currentFocus = actor;
                    return grab;
                },
                popModal(grab) {
                    const idx = stack.findIndex(r => r.grab === grab);
                    assert(idx >= 0, 'incorrect pop');
                    popCount++;
                    const rec = stack[idx];
                    if (idx === stack.length - 1) {
                        currentFocus = rec.prevFocus;
                    } else {
                        for (let i = stack.length - 1; i > idx; i--)
                            stack[i].prevFocus = stack[i - 1].prevFocus;
                    }
                    stack.splice(idx, 1);
                },
            };
        }

        // 1. Ordinary animated close: input released immediately, visual hide deferred, focus restored natively.
        const shell = makeMockShellStack();
        const state = new OverlayState();
        const interactiveLog = [];
        let closeCompleteCb = null;
        let finishedCount = 0;

        const opened = state.open({
            onSetInteractive: v => interactiveLog.push(v),
            onPrepareLayout: () => true,
            onAcquireGrab: () => shell.pushModal({name: 'lumon-backdrop'}),
            onReleaseGrab: g => shell.popModal(g),
            onBindRevoked: (g, shouldClose) => g.connect('notify::revoked', () => {
                if (shouldClose())
                    state.close({immediate: true, onReleaseGrab: gr => shell.popModal(gr)});
            }),
            onFocusEntry: () => {
                shell.focus = {name: 'lumon-entry'};
            },
        });
        assert(opened && state.isOpen && state.acceptInput, 'overlay should open interactive');
        assertEqual(shell.focus.name, 'lumon-entry');

        state.close({
            immediate: false,
            animateEnabled: true,
            onSetInteractive: v => interactiveLog.push(v),
            onReleaseGrab: g => shell.popModal(g),
            onDisconnectRevoked: (g, id) => g.disconnect(id),
            onStartCloseAnim: cb => {
                closeCompleteCb = cb;
            },
            onCompleteCloseAnim: () => {
                finishedCount++;
            },
        });
        assertEqual(state.isOpen, false, 'logically closed immediately');
        assertEqual(state.acceptInput, false, 'input picking disabled immediately during close fade');
        assertEqual(finishedCount, 0, 'visual hide deferred until animation completion');
        assertEqual(shell.focus.name, 'app-window', 'native popModal restores previous focus');

        // Repeated close() never releases grab twice.
        state.close({immediate: true, onReleaseGrab: g => shell.popModal(g)});
        assertEqual(shell.popCount, 1, 'grab must only be popped once');

        // Stale close callback after reopen must not hide or disable reopened overlay.
        const staleCb = closeCompleteCb;
        state.open({
            onSetInteractive: v => interactiveLog.push(v),
            onPrepareLayout: () => true,
            onAcquireGrab: () => shell.pushModal({name: 'lumon-backdrop'}),
            onReleaseGrab: g => shell.popModal(g),
            onFocusEntry: () => {
                shell.focus = {name: 'lumon-entry'};
            },
        });
        assert(state.isOpen && state.acceptInput, 'reopen restores interactivity');
        staleCb();
        assert(state.isOpen && state.acceptInput, 'stale close callback ignored after reopen');

        // 2. Higher-priority modal pushed above Lumon preserves higher modal's focus on close/destroy.
        const lockModal = {name: 'lock-screen'};
        shell.pushModal(lockModal);
        assertEqual(shell.focus, lockModal);
        state.close({
            immediate: true,
            onSetInteractive: v => interactiveLog.push(v),
            onReleaseGrab: g => shell.popModal(g),
        });
        assertEqual(shell.focus, lockModal, 'closing Lumon under lock screen must preserve lock screen focus');
        assertEqual(state.acceptInput, false);

        // 3. Externally revoked grab closes immediately without double-pop or focus override.
        const shellRevoke = makeMockShellStack();
        const stateRevoke = new OverlayState();
        let activeGrab = null;
        stateRevoke.open({
            onSetInteractive: () => {},
            onPrepareLayout: () => true,
            onAcquireGrab: () => {
                activeGrab = shellRevoke.pushModal({name: 'lumon-backdrop'});
                return activeGrab;
            },
            onReleaseGrab: g => shellRevoke.popModal(g),
            onBindRevoked: (g, shouldClose) => g.connect('notify::revoked', () => {
                if (shouldClose()) {
                    stateRevoke.close({
                        immediate: true,
                        onReleaseGrab: gr => shellRevoke.popModal(gr),
                        onDisconnectRevoked: (gr, id) => gr.disconnect(id),
                    });
                }
            }),
        });
        activeGrab.revoke();
        assertEqual(stateRevoke.isOpen, false, 'revoked grab closes overlay immediately');
        assertEqual(shellRevoke.popCount, 1, 'revoked grab popped exactly once');

        // 4. Failed modal acquisition aborts cleanly with acceptInput false.
        let aborted = false;
        const failState = new OverlayState();
        const ok = failState.open({
            onSetInteractive: () => {},
            onPrepareLayout: () => true,
            onAcquireGrab: () => {
                throw new Error('grab failed');
            },
            onAbort: () => {
                aborted = true;
            },
        });
        assertEqual(ok, false);
        assertEqual(aborted, true);
        assertEqual(failState.isOpen, false);
        assertEqual(failState.acceptInput, false);

        // 5. Outside pointer with closeOnOutsideClick=false consumes and refocuses while open.
        let refocused = false;
        const consumed = failState.handleOutsidePointer({
            closeOnOutsideClick: false,
            onRefocusEntry: () => {
                refocused = true;
            },
        });
        assertEqual(consumed, false, 'closed overlay must not consume outside pointer');
        assertEqual(refocused, false);

        const openState = new OverlayState();
        openState.open({onPrepareLayout: () => true, onAcquireGrab: () => shellRevoke.pushModal({name: 'lumon'})});
        assert(openState.handleOutsidePointer({
            closeOnOutsideClick: false,
            onRefocusEntry: () => {
                refocused = true;
            },
        }));
        assert(refocused, 'open overlay with close-on-outside-click=false refocuses entry');
        assert(openState.isOpen);

        // 6. Successful activation releases grab/input before activate callback runs.
        const actOrder = [];
        let grabbed = true;
        const activated = executeActivation({
            item: {
                key: 'a',
                providerId: 'applications',
                id: 'app.desktop',
                querySeq: 1,
                activate: () => {
                    assertEqual(openState.isOpen, false, 'overlay must be closed during activate()');
                    assertEqual(openState.acceptInput, false, 'input must be released during activate()');
                    assertEqual(grabbed, false, 'grab must be released during activate()');
                    actOrder.push('activate');
                },
            },
            isOpen: openState.isOpen,
            expectedQuerySeq: 1,
            onClose: () => {
                openState.close({
                    immediate: true,
                    onReleaseGrab: g => {
                        grabbed = false;
                        shellRevoke.popModal(g);
                        actOrder.push('popModal');
                    },
                });
            },
        });
        assert(activated);
        assertEqual(actOrder, ['popModal', 'activate']);
    });

    await runTest('ParentalControlsClient handles UID, optional Malcontent, filtering, fail-closed errors, and cancellation (LUM-005)', async () => {
        const currentUid = getCurrentUid();
        assert(Number.isInteger(currentUid) && currentUid >= 0, 'getCurrentUid() must return valid non-negative guint32');

        function makeManagerError(code) {
            const err = new Error(`mock-error:${code}`);
            err.code = code;
            err.matches = (_domain, targetCode) => targetCode === code;
            return err;
        }

        function makeMockMalcontent(fetchImpl) {
            const listeners = new Map();
            let nextId = 1;
            const calls = [];
            let disconnected = 0;

            class MockManager {
                constructor() {
                    this.connected = true;
                }

                get_app_filter_async(uid, flags, cancellable) {
                    calls.push({uid, flags, cancellable});
                    return fetchImpl(uid, flags, cancellable);
                }

                connect(signal, cb) {
                    const id = nextId++;
                    listeners.set(id, {signal, cb});
                    return id;
                }

                disconnect(id) {
                    disconnected++;
                    listeners.delete(id);
                }
            }

            return {
                Malcontent: {
                    Manager: MockManager,
                    ManagerError: {DISABLED: 4, PERMISSION_DENIED: 2},
                    ManagerGetValueFlags: {NONE: 0},
                },
                calls,
                emitChanged: uid => {
                    for (const entry of [...listeners.values()]) {
                        if (entry.signal === 'app-filter-changed')
                            entry.cb(null, uid);
                    }
                },
                get listenerCount() {
                    return listeners.size;
                },
                get disconnected() {
                    return disconnected;
                },
            };
        }

        // 1. Malcontent genuinely missing -> unavailable (permissive, zero warning spam).
        const missingWarnings = [];
        const missing = new ParentalControlsClient({
            getUid: () => 1000,
            importMalcontent: async () => {
                const err = new Error('Typelib file for namespace Malcontent not found');
                err.name = 'ImportError';
                throw err;
            },
            onWarn: msg => missingWarnings.push(msg),
        });
        assertEqual(missing.status, 'pending');
        assertEqual(missing.isAppAllowed({get_id: () => 'any.desktop'}), false, 'pending must fail closed');
        await missing.start();
        assertEqual(missing.status, 'unavailable');
        assertEqual(missing.isAppAllowed({get_id: () => 'any.desktop'}), true);
        assertEqual(missingWarnings.length, 0);
        missing.destroy();

        // 2. Parental controls globally disabled -> disabled (permissive, zero warning spam).
        const disabledWarnings = [];
        const disabledMock = makeMockMalcontent(async () => {
            throw makeManagerError(4);
        });
        const disabled = new ParentalControlsClient({
            getUid: () => 1000,
            importMalcontent: async () => disabledMock.Malcontent,
            getSystemBus: async () => ({}),
            onWarn: msg => disabledWarnings.push(msg),
        });
        await disabled.start();
        assertEqual(disabled.status, 'disabled');
        assertEqual(disabled.isAppAllowed({get_id: () => 'any.desktop'}), true);
        assertEqual(disabledMock.calls[0].uid, 1000, 'real UID must be passed (never -1)');
        assertEqual(disabledWarnings.length, 0);
        disabled.destroy();

        // 3. Ready filter allows permitted apps, blocks restricted apps, fails closed on throw,
        //    refreshes only on matching UID, and discards stale responses.
        let allowRestricted = false;
        let evalThrow = false;
        const warnings = [];
        const events = [];
        const mock = makeMockMalcontent(async () => ({
            is_appinfo_allowed: info => {
                const id = info.get_id();
                if (id === 'throw.desktop' && evalThrow)
                    throw new Error('eval failure');
                if (id === 'blocked.desktop')
                    return allowRestricted;
                return true;
            },
        }));
        const client = new ParentalControlsClient({
            getUid: () => 1000,
            importMalcontent: async () => mock.Malcontent,
            getSystemBus: async () => ({}),
            onChanged: status => events.push(status),
            onWarn: msg => warnings.push(msg),
        });
        await client.start();
        assertEqual(client.status, 'ready');
        assertEqual(mock.calls[0].uid, 1000);
        assertEqual(client.isAppAllowed({get_id: () => 'allowed.desktop'}), true);
        assertEqual(client.isAppAllowed({get_id: () => 'blocked.desktop'}), false);

        evalThrow = true;
        assertEqual(client.isAppAllowed({get_id: () => 'throw.desktop'}), false, 'per-app evaluation error must fail closed');
        assertEqual(warnings.length, 1);

        // Non-matching UID signal is ignored.
        const callsBefore = mock.calls.length;
        mock.emitChanged(2000);
        assertEqual(mock.calls.length, callsBefore, 'unrelated UID must not trigger refresh');

        // Matching UID signal refreshes filter cleanly.
        allowRestricted = true;
        mock.emitChanged(1000);
        await delay(10);
        assertEqual(mock.calls.length, callsBefore + 1);
        assertEqual(client.isAppAllowed({get_id: () => 'blocked.desktop'}), true);

        // Discover omits restricted providers entirely and respects pending/error states.
        const tmpDir = GLib.dir_make_tmp('lumon-pc-test-XXXXXX');
        try {
            const writeIni = (name, desktopId, busName, objectPath) => {
                const path = GLib.build_filenamev([tmpDir, name]);
                const body = `[Shell Search Provider]\nDesktopId=${desktopId}\nBusName=${busName}\nObjectPath=${objectPath}\n`;
                GLib.file_set_contents(path, body);
            };
            writeIni('allowed.ini', 'allowed.desktop', 'org.example.Allowed', '/org/example/Allowed');
            writeIni('blocked.ini', 'blocked.desktop', 'org.example.Blocked', '/org/example/Blocked');

            const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
            const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
                schemaDir,
                Gio.SettingsSchemaSource.get_default(),
                false,
            );
            const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
            const settings = Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
            settings.set_boolean('follow-gnome-search-settings', false);
            settings.set_strv('disabled-providers', ['allowed.desktop']);

            const lookupAppInfo = desktopId => ({
                get_id: () => desktopId,
                get_name: () => desktopId === 'blocked.desktop' ? 'Secret App' : 'Allowed App',
                get_icon: () => null,
                should_show: () => true,
            });

            // Pending client exposes nothing.
            const pendingClient = new ParentalControlsClient({
                getUid: () => 1000,
                importMalcontent: () => new Promise(() => {}),
            });
            const pendingPlan = discoverRemoteProviders(settings, {
                parentalControls: pendingClient,
                providerDirs: [tmpDir],
                lookupAppInfo,
            });
            assertEqual(pendingPlan.status, 'pending');
            assertEqual(pendingPlan.all, [], 'pending status must never expose provider metadata');
            pendingClient.destroy();

            // Error client exposes nothing.
            const errWarnings = [];
            const errMock = makeMockMalcontent(async () => {
                throw makeManagerError(2);
            });
            const errClient = new ParentalControlsClient({
                getUid: () => 1000,
                importMalcontent: async () => errMock.Malcontent,
                getSystemBus: async () => ({}),
                onWarn: msg => errWarnings.push(msg),
            });
            await errClient.start();
            assertEqual(errClient.status, 'error');
            assertEqual(errWarnings.length, 1);
            const errPlan = discoverRemoteProviders(settings, {
                parentalControls: errClient,
                providerDirs: [tmpDir],
                lookupAppInfo,
            });
            assertEqual(errPlan.all, [], 'error status must never expose provider metadata');
            errClient.destroy();

            // Ready client filters blocked.desktop out completely while preserving disabled-providers.
            allowRestricted = false;
            const filteredPlan = discoverRemoteProviders(settings, {
                parentalControls: client,
                providerDirs: [tmpDir],
                lookupAppInfo,
            });
            assertEqual(filteredPlan.status, 'ready');
            assertEqual(filteredPlan.all.map(p => p.id), ['allowed.desktop'], 'restricted provider must be omitted');
            assertEqual(settings.get_strv('disabled-providers'), ['allowed.desktop'], 'disabled-providers preserved');
        } finally {
            for (const f of ['allowed.ini', 'blocked.ini']) {
                const p = GLib.build_filenamev([tmpDir, f]);
                try {
                    Gio.File.new_for_path(p).delete(null);
                } catch {
                    // Ignore cleanup error.
                }
            }
            try {
                Gio.File.new_for_path(tmpDir).delete(null);
            } catch {
                // Ignore cleanup error.
            }
        }

        // Destroy cancels in-flight async request and disconnects app-filter-changed.
        let resolveLate = null;
        let lateCancelled = false;
        let lateNotified = false;
        const lateMock = makeMockMalcontent((_uid, _flags, cancellable) => {
            cancellable.connect(() => {
                lateCancelled = true;
            });
            return new Promise(resolve => {
                resolveLate = resolve;
            });
        });
        const lateClient = new ParentalControlsClient({
            getUid: () => 1000,
            importMalcontent: async () => lateMock.Malcontent,
            getSystemBus: async () => ({}),
            onChanged: () => {
                lateNotified = true;
            },
        });
        const startPromise = lateClient.start();
        await delay(5);
        lateClient.destroy();
        assert(lateCancelled, 'destroy() must cancel in-flight parental control request');
        assertEqual(lateMock.listenerCount, 0, 'destroy() must disconnect app-filter-changed');
        resolveLate?.({is_appinfo_allowed: () => true});
        await startPromise;
        assertEqual(lateNotified, false, 'late response after destroy() must be ignored');

        // Stale async response discarded when a newer refresh supersedes it.
        const resolvers = [];
        const raceMock = makeMockMalcontent(() => new Promise(resolve => {
            resolvers.push(resolve);
        }));
        const raceClient = new ParentalControlsClient({
            getUid: () => 1000,
            importMalcontent: async () => raceMock.Malcontent,
            getSystemBus: async () => ({}),
        });
        const p1 = raceClient.start();
        await delay(5);
        const p2 = raceClient.refresh();
        await delay(5);
        // Resolve newer refresh first (blocks app), then stale request (allows app).
        resolvers[1]({is_appinfo_allowed: () => false});
        await p2;
        resolvers[0]({is_appinfo_allowed: () => true});
        await p1;
        assertEqual(raceClient.isAppAllowed({get_id: () => 'x.desktop'}), false, 'stale response must not overwrite newer filter');
        raceClient.destroy();

        client.destroy();
        assertEqual(mock.listenerCount, 0, 'client destroy disconnects listener');
    });

    await runTest('createProviderRow renders markup-sensitive external provider names literally (LUM-008)', async () => {
        const {default: Gtk} = await import('gi://Gtk?version=4.0');
        assert(Gtk.init_check(), 'GTK4 init_check should succeed in this environment');

        const {createProviderRow} = await import('../src/preferences/providerRow.js');
        const names = [
            'Files & Folders',
            'Search <Beta> v2',
            'App "Quoted" \'Single\'',
            '<b>Fake Bold</b> <span color="red">Tag</span>',
            'Café — 日本語 🔍',
        ];

        for (const name of names) {
            const {row, cleanup} = createProviderRow({
                provider: {
                    id: 'org.example.Markup.desktop',
                    name,
                    icon: null,
                    gnomeAllowed: true,
                    effectiveEnabled: true,
                    restrictionReason: null,
                },
                index: 0,
                upTarget: null,
                downTarget: null,
                interactive: true,
                gettext: text => text,
            });
            try {
                assertEqual(row.use_markup, false, `use_markup must be false for "${name}"`);
                assertEqual(row.title, name, `row.title must preserve literal text for "${name}"`);
                // Also verify no double-escaping occurred on the switch accessible label.
                const suffix = row.get_last_child?.();
                assert(suffix !== null, 'row must have built child hierarchy');
            } finally {
                cleanup();
            }
        }
    });

    await runTest('PresentationController treats isNewQuery as one-shot and bounds shrink-to-handover (LUM-002, LUM-011)', () => {
        const clock = makeFakeClock();
        const snaps = [];
        const pc = new PresentationController({
            handoverTimeoutMs: 200,
            shrinkHoldMs: 120,
            maxVisibleRows: 5,
            now: clock.now,
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onPresent: s => snaps.push(s),
        });

        const app0 = makeItem('applications', 'a0.desktop', 'App 0');
        const rem1 = makeItem('settings', 's1', 'Setting 1');

        // Initial results emit isNewQuery: true; narrowing starts shrink-hold with isNewQuery: true.
        pc.onSearchUpdate({query: 'a', querySeq: 1, items: [app0, rem1], isNewQuery: true, isPending: false});
        assertEqual(snaps[snaps.length - 1].isNewQuery, true);
        pc.onSearchUpdate({query: 'ap', querySeq: 2, items: [app0], isNewQuery: true, isPending: true});
        assertEqual(snaps[snaps.length - 1].isNewQuery, true);

        // Shrink-hold expiry must emit isNewQuery: false so manual selection is preserved.
        clock.advanceBy(120);
        assertEqual(snaps[snaps.length - 1].isNewQuery, false, 'shrink commit must not leak isNewQuery: true');
        assertEqual(snaps[snaps.length - 1].displayItems.length, 1);

        // Removing sole actionable provider while shrink tail is active hands off to bounded handover.
        pc.onSearchUpdate({query: 'a', querySeq: 3, items: [app0, rem1], isNewQuery: true, isPending: false});
        pc.onSearchUpdate({query: 'ap', querySeq: 4, items: [app0], isNewQuery: true, isPending: true});
        pc.onProvidersChanged(['settings']);
        assertEqual(snaps[snaps.length - 1].mode, 'handover');
        assertEqual(snaps[snaps.length - 1].isNewQuery, false, 'onProvidersChanged must not leak isNewQuery: true');
        assertEqual(snaps[snaps.length - 1].actionableItems.length, 0);
        assertEqual(snaps[snaps.length - 1].displayItems.length, 1);

        clock.advanceBy(200);
        assertEqual(snaps[snaps.length - 1].mode, 'pending', 'bounded handover must settle to pending');
        assertEqual(snaps[snaps.length - 1].isNewQuery, false, 'handover timeout must not leak isNewQuery: true');
        assertEqual(clock.pendingCount(), 0, 'no dangling shrink or handover timers');

        // Handover timeout on idle first search also emits isNewQuery: false.
        pc.onCleared();
        pc.onSearchUpdate({query: 'z', querySeq: 5, items: [], isNewQuery: true, isPending: true});
        clock.advanceBy(200);
        assertEqual(snaps[snaps.length - 1].mode, 'pending');
        assertEqual(snaps[snaps.length - 1].isNewQuery, false);

        pc.destroy();
    });

    await runTest('SearchController publishes remote-only pending, preserves status on reorder, avoids requery flash, and skips whitespace no-ops (LUM-001, LUM-012, LUM-013, LUM-014)', async () => {
        // LUM-001: Remote-only search publishes initial pending snapshot immediately.
        const remoteEvents = [];
        let remoteCalls = 0;
        const slowFiles = {
            id: 'org.gnome.Nautilus.desktop',
            isRemote: true,
            async search(terms) {
                remoteCalls++;
                await delay(30);
                return {ids: ['f1'], items: [makeItem('org.gnome.Nautilus.desktop', 'f1', terms.join(' '))]};
            },
        };
        const sc = new SearchController([slowFiles], {
            onResults: p => remoteEvents.push(p),
        }, {remoteDebounceMs: 25, remoteAggregateMs: 10, enableSearchPrefixes: true});

        sc.search('/doc');
        assertEqual(remoteEvents.length, 1, 'remote-only query must emit pending synchronously');
        assertEqual(remoteEvents[0].isNewQuery, true);
        assertEqual(remoteEvents[0].isPending, true);
        assertEqual(remoteEvents[0].items, []);
        assertEqual(remoteEvents[0].categoryChanged, true);

        // LUM-014: Semantically identical whitespace edits do not cancel, bump querySeq, or re-dispatch.
        const seqAfterDoc = sc.currentQuerySeq;
        sc.search('/doc ');
        sc.search('  /doc   ');
        assertEqual(sc.currentQuerySeq, seqAfterDoc, 'trailing/leading whitespace must not advance querySeq');
        assertEqual(remoteEvents.length, 1, 'whitespace no-op must not emit duplicate pending');
        await delay(80);
        assertEqual(remoteCalls, 1, 'whitespace no-op must not dispatch extra remote requests');
        assertEqual(remoteEvents[remoteEvents.length - 1].isPending, false);
        assertEqual(remoteEvents[remoteEvents.length - 1].items.length, 1);

        // Internal multiple-space normalization also counts as semantically identical.
        const callsBeforeSpaces = remoteCalls;
        sc.search('/a  b');
        const seqAB = sc.currentQuerySeq;
        sc.search('/a b');
        assertEqual(sc.currentQuerySeq, seqAB, 'internal space collapse must not advance querySeq');
        await delay(80);
        assertEqual(remoteCalls, callsBeforeSpaces + 1);

        // Force requery on setEnableSearchPrefixes still executes even for same raw query.
        sc.setEnableSearchPrefixes(false);
        await delay(80);
        assert(sc.currentQuerySeq > seqAB, 'toggling prefixes must force requery');

        // LUM-012: Reordering providers while contextual status is active preserves status message.
        const statusEvents = [];
        const pA = {id: 'a', isRemote: true, async search() { return {ids: [], items: []}; }};
        const pB = {id: 'b', isRemote: true, async search() { return {ids: [], items: []}; }};
        const scStatus = new SearchController([pA, pB], {
            onResults: p => statusEvents.push(p),
        }, {enableSearchPrefixes: true});
        scStatus.search('/');
        assertEqual(statusEvents.length, 1);
        assertEqual(statusEvents[0].statusMessage, 'File search is unavailable');
        scStatus.setProviders([pB, pA], {needsRequery: false});
        assertEqual(statusEvents.length, 1, 'reorder must not overwrite active status message with No results');

        // LUM-013: Pruning sole active provider while a requery is pending does not flash no-results.
        const pcSnaps = [];
        const pc = new PresentationController({onPresent: s => pcSnaps.push(s)});
        pc.onSearchUpdate({
            query: 'x',
            querySeq: 1,
            items: [makeItem('removed', 'r1', 'Removed')],
            isNewQuery: true,
            isPending: false,
        });
        pc.onProvidersChanged(['remaining'], {isRequerying: true});
        assertEqual(pcSnaps[pcSnaps.length - 1].mode, 'pending', 'must show pending instead of flashing no-results');

        pc.destroy();
        sc.destroy();
        scStatus.destroy();
    });

    await runTest('checkPointerMoved accumulates sub-threshold steps, mapMonitorConnectors tracks all monitors, and scrollbar resets cleanly (LUM-003, LUM-018, LUM-020)', () => {
        // LUM-020: Slow sub-pixel steps accumulate against baseline instead of resetting it.
        let s = checkPointerMoved(null, null, 10, 10, 1);
        assertEqual(s, {moved: false, nextX: 10, nextY: 10}, 'first event initializes baseline without moving');
        s = checkPointerMoved(s.nextX, s.nextY, 10.4, 10, 1);
        assertEqual(s, {moved: false, nextX: 10, nextY: 10}, '0.4px step keeps baseline');
        s = checkPointerMoved(s.nextX, s.nextY, 10.8, 10, 1);
        assertEqual(s, {moved: false, nextX: 10, nextY: 10}, '0.8px cumulative keeps baseline');
        s = checkPointerMoved(s.nextX, s.nextY, 11.2, 10, 1);
        assertEqual(s, {moved: true, nextX: 11.2, nextY: 10}, '1.2px cumulative triggers movement and updates baseline');

        // LUM-018: All monitor connectors are mapped even when savedConnector is empty,
        // preserving 'current' lock across hotplug index shifts.
        const mockManager = {
            get_monitors: () => [
                {get_connector: () => 'DP-1'},
                {get_connector: () => 'HDMI-1'},
            ],
            get_monitor_for_connector: c => (c === 'DP-1' ? 0 : c === 'HDMI-1' ? 1 : -1),
        };
        const mapped = mapMonitorConnectors(mockManager, '');
        assertEqual(mapped.get(0), 'DP-1');
        assertEqual(mapped.get(1), 'HDMI-1');

        const locked = {index: 1, connector: mapped.get(1)};
        const afterHotplug = [
            {index: 0, connector: 'HDMI-1', x: 0, y: 0, width: 1920, height: 1080},
            {index: 1, connector: 'DP-1', x: 1920, y: 0, width: 2560, height: 1440},
        ];
        const resolved = resolveTargetMonitor({
            mode: 'current',
            monitors: afterHotplug,
            currentMonitorIndex: 1,
            primaryMonitorIndex: 1,
            lockedMonitor: locked,
        });
        assertEqual(resolved.monitor.connector, 'HDMI-1', 'locked current monitor follows connector across index shift');

        // Fallback when get_monitors() is unavailable still tags savedConnector.
        const fallbackMap = mapMonitorConnectors({
            get_monitor_for_connector: c => (c === 'DP-2' ? 1 : -1),
        }, 'DP-2');
        assertEqual(fallbackMap.get(1), 'DP-2');

        // LUM-003: Re-syncing scrollable=true after reset() re-enables scrollbar reveal.
        const clock = makeFakeClock();
        const events = [];
        const sc = new ScrollbarVisibilityController({
            scheduleTimeout: clock.scheduleTimeout,
            clearTimeout: clock.clearTimeout,
            onVisibilityChange: evt => events.push(evt),
        });
        sc.setScrollable(true);
        sc.onUserScroll();
        assertEqual(sc.visible, true);
        sc.reset();
        assertEqual(sc.scrollable, false);
        assertEqual(sc.visible, false);
        sc.setScrollable(true);
        sc.onUserScroll();
        assertEqual(sc.visible, true, 'scrollbar must reveal again after reset() + resync');
        sc.destroy();
    });

    await runTest('shortcutUtils supports F13-F24, primary-modified Tab, and real schema conflict detection (LUM-024)', () => {
        // Bare F13 and F24 are accepted; bare Tab and Shift+Tab are rejected.
        assertEqual(
            validateShortcutInput({keyval: 0xffca, modifiers: 0, accelerator: 'F13', isValidAccel: true}),
            {valid: true, accelerator: 'F13'},
            'F13 should be accepted without modifiers',
        );
        assertEqual(
            validateShortcutInput({keyval: 0xffd5, modifiers: 0, accelerator: 'F24', isValidAccel: true}),
            {valid: true, accelerator: 'F24'},
            'F24 should be accepted without modifiers',
        );
        assertEqual(
            validateShortcutInput({keyval: 0xff09, modifiers: 0, accelerator: 'Tab', isValidAccel: false}).reason,
            'needs-modifier',
            'bare Tab must require a modifier',
        );
        assertEqual(
            validateShortcutInput({keyval: 0xfe20, modifiers: 1, accelerator: '<Shift>Tab', isValidAccel: false}).reason,
            'needs-modifier',
            'Shift+Tab without primary modifier must be rejected',
        );
        // Ctrl+Shift+Tab is allowed even though GTK marks Tab as isValidAccel=false.
        assertEqual(
            validateShortcutInput({
                keyval: 0xff09,
                modifiers: (1 << 2) | 1,
                accelerator: '<Shift><Control>Tab',
                isValidAccel: false,
            }),
            {valid: true, accelerator: '<Shift><Control>Tab'},
            'Ctrl+Shift+Tab should be accepted',
        );
        // ISO_Left_Tab with primary modifier is also accepted.
        assertEqual(
            validateShortcutInput({
                keyval: 0xfe20,
                modifiers: (1 << 2) | 1,
                accelerator: '<Shift><Control>Tab',
                isValidAccel: false,
            }),
            {valid: true, accelerator: '<Shift><Control>Tab'},
            'Ctrl+Shift+ISO_Left_Tab should be accepted',
        );

        // Compile a temporary isolated schema to test findShortcutConflict() non-vacuously.
        const tmpDir = GLib.dir_make_tmp('lumon-conflict-test-XXXXXX');
        try {
            const schemaId = 'org.gnome.shell.extensions.lumon.testconflict';
            const xml = `<?xml version="1.0" encoding="UTF-8"?>
<schemalist>
  <schema id="${schemaId}" path="/org/gnome/shell/extensions/lumon/testconflict/">
    <key name="switch-windows" type="as">
      <default>['&lt;Alt&gt;Tab']</default>
      <summary>Switch windows</summary>
    </key>
  </schema>
</schemalist>`;
            const xmlPath = GLib.build_filenamev([tmpDir, `${schemaId}.gschema.xml`]);
            GLib.file_set_contents(xmlPath, xml);

            const [, , , status] = GLib.spawn_sync(
                null,
                ['glib-compile-schemas', tmpDir],
                null,
                GLib.SpawnFlags.SEARCH_PATH,
                null,
            );
            assertEqual(status, 0, 'glib-compile-schemas should succeed');

            const schemaSource = Gio.SettingsSchemaSource.new_from_directory(tmpDir, null, false);
            const hit = findShortcutConflict('<Mod1>tab', {
                schemaSource,
                schemaIds: [schemaId],
            });
            assert(hit !== null, 'expected conflict detection for <Mod1>tab vs <Alt>Tab');
            assertEqual(hit.schemaId, schemaId);
            assertEqual(hit.key, 'switch-windows');
            assertEqual(hit.label, 'Switch windows');

            const miss = findShortcutConflict('<Super>f', {
                schemaSource,
                schemaIds: [schemaId],
            });
            assertEqual(miss, null, 'unrelated shortcut should not conflict');
        } finally {
            for (const name of ['org.gnome.shell.extensions.lumon.testconflict.gschema.xml', 'gschemas.compiled']) {
                try {
                    GLib.unlink(GLib.build_filenamev([tmpDir, name]));
                } catch {
                    // Ignore missing temp files.
                }
            }
            try {
                GLib.rmdir(tmpDir);
            } catch {
                // Ignore cleanup error.
            }
        }
    });

    await runTest('scanRemoteProviders requires BusName and discoverRemoteProviders reuses scannedProviders (LUM-022)', () => {
        const tmpDir = GLib.dir_make_tmp('lumon-provider-scan-XXXXXX');
        try {
            const validIni = `[Shell Search Provider]
DesktopId=org.example.Valid.desktop
BusName=org.example.Valid.SearchProvider
ObjectPath=/org/example/Valid/SearchProvider
`;
            const missingBusIni = `[Shell Search Provider]
DesktopId=org.example.NoBus.desktop
ObjectPath=/org/example/NoBus/SearchProvider
`;
            const emptyBusIni = `[Shell Search Provider]
DesktopId=org.example.EmptyBus.desktop
BusName=   
ObjectPath=/org/example/EmptyBus/SearchProvider
`;
            GLib.file_set_contents(GLib.build_filenamev([tmpDir, 'valid.ini']), validIni);
            GLib.file_set_contents(GLib.build_filenamev([tmpDir, 'nobus.ini']), missingBusIni);
            GLib.file_set_contents(GLib.build_filenamev([tmpDir, 'emptybus.ini']), emptyBusIni);

            const lookupAppInfo = desktopId => ({
                get_id: () => desktopId,
                get_name: () => desktopId,
                get_icon: () => null,
                should_show: () => true,
            });

            const scanned = scanRemoteProviders({providerDirs: [tmpDir], lookupAppInfo});
            assertEqual(
                scanned.map(p => p.id),
                ['org.example.Valid.desktop'],
                'only entries with non-empty BusName should be included',
            );

            // Reuse cached scan without touching filesystem (non-existent providerDirs + throwing lookup).
            const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
            const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
                schemaDir,
                Gio.SettingsSchemaSource.get_default(),
                false,
            );
            const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
            const settings = new Gio.Settings({
                settings_schema: schema,
                backend: Gio.memory_settings_backend_new(),
            });
            settings.set_boolean('follow-gnome-search-settings', false);

            const plan = discoverRemoteProviders(settings, {
                providerDirs: ['/nonexistent/should-not-be-scanned'],
                lookupAppInfo: () => {
                    throw new Error('lookupAppInfo should not be called when scannedProviders is supplied');
                },
                scannedProviders: scanned,
            });
            assertEqual(plan.all.map(p => p.id), ['org.example.Valid.desktop']);
        } finally {
            for (const name of ['valid.ini', 'nobus.ini', 'emptybus.ini']) {
                try {
                    GLib.unlink(GLib.build_filenamev([tmpDir, name]));
                } catch {
                    // Ignore missing temp files.
                }
            }
            try {
                GLib.rmdir(tmpDir);
            } catch {
                // Ignore cleanup error.
            }
        }
    });

    await runTest('buildLaunchPanelParams encodes (sav) directly inside av for ActivateAction (LUM-023)', () => {
        const params = buildLaunchPanelParams('search', {
            'activation-token': new GLib.Variant('s', 'test-token-123'),
        });
        assertEqual(params.get_type_string(), '(sava{sv})', 'outer signature must match ActivateAction');
        assertEqual(params.get_child_value(0).deepUnpack(), 'launch-panel', 'action name');

        const av = params.get_child_value(1);
        assertEqual(av.n_children(), 1, 'exactly one action parameter');

        const inner = av.get_child_value(0).get_variant();
        assertEqual(inner.get_type_string(), '(sav)', 'parameter must not be double-wrapped in v');
        assertEqual(inner.deepUnpack(), ['search', []], 'panel id and empty parameter array');

        const platformData = params.get_child_value(2).deepUnpack();
        assertEqual(platformData['activation-token'].deepUnpack(), 'test-token-123', 'activation-token round-trips');
    });

    await runTest('executeActivation respects false return, runBatchedSettings reverts on throw, and isPositionDefault ignores inactive monitor keys (LUM-031, LUM-032)', () => {
        // LUM-031: executeActivation propagates explicit boolean false.
        assertEqual(
            executeActivation({
                item: {id: 'x', activate: () => false},
                isOpen: true,
            }),
            false,
            'explicit false return must yield false',
        );
        assertEqual(
            executeActivation({
                item: {id: 'y', activate: () => undefined},
                isOpen: true,
            }),
            true,
            'undefined return must still yield true',
        );

        // LUM-032: runBatchedSettings reverts on throw instead of applying partial writes.
        const schemaDir = GLib.build_filenamev([GLib.get_current_dir(), 'schemas']);
        const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
            schemaDir,
            Gio.SettingsSchemaSource.get_default(),
            false,
        );
        const schema = schemaSource.lookup('org.gnome.shell.extensions.lumon', false);
        const settings = new Gio.Settings({
            settings_schema: schema,
            backend: Gio.memory_settings_backend_new(),
        });
        settings.set_int('offset-x', 10);
        let threw = false;
        try {
            runBatchedSettings(settings, batch => {
                batch.set_int('offset-x', 99);
                throw new Error('simulated batch failure');
            });
        } catch {
            threw = true;
        }
        assertEqual(threw, true, 'runBatchedSettings must rethrow callback error');
        assertEqual(settings.get_int('offset-x'), 10, 'failed batch must revert partial writes');
        assertEqual(settings.delay_apply, false, 'shared settings must stay immediate');

        // LUM-032: isPositionDefault ignores inactive monitor-connector / monitor-index.
        settings.reset('offset-x');
        settings.set_string('monitor-mode', 'connector');
        settings.set_string('monitor-connector', 'DP-1');
        assertEqual(isPositionDefault(settings), false, 'active connector mode is non-default');
        settings.set_string('monitor-mode', 'current');
        assertEqual(isPositionDefault(settings), true, 'inactive monitor-connector must not keep Reset enabled');
    });
}

const loop = new GLib.MainLoop(null, false);
main().then(() => {
    print(`\nSummary: ${passed} passed, ${failed} failed`);
    loop.quit();
}).catch(e => {
    printerr(`Test harness error: ${e.stack ?? e}`);
    failed++;
    loop.quit();
});
loop.run();

if (failed > 0)
    imports.system.exit(1);
