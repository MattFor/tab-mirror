import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLANK, arrange, capture, merge, reconcile, tombstone, tree } from '../extension/core.js';

// A browser with Sidebery's tree rules (ported from its updateTabsTree), enough to catch a plan
// that would make Sidebery re-parent tabs behind our back.
class FakeBrowser {
    constructor(name) {
        this.name = name;
        this.list = [];
        this.seq = 0;
        this.state = { client: name, clock: 0, model: {}, shadow: {}, frozen: false };
        this.pending = new Map();
        this.now = 0;
        this.folds = true; // the tree extension answers questions about folded branches
    }

    byId(id) {
        return this.list.find((t) => t.id === id);
    }

    under(id) {
        return this.list.filter((t) => {
            for (let p = t.par; p !== null; p = this.byId(p).par) {
                if (p === id) {
                    return true;
                }
            }
            return false;
        });
    }

    // the user folds or expands a branch; folding one that holds the tab in front selects its head
    setFold(id, folded) {
        const tab = this.byId(id);
        if (folded && this.under(id).some((t) => t.active)) {
            this.list.forEach((t) => (t.active = false));
            Object.assign(tab, { active: true, loaded: true });
        }
        tab.folded = folded && this.under(id).length > 0;
    }

    retree() {
        const lvl = new Map();
        this.list.forEach((tab, i) => {
            const parent = tab.pin ? undefined : this.list.slice(0, i).find((t) => t.id === tab.par && !t.pin);
            if (!parent) {
                tab.par = null;
                lvl.set(tab.id, 0);
                return;
            }
            lvl.set(tab.id, lvl.get(parent.id) + 1);
            const prev = this.list[i - 1];
            if (prev.id !== tab.par && lvl.get(prev.id) < lvl.get(tab.id)) {
                for (let j = i - 1; this.list[j].id !== parent.id; j--) {
                    this.list[j].par = parent.id;
                    lvl.set(this.list[j].id, lvl.get(tab.id));
                }
            }
        });
        // a branch that lost its last child is no longer folded
        for (const tab of this.list) {
            tab.folded &&= this.list.some((t) => t.par === tab.id);
        }
    }

    branchEnd(id) {
        const inBranch = (t) => {
            for (let p = t.par; p !== null; p = this.byId(p).par) {
                if (p === id) {
                    return true;
                }
            }
            return false;
        };
        let end = this.list.findIndex((t) => t.id === id);
        while (end + 1 < this.list.length && inBranch(this.list[end + 1])) {
            end++;
        }
        return end;
    }

    // what the user does
    open(u, parentId = null, sid = null) {
        // a tab the mirror opens (it comes with its sid) is unloaded until someone looks at it
        const tab = {
            id: ++this.seq,
            sid,
            u,
            t: `title of ${u}`,
            pin: false,
            par: parentId,
            active: false,
            loaded: sid === null
        };
        const at = parentId === null ? this.list.length : this.branchEnd(parentId) + 1;
        this.list.splice(at, 0, tab);
        this.retree();
        return tab.id;
    }

    close(id, byUser = true) {
        const tab = this.byId(id);
        for (const t of this.list) {
            if (t.par === id) {
                t.par = tab.par;
            }
        }
        this.list.splice(this.list.indexOf(tab), 1);
        this.retree();
        if (byUser && tab.sid) {
            tombstone(this.state, tab.sid, this.now);
        }
    }

    setPin(id, pinned) {
        const tab = this.byId(id);
        for (const t of this.list) {
            if (t.par === id) {
                t.par = tab.par;
            }
        }
        this.list.splice(this.list.indexOf(tab), 1);
        tab.pin = pinned;
        tab.par = null;
        this.list.splice(this.list.filter((t) => t.pin).length, 0, tab);
        this.retree();
    }

    // the user drags a whole branch: before root tab `beforeId`, or to the end
    dragBranch(id, beforeId = null) {
        const start = this.list.findIndex((t) => t.id === id);
        const block = this.list.splice(start, this.branchEnd(id) - start + 1);
        block[0].par = null;
        const at = beforeId === null ? this.list.length : this.list.findIndex((t) => t.id === beforeId);
        this.list.splice(at, 0, ...block);
        this.retree();
    }

    nest(id, parentId) {
        const start = this.list.findIndex((t) => t.id === id);
        const block = this.list.splice(start, this.branchEnd(id) - start + 1);
        block[0].par = parentId;
        this.list.splice(this.branchEnd(parentId) + 1, 0, ...block);
        this.retree();
    }

