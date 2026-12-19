import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLANK, arrange, capture, merge, reconcile, restoring, tombstone } from '../extension/core.js';

// A browser with the Sidebery fork's tree rules (ported from its updateTabsTree, pinned parents
// included) and its door, enough to catch a plan that would make Sidebery re-parent tabs behind
// our back.
class FakeBrowser {
    constructor(name) {
        this.name = name;
        this.list = [];
        this.seq = 0;
        this.state = { client: name, clock: 0, model: {}, shadow: {}, frozen: false };
        this.now = 0;
        this.door = true; // the tree extension answers
        this.marks = true; // and it knows nested containers
        this.closed = 0; // tabs the mirror closed
        this.restored = new Map(); // tabs the browser brought back at start, not read yet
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
            const parent = tab.pin ? undefined : this.list.slice(0, i).find((t) => t.id === tab.par);
            if (!parent) {
                tab.par = null;
                lvl.set(tab.id, 0);
                return;
            }
            if (parent.pin) {
                lvl.set(tab.id, 0); // a child of a pinned tab stays at the top level, anywhere after it
                return;
            }
            lvl.set(tab.id, lvl.get(parent.id) + 1);
            const prev = this.list[i - 1];
            if (prev.id !== tab.par && lvl.get(prev.id) < lvl.get(tab.id)) {
                const gap = [];
                for (let j = i - 1; this.list[j].id !== parent.id; j--) {
                    gap.push(this.list[j]);
                }
                // tabs between a parent and its child are adopted, never children of a pinned tab
                if (gap.some((t) => t.pin || this.byId(t.par)?.pin)) {
                    tab.par = null;
                    lvl.set(tab.id, 0);
                    return;
                }
                for (const t of gap) {
                    t.par = parent.id;
                    lvl.set(t.id, lvl.get(tab.id));
                }
            }
        });
        // a branch that lost its last child is no longer folded
        for (const tab of this.list) {
            tab.folded &&= this.list.some((t) => t.par === tab.id);
        }
    }

    branchEnd(id) {
        let end = this.list.findIndex((t) => t.id === id);
        const branch = new Set(this.under(id));
        while (end + 1 < this.list.length && branch.has(this.list[end + 1])) {
            end++;
        }
        return end;
    }

    // where a new last child of `parentId` goes
    childAt(parentId) {
        if (!this.byId(parentId).pin) {
            return this.branchEnd(parentId) + 1;
        }
        const kids = this.under(parentId).map((t) => this.list.indexOf(t));
        return kids.length ? Math.max(...kids) + 1 : this.list.filter((t) => t.pin).length;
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
            loaded: sid === null,
            color: null,
            name: null,
            seps: null,
            ends: 0
        };
        this.list.splice(parentId === null ? this.list.length : this.childAt(parentId), 0, tab);
        this.retree();
        return tab.id;
    }

    close(id, byUser = true) {
        const tab = this.byId(id);
        // like the fork, a closed container end hands its mark to the tab before it
        const at = this.list.indexOf(tab);
        if (this.door && tab.ends && tab.seps === null && at > 0 && !this.list[at - 1].ends) {
            this.list[at - 1].ends = tab.ends;
        }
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

    // pinning keeps the tab's children (the fork lets a pinned tab head a branch)
    setPin(id, pinned) {
        const tab = this.byId(id);
        this.list.splice(this.list.indexOf(tab), 1);
        tab.pin = pinned;
        tab.par = null;
        this.list.splice(this.list.filter((t) => t.pin).length, 0, tab);
        this.retree();
    }

    // "Pin as section": the header is pinned, the others are nested under it
    section(headerId, ids) {
        if (!this.byId(headerId).pin) {
            this.setPin(headerId, true);
        }
        ids.forEach((id) => this.nest(id, headerId));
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
        this.list.splice(this.childAt(parentId), 0, ...block);
        this.retree();
    }

    paint(id, color, name = this.byId(id).name) {
        Object.assign(this.byId(id), { color, name });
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
            par: this.door ? this.sidOf(t.par) : undefined
        }));
    }

    async remove(id) {
        this.closed++;
        this.close(id, false);
    }

    async navigate(id, url) {
        Object.assign(this.byId(id), { u: url, loaded: true, wandered: false });
    }

    async create(it) {
        const id = this.open(it.u, null, it.sid);
        if (it.pin) {
            this.setPin(id, true);
        }
        return id;
    }

    async pin(id, pinned) {
        this.setPin(id, pinned);
        // like the fork when the browser pins the tabs of a whole container one by one
        if (this.dropsWholeOnPin) {
            Object.assign(this.byId(id), { seps: null, ends: 0 });
        }
    }

    async fold(id, folded) {
        if (!this.door) {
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

    // the fork's sidebery-arrange: listed tabs in this order and under these parents, the others
    // ride along after the listed tab they follow
    async layout(win, seq) {
        if (!this.door) {
            return undefined;
        }
        // a sidebar that has not caught up refuses once
        if (this.refuseLayout) {
            this.refuseLayout = false;
            return false;
        }
        const wanted = new Map(seq.map((s) => [s.id, s.par]));
        const riders = new Map();
        let lead = null;
        for (const t of this.list) {
            if (wanted.has(t.id)) {
                lead = t.id;
            } else {
                riders.set(lead, [...(riders.get(lead) ?? []), t]);
            }
        }
        const laid = [...(riders.get(null) ?? [])];
        for (const id of wanted.keys()) {
            laid.push(this.byId(id), ...(riders.get(id) ?? []));
        }
        this.list = [...laid.filter((t) => t.pin), ...laid.filter((t) => !t.pin)];
        for (const [id, par] of wanted) {
            const t = this.byId(id);
            t.par = !t.pin && par !== id && this.byId(par) ? par : null;
        }
        this.retree();
        for (const [id, par] of wanted) {
            assert.equal(this.byId(id).par, this.byId(id).pin ? null : par, `${this.name}: layout re-parented a tab`);
        }
        return true;
    }

    async set(id, change) {
        if (!this.door) {
            return undefined;
        }
        const tab = this.byId(id);
        if ('color' in change) {
            tab.color = change.color;
        }
        if ('name' in change) {
            tab.name = change.name;
        }
        // a fork from before nested containers takes no heads and says so
        const set = { ...change };
        for (const f of ['seps', 'ends']) {
            if (f in change && this.marks) {
                tab[f] = change[f];
            } else {
                delete set[f];
            }
        }
        return this.marks ? true : set;
    }

    scan() {
        for (const t of this.list) {
            t.sid ??= `${this.name}${t.id}`;
        }
        const tree = (t) =>
            this.door
                ? {
                      par: this.sidOf(t.par),
                      fold: t.folded === true,
                      color: t.color,
                      name: t.name,
                      ...(this.marks && { seps: t.seps, ends: t.ends })
                  }
                : {};
        const local = this.list.map((t) => ({
            sid: t.sid,
            u: t.u,
            user: t.user === true,
            t: t.t,
            pin: t.pin,
            win: 1,
            ...tree(t)
        }));
        const changed = capture(this.state, local, { order: !this.state.frozen, restored: this.restored });
        this.list.forEach((t) => (t.user = false));
        return changed;
    }

    // the mirrored picture: each tab by the address its record holds
    view() {
        const u = (t) => this.state.model[t.sid]?.u ?? t.u;
        const line = (t) => `${t.pin ? 'P ' : ''}${u(t)}${t.par === null ? '' : ` < ${u(this.byId(t.par))}`}`;
        const looks = (t) =>
            `${t.folded ? ' [folded]' : ''}${t.color ? ` #${t.color}` : ''}${t.name ? ` "${t.name}"` : ''}` +
            (t.seps ?? []).map((h) => ` ={${h.name}${h.folded ? '+' : ''}}`).join('') +
            ' =}'.repeat(t.ends);
        return this.list.map((t) => line(t) + looks(t));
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
            const todo = await reconcile(to.state, to, { present, mainWin: 1, restored: to.restored });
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

test('a browser whose tree extension does not answer changes no structure and loses none', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    b.door = false;
    const { parent, child } = family(a);
    a.paint(child, 'blue', 'Child');
    await sync(a, b);
    assert.deepEqual(
        b.list.map((t) => [t.u, t.par, t.color]),
        [
            ['https://a.example/parent', null, null],
            ['https://a.example/child', null, null],
            ['https://a.example/other', null, null]
        ]
    );
    a.setFold(parent, true);
    b.go(b.list[2].id, 'https://b.example/elsewhere');
    await sync(a, b);
    assert.ok(a.byId(parent).folded && !b.list[0].folded);
    assert.equal(a.state.model[a.list[2].sid].u, 'https://b.example/elsewhere');
    // once it answers, the tree catches up and nothing that b had is taken for a change
    b.door = true;
    await sync(a, b);
    same(a, b);
    assert.ok(a.byId(parent).folded && a.byId(child).color === 'blue');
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

test('a branch that moves keeps its tabs: nothing is closed or reopened', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const first = a.open('https://a.example/first');
    const parent = a.open('https://a.example/parent');
    a.open('https://a.example/child', parent);
    a.open('https://a.example/grandchild', a.list[2].id);
    await sync(a, b);
    const ids = b.list.map((t) => t.id).sort();
    a.dragBranch(parent, first);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.list.map((t) => t.id).sort(), ids);
    assert.equal(b.closed, 0);
});

test('a loaded tab is nested and taken out of its branch in place', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const parent = a.open('https://a.example/parent');
    const tab = a.open('https://a.example/tab');
    await sync(a, b);
    const copy = b.list[1];
    Object.assign(copy, { loaded: true, active: true });
    a.nest(tab, parent);
    await sync(a, b);
    assert.deepEqual(b.view(), ['https://a.example/parent', 'https://a.example/tab < https://a.example/parent']);
    a.dragBranch(tab, parent);
    await sync(a, b);
    same(a, b);
    assert.ok(b.byId(copy.id) === copy && copy.loaded && b.closed === 0);
});

test('sections carry over: a pinned tab heads a branch that folds and loses tabs', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const [head, x, y] = ['head', 'x', 'y', 'z'].map((n) => a.open(`https://a.example/${n}`));
    await sync(a, b);
    a.section(head, [x, y]);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), [
        'P https://a.example/head',
        'https://a.example/x < https://a.example/head',
        'https://a.example/y < https://a.example/head',
        'https://a.example/z'
    ]);
    a.setFold(head, true);
    await sync(a, b);
    same(a, b);
    // a tab dragged out of the folded section's neighbour list, then one nested into it on b
    a.dragBranch(x);
    b.nest(b.list.find((t) => t.u.endsWith('/z')).id, b.list[0].id);
    await sync(a, b);
    same(a, b);
    assert.ok(a.list[0].folded);
    assert.deepEqual(
        a.view().map((l) => l.replace(' [folded]', '')),
        [
            'P https://a.example/head',
            'https://a.example/y < https://a.example/head',
            'https://a.example/z < https://a.example/head',
            'https://a.example/x'
        ]
    );
    assert.equal(a.closed + b.closed, 0);
});

