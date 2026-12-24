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
    DEFAULT_MAX_VISIBLE_RESULTS,
    clampVisibleResults,
    computeScrollTarget,
    computeViewportHeight,
} from '../src/search/viewportMath.js';
import {
    dedupeItemsByKey,
    makeResultKey,
    planReconciliation,
    resolveSelection,
} from '../src/search/reconciler.js';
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

        assertEqual(events.length, 2, 'r1 and r2 must coalesce before slow r3 arrives');
        assertEqual(events[0].items.map(i => i.providerId), ['settings', 'nautilus'],
            'coalesced snapshot should contain both fast remote providers in order');
        assertEqual(events[0].isPending, true, 'slow provider still pending');
        assertEqual(events[1].items.map(i => i.providerId), ['settings', 'nautilus', 'clocks'],
            'final snapshot should include all three providers in order');
        assertEqual(events[1].isPending, false, 'all providers settled');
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
        assertEqual(events.length, 0, 'cleared query must not publish late results');

        // Simulate close & reopen with a new query while previous request is in flight.
        controller.search('stale');
        controller.cancel();
        controller.search('fresh');
        await delay(60);
        assertEqual(events.length, 1, 'only fresh query after reopen should publish');
        assertEqual(events[0].query, 'fresh');

        controller.search('afterDestroy');
        controller.destroy();
        await delay(60);
        assertEqual(events.length, 1, 'destroyed controller must not publish');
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
        assertEqual(events[0].items[0].querySeq, firstSeq, 'published item must carry querySeq');
        assertEqual(events[0].items[0].clipboardText, '4');

        value = '500';
        controller.search('125*4');
        await delay(20);
        const secondSeq = controller.currentQuerySeq;
        assert(secondSeq !== firstSeq, 'new query must advance querySeq');
        assertEqual(events[1].items[0].querySeq, secondSeq, 'new item must carry new querySeq');
        assertEqual(events[1].items[0].clipboardText, '500', 'updated clipboardText must not be suppressed');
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

    await runTest('GSettings schema exposes all 11 keys with Phase 4.0 defaults on isolated backend', () => {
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

        assertEqual(schema.list_keys().length, 11, 'schema must contain 11 keys');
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