    // the user, looking at the tab, goes somewhere else
    go(id, url) {
        Object.assign(this.byId(id), { u: url, user: true, loaded: true, wandered: false });
    }

    // a loaded page changes its own address with nobody looking
    wander(id, url) {
        Object.assign(this.byId(id), { u: url, loaded: true, wandered: true });
    }

    // what the extension sees and does
    sidOf(id) {
        return id === null ? null : (this.byId(id)?.sid ?? null);
    }

    async tabs() {
        return this.list.map((t) => ({
            id: t.id,
            sid: t.sid,
            win: 1,
            active: t.active,
            loaded: t.loaded && t.u !== BLANK,
            pin: t.pin,
            par: this.sidOf(t.par)
        }));
    }

    async remove(id) {
        this.close(id, false);
    }

    async navigate(id, url) {
        Object.assign(this.byId(id), { u: url, loaded: true, wandered: false });
    }

    async create(it, win, parentId) {
        return this.open(it.u, parentId, it.sid);
    }

    async pin(id, pinned) {
        this.setPin(id, pinned);
    }

    async fold(id, folded) {
        if (!this.folds) {
            return undefined;
        }
        if (folded && !this.under(id).length) {
            return false;
        }
        assert.ok(
            !folded || !this.under(id).some((t) => t.active),
            `${this.name}: folded a branch over the tab in front`
        );
        this.byId(id).folded = folded;
        return true;
    }

    async moveAfter(id, prevId, pinned) {
        const tab = this.byId(id);
        assert.ok(!this.list.some((t) => t.par === id), `${this.name}: moved a tab that has children`);
        this.list.splice(this.list.indexOf(tab), 1);
        const at =
            prevId === null
                ? pinned
                    ? 0
                    : this.list.filter((t) => t.pin).length
                : this.list.indexOf(this.byId(prevId)) + 1;
        this.list.splice(at, 0, tab);
        this.retree();
    }

    scan() {
        for (const t of this.list) {
            t.sid ??= `${this.name}${t.id}`;
        }
        const local = this.list.map((t) => ({
            sid: t.sid,
            u: t.u,
            user: t.user === true,
            fold: this.folds ? t.folded === true : undefined,
            t: t.t,
            pin: t.pin,
            par: this.sidOf(t.par),
            win: 1
        }));
        const opts = { now: this.now, order: !this.state.frozen, pending: this.pending };
        const changed = capture(this.state, local, opts);
        this.list.forEach((t) => (t.user = false));
        return changed;
    }

    // the mirrored picture: each tab by the address its record holds
    view() {
        const u = (t) => this.state.model[t.sid]?.u ?? t.u;
        const line = (t) => `${t.pin ? 'P ' : ''}${u(t)}${t.par === null ? '' : ` < ${u(this.byId(t.par))}`}`;
        return this.list.map((t) => line(t) + (t.folded ? ' [folded]' : ''));
    }

    // every tab shows the address of its record, unless its page wandered off by itself
    caughtUp() {
        for (const t of this.list) {
            assert.ok(t.wandered || t.u === this.state.model[t.sid].u, `${this.name}: ${t.u} never caught up`);
        }
    }
}

// One relay hop each way until nothing changes; fails on ping-pong. Returns true when a browser
// is holding something back for the tab being looked at.
async function sync(a, b, present = true) {
    for (let round = 0; round < 12; round++) {
        let moved = 0;
        let held = false;
        for (const [from, to] of [
            [a, b],
            [b, a]
        ]) {
            from.now = to.now += 5000;
            moved += from.scan().length;
            const sent = structuredClone(Object.values(from.state.model));
            moved += merge(to.state, sent).length;
            moved += to.scan().length;
            const todo = await reconcile(to.state, to, { present, mainWin: 1 });
            held ||= todo.unsafe || todo.stale;
            moved += to.scan().length;
        }
        if (!moved) {
            return held;
        }
    }
    assert.fail('the two browsers never stopped exchanging changes');
}

function same(a, b) {
    assert.deepEqual(b.view(), a.view());
}