test('colors and titles carry over, also to a copy opened later', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    await sync(a, b);
    a.paint(one, 'red', 'Mine');
    await sync(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 #red "Mine"']);
    b.paint(b.list[0].id, null, null);
    const two = a.open('https://a.example/2');
    a.paint(two, 'green');
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view(), ['https://a.example/1', 'https://a.example/2 #green']);
});

test('separators carry over, folded or not; a version without them wipes none', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    a.open('https://a.example/2');
    await sync(a, b);
    a.byId(one).seps = [{ name: 'Dev', folded: true, box: false }];
    await sync(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Dev+}', 'https://a.example/2']);
    assert.deepEqual(b.list[0].seps, [{ name: 'Dev', folded: true, box: false }]);
    b.list[0].seps = [{ name: 'Dev', folded: false, box: false }];
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view()[0], 'https://a.example/1 ={Dev}');

    // a record without the field (0.4 and older) leaves what this browser shows
    const old = structuredClone(a.state.model[a.byId(one).sid]);
    delete old.seps;
    Object.assign(old, { sep: null, sepFold: false, v: [old.v[0] + 1, 'z'] });
    merge(a.state, [old]);
    await reconcile(a.state, a, { present: true, mainWin: 1 });
    assert.deepEqual(a.byId(one).seps, [{ name: 'Dev', folded: false, box: false }]);
    // heads that are not a list of well-formed heads are not taken
    const record = () => a.state.model[a.byId(one).sid];
    const bad = [
        [{ name: 'x'.repeat(101) }],
        [{ name: 1 }],
        [{ name: 'A', folded: 'yes' }],
        [{ name: 'A', box: 1 }],
        [{ name: 'A', color: 'url(x)' }],
        [{ name: 'A', color: 3 }],
        Array.from({ length: 17 }, () => ({ name: '' })),
        'Dev'
    ];
    for (const [n, seps] of bad.entries()) {
        merge(a.state, [{ ...record(), seps, v: [old.v[0] + 1 + n, 'z'] }]);
        assert.equal(record().seps, undefined);
    }
});

