import GLib from 'gi://GLib';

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
        }, {remoteDebounceMs: 20});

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
        }, {remoteDebounceMs: 0});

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
        }, {remoteDebounceMs: 40});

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
        }, {remoteDebounceMs: 0});

        controller.search('old');
        await delay(10);
        controller.search('new');
        await delay(80);

        assert(cancelledSeen, 'previous query cancellable must be cancelled');
        const last = events[events.length - 1];
        assertEqual(last.query, 'new', 'late response from old query must be ignored');
        assertEqual(last.items.map(i => i.id), ['new'], 'only new query result should appear');
        controller.destroy();
    });

    await runTest('SearchController cancel and destroy prevent stray callbacks', async () => {
        let emissions = 0;
        const slow = {
            id: 'slow',
            isRemote: true,
            async search() {
                await delay(30);
                return {ids: ['x'], items: [makeItem('slow', 'x')]};
            },
        };

        const controller = new SearchController([slow], {
            onResults: () => {
                emissions++;
            },
        }, {remoteDebounceMs: 0});

        controller.search('hello');
        controller.cancel();
        await delay(60);
        assertEqual(emissions, 0, 'cancelled search must not publish');

        controller.search('world');
        controller.destroy();
        await delay(60);
        assertEqual(emissions, 0, 'destroyed controller must not publish');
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
        }, {remoteDebounceMs: 0});

        controller.search('foo');
        await delay(25);
        assertEqual(events[events.length - 1].items.length, 2, 'both providers present initially');

        controller.setProviders([p1]);
        assertEqual(events[events.length - 1].items.map(i => i.providerId), ['applications'],
            'disabled provider results must be removed immediately');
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