test('merge keeps the newer record and drops what is malformed', () => {
    const state = { client: 'x', clock: 0, model: {}, shadow: {} };
    const good = { sid: 's1', u: 'https://a.example/', t: 'A', pin: false, par: null, pos: 1, v: [3, 'a'] };
    assert.deepEqual(merge(state, [good, { ...good, sid: 's2', u: 'javascript:alert(1)' }, { sid: 's3' }, null]), [
        's1'
    ]);
    assert.equal(state.clock, 3);
    assert.deepEqual(merge(state, [{ ...good, u: 'https://old.example/', v: [2, 'z'] }]), []);
    assert.deepEqual(merge(state, [{ sid: 's1', del: true, d: 5, v: [3, 'b'] }]), ['s1']);
    assert.equal(arrange(state.model).order.length, 0);
});

test('an empty tab is mirrored, and becomes the page typed into it', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.open('https://a.example/1');
    const empty = a.open(BLANK);
    await sync(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1', BLANK]);
    a.go(empty, 'https://a.example/typed');
    await sync(a, b);
    assert.deepEqual(
        b.list.map((t) => t.u),
        ['https://a.example/1', 'https://a.example/typed']
    );
    a.close(empty);
    await sync(a, b);
    assert.equal(b.list.length, 1);
    const state = { client: 'x', clock: 0, model: {}, shadow: {} };
    const other = { sid: 's', t: '', pin: false, par: null, pos: 1, v: [1, 'a'] };
    assert.deepEqual(
        merge(state, [
            { ...other, u: BLANK },
            { ...other, sid: 't', u: 'about:config' }
        ]),
        ['s']
    );
});

test('tabs added on both machines at once never come between a parent and its child', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.open('https://a.example/1');
    await sync(a, b);
    const parent = a.open('https://a.example/parent');
    a.open('https://a.example/child', parent);
    b.open('https://b.example/x');
    b.open('https://b.example/y');
    await sync(a, b);
    same(a, b);
    assert.ok(a.view().includes('https://a.example/child < https://a.example/parent'));
});

test('a browser that joins puts its own tabs after the ones already mirrored', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    [1, 2, 3].forEach((n) => a.open(`https://a.example/${n}`));
    [1, 2].forEach((n) => b.open(`https://b.example/${n}`));
    a.scan();
    merge(b.state, structuredClone(Object.values(a.state.model)));
    await sync(a, b);
    same(a, b);
    assert.deepEqual(
        a.view(),
        [1, 2, 3].map((n) => `https://a.example/${n}`).concat([1, 2].map((n) => `https://b.example/${n}`))
    );
});

test('tree keeps a parent only where the list is a depth-first walk', () => {
    const seq = [
        { sid: 'a', par: null },
        { sid: 'b', par: 'a' },
        { sid: 'c', par: 'b' },
        { sid: 'd', par: 'a' },
        { sid: 'e', par: 'b' },
        { sid: 'p', par: null, pin: true },
        { sid: 'f', par: 'p' }
    ];
    assert.deepEqual(
        [...tree(seq)],
        [
            ['a', null],
            ['b', 'a'],
            ['c', 'b'],
            ['d', 'a'],
            ['e', null],
            ['p', null],
            ['f', null]
        ]
    );
});

test('a first sync is the union of both browsers', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const root = a.open('https://a.example/1');
    a.open('https://a.example/2', root);
    a.setPin(a.open('https://a.example/pin'), true);
    b.open('https://b.example/1');
    b.open('https://b.example/2');
    await sync(a, b);
    same(a, b);
    assert.equal(a.list.length, 5);
});

test('moving one tab changes one record', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const ids = [1, 2, 3, 4, 5].map((n) => a.open(`https://a.example/${n}`));
    await sync(a, b);
    a.dragBranch(ids[4], ids[0]);
    assert.equal(a.scan().length, 1);
    await sync(a, b);
    same(a, b);
});

test('closing, navigating, pinning and nesting carry over', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const ids = [1, 2, 3, 4].map((n) => a.open(`https://a.example/${n}`));
    await sync(a, b);
    a.close(ids[1]);
    a.go(ids[2], 'https://a.example/3b');
    a.setPin(ids[3], true);
    a.nest(ids[2], ids[0]);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), [
        'P https://a.example/4',
        'https://a.example/1',
        'https://a.example/3b < https://a.example/1'
    ]);
});

function family(browser) {
    const parent = browser.open('https://a.example/parent');
    const child = browser.open('https://a.example/child', parent);
    browser.open('https://a.example/other');
    return { parent, child };
}

test('folding and expanding a branch carries over', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const { parent } = family(a);
    await sync(a, b);
    a.setFold(parent, true);
    await sync(a, b);
    same(a, b);
    assert.ok(b.view()[0].endsWith('[folded]'));
    b.setFold(b.list[0].id, false);
    await sync(a, b);
    same(a, b);
    assert.ok(!a.view()[0].endsWith('[folded]'));
});