test('separators and containers in containers carry over as they are', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    const two = a.open('https://a.example/2');
    const three = a.open('https://a.example/3');
    await sync(a, b);
    // Out holds 1 to 3, In holds 1 and 2, a separator stands above 2 inside In
    a.byId(one).seps = [
        { name: 'Out', folded: false, box: true },
        { name: 'In', folded: true, box: true }
    ];
    a.byId(two).seps = [{ name: '', folded: false, box: false }];
    a.byId(two).ends = 1;
    a.byId(three).ends = 1;
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), [
        'https://a.example/1 ={Out} ={In+}',
        'https://a.example/2 ={} =}',
        'https://a.example/3 =}'
    ]);
    assert.deepEqual(
        b.list.map((t) => t.seps),
        a.list.map((t) => t.seps)
    );
    // both ends now on 3; the inner head unfolds on the other side
    b.list[1].ends = 0;
    b.list[2].ends = 2;
    b.list[0].seps = [
        { name: 'Out', folded: false, box: true },
        { name: 'In', folded: false, box: true }
    ];
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view(), [
        'https://a.example/1 ={Out} ={In}',
        'https://a.example/2 ={}',
        'https://a.example/3 =} =}'
    ]);
    // the same heads read again are no change
    const v = structuredClone(a.state.model[a.byId(one).sid].v);
    a.byId(one).seps = structuredClone(a.byId(one).seps);
    await sync(a, b);
    assert.deepEqual(a.state.model[a.byId(one).sid].v, v);
});

test('a group color carries over, and so does taking it away', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    a.open('https://a.example/2');
    await sync(a, b);
    a.byId(one).seps = [{ name: 'Box', folded: false, box: true, color: '#2a7fff' }];
    a.list[1].ends = 1;
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.list[0].seps, [{ name: 'Box', folded: false, box: true, color: '#2a7fff' }]);
    b.list[0].seps = [{ name: 'Box', folded: false, box: true, color: null }];
    await sync(a, b);
    assert.deepEqual(a.byId(one).seps, [{ name: 'Box', folded: false, box: true, color: null }]);
    // a tree extension that says nothing of colors sends heads without one
    b.list[0].seps = [{ name: 'Box', folded: true, box: true }];
    await sync(a, b);
    assert.deepEqual(a.byId(one).seps, [{ name: 'Box', folded: true, box: true }]);
    // an update of the tree extension that reads the same head with color null is no change
    const v = structuredClone(a.state.model[a.byId(one).sid].v);
    for (const x of [a, b]) x.list[0].seps = [{ name: 'Box', folded: true, box: true, color: null }];
    await sync(a, b);
    assert.deepEqual(a.state.model[a.byId(one).sid].v, v);
});

test('a tree extension that knows no nested containers gets none and wipes none', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    b.marks = false;
    const one = a.open('https://a.example/1');
    await sync(a, b);
    a.byId(one).seps = [{ name: 'Box', folded: false, box: true }];
    a.byId(one).ends = 1;
    const two = a.open('https://a.example/2');
    a.byId(two).seps = [{ name: 'New', folded: false, box: false }];
    await sync(a, b);
    await sync(a, b);
    // nothing arrives there, and what a holds stays
    assert.deepEqual(
        b.list.map((t) => [t.seps, t.ends]),
        [
            [null, 0],
            [null, 0]
        ]
    );
    assert.deepEqual(a.view(), ['https://a.example/1 ={Box} =}', 'https://a.example/2 ={New}']);
    // once it knows them it takes what the records hold
    b.marks = true;
    await sync(a, b);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Box} =}', 'https://a.example/2 ={New}']);
    assert.deepEqual(a.view(), b.view());
});