test('a branch is never folded over the tab in front', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const { parent } = family(a);
    await sync(a, b);
    b.list[1].active = true;
    a.setFold(parent, true);
    assert.equal(await sync(a, b), true);
    assert.ok(!b.list[0].folded && b.list[1].active);
    b.list[1].active = false;
    b.list[2].active = true;
    assert.equal(await sync(a, b), false);
    assert.ok(b.list[0].folded);
});

test('a browser that cannot be asked about folds changes none and loses none', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    b.folds = false;
    const { parent, child } = family(a);
    await sync(a, b);
    a.setFold(parent, true);
    b.go(b.list[2].id, 'https://b.example/elsewhere');
    await sync(a, b);
    assert.ok(a.byId(parent).folded && !b.list[0].folded);
    // once it can be asked, a branch folded there before wins over the unfolded record, and the reverse
    a.setFold(parent, false);
    await sync(a, b);
    b.list[0].folded = true;
    b.folds = true;
    await sync(a, b);
    assert.ok(a.byId(parent).folded && b.list[0].folded);
    a.close(child);
    await sync(a, b);
    same(a, b);
    assert.ok(!b.list[0].folded);
});

test('children of a closed parent stay where they are', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.open('https://a.example/first');
    const parent = a.open('https://a.example/parent');
    a.open('https://a.example/child', parent);
    a.open('https://a.example/last');
    await sync(a, b);
    a.close(parent);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view(), ['https://a.example/first', 'https://a.example/child', 'https://a.example/last']);
});

test('a child rebuilt after its parent was closed goes where the parent was', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.open('https://a.example/first');
    const parent = a.open('https://a.example/parent');
    a.open('https://a.example/child', parent);
    a.open('https://a.example/last');
    await sync(a, b);
    a.close(parent);
    // on b the tree extension closes the child together with its (folded) parent
    b.close(b.list.find((t) => t.u.endsWith('/child')).id, false);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/first', 'https://a.example/child', 'https://a.example/last']);
});

test('a branch that moves is rebuilt, never dragged tab by tab', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const first = a.open('https://a.example/first');
    const parent = a.open('https://a.example/parent');
    a.open('https://a.example/child', parent);
    a.open('https://a.example/grandchild', a.list[2].id);
    await sync(a, b);
    a.dragBranch(parent, first);
    await sync(a, b);
    same(a, b);
});

test('a tab that loses its parent is not believed until it stays that way', () => {
    const a = new FakeBrowser('a');
    const parent = a.open('https://a.example/parent');
    const child = a.open('https://a.example/child', parent);
    a.scan();
    const sid = a.byId(child).sid;
    const local = () => a.list.map((t) => ({ sid: t.sid, u: t.u, t: t.t, pin: t.pin, par: null, win: 1 }));
    const pending = new Map();
    assert.deepEqual(capture(a.state, local(), { now: 0, order: true, pending }), []);
    assert.deepEqual(capture(a.state, local(), { now: 1000, order: true, pending }), []);
    assert.deepEqual(capture(a.state, local(), { now: 9000, order: true, pending }), [sid]);
    assert.equal(a.state.model[sid].par, null);
});

test('a child that becomes the parent of its parent stays where it was', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.open('https://a.example/first');
    a.open('https://a.example/second');
    const top = a.open('https://a.example/top');
    a.open('https://a.example/bottom', top);
    a.open('https://a.example/last');
    await sync(a, b);
    const bottom = a.list[3].id;
    // the child dragged out above its parent, then the parent onto it, before the first move is
    // believed; a tab switch in between applies the records, which freezes the order
    a.dragBranch(bottom, top);
    a.scan();
    assert.equal((await reconcile(a.state, a, { present: true, mainWin: 1 })).unsafe, true);
    a.now += 500;
    a.nest(top, bottom);
    a.scan();
    const { order } = arrange(a.state.model);
    assert.deepEqual(
        order.map((it) => it.u),
        [
            'https://a.example/first',
            'https://a.example/second',
            'https://a.example/top',
            'https://a.example/bottom',
            'https://a.example/last'
        ]
    );
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view(), [
        'https://a.example/first',
        'https://a.example/second',
        'https://a.example/bottom',
        'https://a.example/top < https://a.example/bottom',
        'https://a.example/last'
    ]);
});