test('a tab first seen while the tree extension is silent wipes nothing once it answers', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    a.door = false;
    const one = a.open('https://a.example/1');
    a.byId(one).seps = [{ name: 'Dev', folded: false, box: false }];
    a.byId(one).color = 'red';
    await sync(a, b);
    assert.equal(a.state.model[a.byId(one).sid].seps, undefined);
    a.door = true;
    await sync(a, b);
    await sync(a, b);
    assert.deepEqual(a.view(), ['https://a.example/1 #red ={Dev}']);
    assert.deepEqual(b.view(), a.view());
});

test('a container end carries over; a version without it wipes none', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    const two = a.open('https://a.example/2');
    a.open('https://a.example/3');
    await sync(a, b);
    a.byId(one).seps = [{ name: 'Work', folded: false, box: true }];
    a.byId(two).ends = 1;
    await sync(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Work}', 'https://a.example/2 =}', 'https://a.example/3']);
    // the end moves to the next tab on the other side
    b.list[1].ends = 0;
    b.list[2].ends = 1;
    await sync(a, b);
    same(a, b);
    assert.deepEqual(a.view().slice(1), ['https://a.example/2', 'https://a.example/3 =}']);

    // a record without the field (0.4 and older) leaves what this browser shows
    const three = a.list[2].id;
    const old = structuredClone(a.state.model[a.byId(three).sid]);
    delete old.ends;
    Object.assign(old, { sepEnd: false, v: [old.v[0] + 1, 'z'] });
    merge(a.state, [old]);
    await reconcile(a.state, a, { present: true, mainWin: 1 });
    assert.equal(a.byId(three).ends, 1);
    // nor is a value that is not a count taken
    for (const [n, ends] of ['yes', true, -1, 1.5, 17].entries()) {
        merge(a.state, [{ ...a.state.model[a.byId(three).sid], ends, v: [old.v[0] + 1 + n, 'z'] }]);
        assert.equal(a.state.model[a.byId(three).sid].ends, undefined);
    }
});

test('a container pinned or unpinned whole keeps its frame on the other side', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    const two = a.open('https://a.example/2');
    a.open('https://a.example/3');
    a.byId(one).seps = [{ name: 'Box', folded: false, box: true }];
    a.byId(two).ends = 1;
    await sync(a, b);
    b.dropsWholeOnPin = true;
    // the fork's own Pin keeps the frame of a container pinned whole
    a.setPin(one, true);
    a.setPin(two, true);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view().slice(0, 2), ['P https://a.example/1 ={Box}', 'P https://a.example/2 =}']);
    a.setPin(two, false);
    a.setPin(one, false);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Box}', 'https://a.example/2 =}', 'https://a.example/3']);
});

test('a container end stays single when its unloaded copy is swapped', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    a.open('https://a.example/2');
    const three = a.open('https://a.example/3');
    await sync(a, b);
    a.byId(one).seps = [{ name: 'Box', folded: false, box: true }];
    a.byId(three).ends = 1;
    await sync(a, b);
    // looked at and moved on here; b swaps its unloaded copy for one at the new address
    Object.assign(a.byId(three), { u: 'https://a.example/3b', user: true });
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Box}', 'https://a.example/2', 'https://a.example/3b =}']);
    // also when the sidebar refuses the layout of the swap once: the copy gets its marks later
    Object.assign(a.byId(one), { u: 'https://a.example/1b', user: true });
    b.refuseLayout = true;
    await sync(a, b);
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1b ={Box}', 'https://a.example/2', 'https://a.example/3b =}']);
});

test('a swapped copy whose record lost its marks while away hands none over', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const one = a.open('https://a.example/1');
    const two = a.open('https://a.example/2');
    const three = a.open('https://a.example/3');
    await sync(a, b);
    // Out holds 1 to 3, In holds 1 and 2
    a.byId(one).seps = [
        { name: 'Out', folded: false, box: true },
        { name: 'In', folded: false, box: true }
    ];
    a.byId(two).ends = 1;
    a.byId(three).ends = 1;
    await sync(a, b);
    assert.deepEqual(b.view(), [
        'https://a.example/1 ={Out} ={In}',
        'https://a.example/2 =}',
        'https://a.example/3 =}'
    ]);
    // with b away, In goes and 2 is looked at and moved on; b then swaps its unloaded copy of 2
    a.byId(one).seps = [{ name: 'Out', folded: false, box: true }];
    a.byId(two).ends = 0;
    Object.assign(a.byId(two), { u: 'https://a.example/2b', user: true });
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), ['https://a.example/1 ={Out}', 'https://a.example/2b', 'https://a.example/3 =}']);
});

for (const late of [false, true]) {
    test(`a browser back from a crash with an older session sends none of it${late ? ', also when its tree extension answers late' : ''}`, async () => {
        const a = new FakeBrowser('A');
        const b = new FakeBrowser('B');
        const p = a.open('http://p/');
        a.open('http://c/', p);
        const q = a.open('http://q/');
        a.open('http://r/');
        const s = a.open('http://s/');
        await sync(a, b);
        a.setFold(p, true);
        a.paint(q, 'red', 'Mine');
        await sync(a, b);
        // B's session file is written here; B goes on, then crashes
        const saved = structuredClone(b.list);
        a.setFold(p, false);
        a.setPin(q, true);
        a.paint(q, 'blue');
        a.dragBranch(s, p);
        b.close(b.list.find((t) => t.u === 'http://r/').id);
        await sync(a, b);
        const want = a.view();
        assert.ok(!want.some((l) => l.includes('[folded]') || l.includes('http://r/')));
        // B starts again with what the session file held, and with the mirror's own newer state
        b.list = saved;
        b.restored = restoring(b.list.map((t) => t.sid));
        b.door = !late;
        // the mirror scans more than once before it first lays the window out
        assert.deepEqual([...b.scan(), ...b.scan()], []);
        await sync(a, b);
        b.door = true;
        await sync(a, b);
        assert.deepEqual(a.view(), want);
        same(a, b);
        assert.equal(b.restored.size, 0);
    });
}