test('the tab being looked at is never replaced; it follows in place only when someone is there', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const id = a.open('https://a.example/1');
    a.open('https://a.example/2');
    await sync(a, b);
    b.list[0].active = true;
    const kept = b.list[0].id;
    a.go(id, 'https://a.example/1b');
    await sync(a, b, false);
    assert.equal(b.list[0].u, 'https://a.example/1');
    await sync(a, b, true);
    assert.equal(b.list[0].u, 'https://a.example/1b');
    assert.equal(b.list[0].id, kept);
});

test('an address that changes with nobody looking is not sent', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const id = a.open('https://app.example/inbox');
    await sync(a, b);
    const copy = b.list[0].id;
    a.wander(id, 'https://app.example/login?next=inbox');
    assert.deepEqual(a.scan(), []);
    await sync(a, b);
    assert.equal(b.list[0].id, copy);
    assert.equal(b.list[0].u, 'https://app.example/inbox');
    // and looking at it later without going anywhere sends nothing either
    a.byId(id).active = true;
    assert.deepEqual(a.scan(), []);
    a.go(id, 'https://app.example/inbox/42');
    await sync(a, b);
    assert.equal(b.list[0].u, 'https://app.example/inbox/42');
});

test('a loaded tab is never swapped for a new address: it keeps running and follows when looked at', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const id = a.open('https://chat.example/1');
    await sync(a, b);
    const running = b.list[0];
    running.loaded = true;
    a.go(id, 'https://chat.example/2');
    assert.equal(await sync(a, b), true);
    assert.deepEqual([b.list[0].id, b.list[0].u], [running.id, 'https://chat.example/1']);
    running.active = true;
    assert.equal(await sync(a, b), false);
    assert.deepEqual([b.list[0].id, b.list[0].u], [running.id, 'https://chat.example/2']);
});

test('random use of both browsers always converges', async () => {
    let seed = 20261128;
    const rnd = (n) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
    };
    for (let run = 0; run < Number(process.env.FUZZ_RUNS ?? 60); run++) {
        const a = new FakeBrowser('a');
        const b = new FakeBrowser('b');
        let n = 0;
        for (let step = 0; step < 40; step++) {
            const br = rnd(3) ? a : b;
            const pick = () => br.list[rnd(br.list.length)];
            const unpinned = br.list.filter((t) => !t.pin);
            const op = br.list.length < 3 ? 0 : rnd(10);
            if (op <= 1) {
                br.open(`https://x.example/${++n}`, op && unpinned.length ? unpinned[rnd(unpinned.length)].id : null);
            } else if (op === 2) {
                br.close(pick().id);
            } else if (op === 3) {
                const tab = pick();
                rnd(4) ? br.go(tab.id, `https://x.example/${++n}`) : br.wander(tab.id, `https://x.example/${++n}`);
            } else if (op === 4) {
                const tab = pick();
                br.setPin(tab.id, !tab.pin);
            } else if (op === 5 && unpinned.length > 1) {
                const tab = unpinned[rnd(unpinned.length)];
                const roots = unpinned.filter(
                    (t) => t.par === null && t.id !== tab.id && br.branchEnd(tab.id) < br.list.indexOf(t)
                );
                br.dragBranch(tab.id, roots.length ? roots[rnd(roots.length)].id : null);
            } else if (op === 6 && unpinned.length > 1) {
                const tab = unpinned[rnd(unpinned.length)];
                const start = br.list.indexOf(tab);
                const outside = unpinned.filter(
                    (t) => br.list.indexOf(t) < start || br.list.indexOf(t) > br.branchEnd(tab.id)
                );
                if (outside.length) {
                    br.nest(tab.id, outside[rnd(outside.length)].id);
                }
            } else if (op === 7) {
                br.list.forEach((t) => (t.active = false));
                Object.assign(pick(), { active: true, loaded: true });
            } else if (op === 9) {
                const parents = br.list.filter((t) => br.under(t.id).length);
                if (parents.length) {
                    const tab = parents[rnd(parents.length)];
                    br.setFold(tab.id, !tab.folded);
                }
            }
            if (rnd(3) === 0 && !(await sync(a, b))) {
                same(a, b);
            }
        }
        // both browsers restart: nothing is in front or loaded, so nothing stays held back
        for (const br of [a, b]) {
            br.list.forEach((t) => Object.assign(t, { active: false, loaded: false }));
        }
        await sync(a, b);
        same(a, b);
        a.caughtUp();
        b.caughtUp();
    }
});