test('a record from a version without colors does not wipe them', async () => {
    const a = new FakeBrowser('a');
    const one = a.open('https://a.example/1');
    a.paint(one, 'red');
    a.scan();
    const old = structuredClone(a.state.model[a.byId(one).sid]);
    delete old.color;
    delete old.name;
    old.v = [old.v[0] + 1, 'z'];
    merge(a.state, [old]);
    assert.equal(a.state.model[old.sid].color, undefined);
    assert.deepEqual(a.scan(), []);
    await reconcile(a.state, a, { present: true, mainWin: 1 });
    assert.equal(a.byId(one).color, 'red');
    // the field is filled from what this browser shows once it is seen as new
    delete a.state.shadow[old.sid].color;
    assert.deepEqual(a.scan(), [old.sid]);
    assert.equal(a.state.model[old.sid].color, 'red');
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
    // the child dragged out above its parent, then the parent onto it, with a tab switch in
    // between that applies the records
    a.dragBranch(bottom, top);
    a.scan();
    assert.equal((await reconcile(a.state, a, { present: true, mainWin: 1 })).unsafe, false);
    a.nest(top, bottom);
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
            const op = br.list.length < 3 ? 0 : rnd(14);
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
                // under a pinned tab too: that makes a section
                const tab = unpinned[rnd(unpinned.length)];
                const branch = new Set([tab, ...br.under(tab.id)]);
                const outside = br.list.filter((t) => !branch.has(t));
                if (outside.length) {
                    br.nest(tab.id, outside[rnd(outside.length)].id);
                }
            } else if (op === 7) {
                br.list.forEach((t) => (t.active = false));
                Object.assign(pick(), { active: true, loaded: true });
            } else if (op === 8 && unpinned.length > 2) {
                const head = pick();
                const rest = unpinned.filter((t) => t !== head && !br.under(t.id).includes(head));
                br.section(
                    head.id,
                    rest.slice(0, 1 + rnd(2)).map((t) => t.id)
                );
            } else if (op === 9) {
                const parents = br.list.filter((t) => br.under(t.id).length);
                if (parents.length) {
                    const tab = parents[rnd(parents.length)];
                    br.setFold(tab.id, !tab.folded);
                }
            } else if (op === 10) {
                const colors = [null, 'red', 'blue', '#a0b0c0'];
                br.paint(pick().id, colors[rnd(4)], rnd(2) ? null : `name ${++n}`);
            } else if (op === 11) {
                // dragged out of its branch or section
                const nested = br.list.filter((t) => t.par !== null);
                if (nested.length) {
                    br.dragBranch(nested[rnd(nested.length)].id);
                }
            } else if (op === 12 && rnd(4) === 0) {
                b.door = !b.door;
            }
            if (rnd(3) === 0 && !(await sync(a, b))) {
                same(a, b);
            }
        }
        // both browsers restart: nothing is in front or loaded, so nothing stays held back
        for (const br of [a, b]) {
            br.list.forEach((t) => Object.assign(t, { active: false, loaded: false }));
        }
        b.door = true;
        await sync(a, b);
        same(a, b);
        a.caughtUp();
        b.caughtUp();
    }
});

test('a tab pinned on one side is the last pinned tab on both, and stays there', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const ids = [1, 2, 3, 4, 5].map((n) => a.open(`https://a.example/${n}`));
    for (const id of ids.slice(0, 3)) {
        a.setPin(id, true);
    }
    await sync(a, b);
    a.setPin(ids[4], true);
    const want = a.view();
    assert.equal(want[3], 'P https://a.example/5');
    await sync(a, b);
    assert.deepEqual(a.view(), want);
    same(a, b);
});

test('state from 0.1.3, which had no colors or titles and dropped pinned parents, moves on without closing a tab', async () => {
    const a = new FakeBrowser('a');
    const b = new FakeBrowser('b');
    const [head, x, y, z] = ['head', 'x', 'y', 'z'].map((n) => a.open(`https://a.example/${n}`));
    a.nest(z, y);
    await sync(a, b);
    for (const { state } of [a, b]) {
        for (const it of Object.values(state.model)) {
            delete it.color;
            delete it.name;
        }
        for (const sh of Object.values(state.shadow)) {
            delete sh.color;
            delete sh.name;
        }
    }
    a.section(head, [x]);
    a.paint(y, 'red');
    await sync(a, b);
    same(a, b);
    assert.deepEqual(b.view(), [
        'P https://a.example/head',
        'https://a.example/x < https://a.example/head',
        'https://a.example/y #red',
        'https://a.example/z < https://a.example/y'
    ]);
    assert.equal(a.closed + b.closed, 0);
});
