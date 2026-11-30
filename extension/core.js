// Sync logic without browser APIs, shared by the background page and the unit tests.
//
// state.model:  sid -> record { sid, u, t, pin, par, pos, v: [counter, client], del?, d? }
// state.shadow: sid -> { u, pin, par, pos } as last agreed between this browser and the model.
// A field where the browser differs from the shadow changed here; one where the model differs
// from the shadow changed elsewhere.

export const SYNCABLE = /^https?:\/\//;
// what a record holds for an empty tab, whichever page the browser shows in one
export const BLANK = 'about:newtab';
const UNNEST_CONFIRM_MS = 2000;

export function newer(a, b) {
    return !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

function clean(it) {
    const version = Array.isArray(it?.v) && Number.isInteger(it.v[0]) && typeof it.v[1] === 'string';
    if (!version || typeof it.sid !== 'string' || !it.sid || it.sid.length > 64) {
        return null;
    }
    if (it.del === true) {
        // a closed tab keeps where it was, for the children it may have left behind
        const where = { par: typeof it.par === 'string' ? it.par : null, pin: it.pin === true };
        return {
            sid: it.sid,
            v: it.v,
            del: true,
            d: Number(it.d) || 0,
            ...where,
            ...(Number.isFinite(it.pos) && { pos: it.pos })
        };
    }
    if (typeof it.u !== 'string' || !(it.u === BLANK || SYNCABLE.test(it.u)) || !Number.isFinite(it.pos)) {
        return null;
    }
    return {
        sid: it.sid,
        v: it.v,
        u: it.u,
        t: String(it.t ?? '').slice(0, 300),
        pin: it.pin === true,
        fold: it.fold === true,
        par: typeof it.par === 'string' ? it.par : null,
        pos: it.pos
    };
}

// Take the records that beat ours; anything malformed is dropped. Returns the sids taken.
export function merge(state, items) {
    const taken = [];
    for (const raw of Array.isArray(items) ? items : []) {
        const it = clean(raw);
        if (!it) {
            continue;
        }
        state.clock = Math.max(state.clock, it.v[0]);
        if (newer(it.v, state.model[it.sid]?.v)) {
            state.model[it.sid] = it;
            taken.push(it.sid);
        }
    }
    return taken;
}

const before = (a, b) => (a.pin !== b.pin ? a.pin : a.pos !== b.pos ? a.pos < b.pos : a.sid < b.sid);
const ROOTS = '';

// The order the records ask for: a depth-first walk of their tree. `pos` only orders siblings,
// so tabs added on two machines at once can never land between a parent and its children.
// A closed tab keeps its place in the walk while its record lives, so children it left behind
// stay where it was. Returns { order: [record], parent: sid -> sid | null }.
export function arrange(model) {
    const placed = (it) => !it.del || Number.isFinite(it.pos);
    const nodes = Object.values(model).filter(placed);
    const children = new Map();
    for (const it of nodes) {
        let under = it.pin ? null : (it.par ?? null);
        // a parent that is forgotten, pinned or its own descendant is no parent
        for (let up = under, steps = 0; up !== null; up = model[up].par ?? null, steps++) {
            if (!model[up] || !placed(model[up]) || model[up].pin || up === it.sid || steps > nodes.length) {
                under = null;
                break;
            }
        }
        children.set(under ?? ROOTS, [...(children.get(under ?? ROOTS) ?? []), it]);
    }
    const order = [];
    const parent = new Map();
    const walk = (key, openParent) => {
        for (const it of (children.get(key) ?? []).sort((a, b) => (before(a, b) ? -1 : 1))) {
            if (!it.del) {
                order.push(it);
                parent.set(it.sid, openParent);
            }
            walk(it.sid, it.del ? openParent : it.sid);
        }
    };
    walk(ROOTS, null);
    return { order, parent };
}

// Parent of each node of an ordered list, kept only where it is an ancestor of the node before
// it (so the list is a depth-first walk of the result); pinned tabs neither nest nor parent,
// and a branch never crosses into another window.
export function tree(seq) {
    const out = new Map();
    let chain = [];
    let win;
    for (const n of seq) {
        if (n.win !== win) {
            chain = [];
            win = n.win;
        }
        const at = n.pin || !n.par ? -1 : chain.lastIndexOf(n.par);
        chain = n.pin ? [] : [...chain.slice(0, at + 1), n.sid];
        out.set(n.sid, at < 0 ? null : n.par);
    }
    return out;
}

// Indexes of a longest run of `seq` that is already in order.
export function longestOrdered(seq, isBefore) {
    const len = [];
    const prev = [];
    let best = -1;
    for (let i = 0; i < seq.length; i++) {
        len[i] = 1;
        prev[i] = -1;
        for (let j = 0; j < i; j++) {
            if (len[j] + 1 > len[i] && isBefore(seq[j], seq[i])) {
                len[i] = len[j] + 1;
                prev[i] = j;
            }
        }
        if (best < 0 || len[i] > len[best]) {
            best = i;
        }
    }
    const keep = new Set();
    for (let i = best; i >= 0; i = prev[i]) {
        keep.add(i);
    }
    return keep;
}

// Browser -> model. `local` is this browser's syncable tabs in order: { sid, u, t, pin, par }
// (u null while unknown, par the opener's sid). `opts`: { now, order, pending }.
// Returns the sids whose record changed.
export function capture(state, local, opts) {
    const { model, shadow } = state;
    const dirty = new Set();
    const joined = new Set(); // tabs whose group of siblings changed: their old position means nothing there
    const parent = tree(local);

    for (const tab of local) {
        let it = model[tab.sid];
        if (!it || it.del) {
            // closed elsewhere and still open here: reconcile closes it; without a shadow it was reopened
            if (!tab.u || (it && shadow[tab.sid])) {
                continue;
            }
            it = model[tab.sid] = { sid: tab.sid, u: tab.u, t: tab.t, pin: tab.pin, par: parent.get(tab.sid) };
            it.fold = tab.fold === true;
            shadow[tab.sid] = { u: it.u, pin: it.pin, par: it.par, fold: tab.fold };
            dirty.add(tab.sid);
            joined.add(tab.sid);
            continue;
        }
        const sh = (shadow[tab.sid] ??= { u: tab.u ?? it.u, pin: tab.pin, par: parent.get(tab.sid), pos: it.pos });
        // An address counts as changed here only if someone was looking when it changed. A tab
        // that wanders by itself (a redirect at start-up, a web app) is noted and not sent.
        if (tab.u && !tab.user && tab.u !== (sh.seen ?? sh.u)) {
            sh.seen = tab.u;
        }
        if (tab.u && tab.user && tab.u !== sh.u) {
            sh.u = sh.seen = tab.u;
            if (it.u !== tab.u) {
                it.u = tab.u;
                it.t = tab.t;
                dirty.add(tab.sid);
            }
        }
        if (!it.t && tab.t && tab.u === it.u) {
            it.t = tab.t;
            dirty.add(tab.sid);
        }
        // tab.fold is undefined where the tree extension cannot be asked: then nothing is known
        if (tab.fold !== undefined && sh.fold === undefined) {
            // first sight: a branch already folded here wins over a record that is not
            sh.fold = tab.fold;
            if (tab.fold && !it.fold) {
                it.fold = true;
                dirty.add(tab.sid);
            }
        } else if (tab.fold !== undefined && tab.fold !== sh.fold) {
            sh.fold = tab.fold;
            if (it.fold !== tab.fold) {
                it.fold = tab.fold;
                dirty.add(tab.sid);
            }
        }
        if (tab.pin !== sh.pin) {
            sh.pin = tab.pin;
            joined.add(tab.sid);
            if (it.pin !== tab.pin) {
                it.pin = tab.pin;
                dirty.add(tab.sid);
            }
        }
        const par = parent.get(tab.sid);
        if (par === sh.par) {
            opts.pending.delete(tab.sid);
        } else if (par === null && !confirmedUnnest(tab.sid, opts)) {
            // not yet believed: the tree extension may be halfway through rewriting its openers
        } else if (par !== null && agreedAbove(shadow, tab.sid, par)) {
            // the new parent is still this tab's child in what was agreed: wait until its own move is believed
        } else {
            opts.pending.delete(tab.sid);
            sh.par = par;
            joined.add(tab.sid);
            if (it.par !== par) {
                it.par = par;
                dirty.add(tab.sid);
            }
        }
    }

    captureOrder(state, local, dirty, joined, !opts.order);
    for (const sid of dirty) {
        model[sid].v = [++state.clock, state.client];
    }
    return [...dirty];
}

// Whether `sid` is `of` or above it in the agreed tree.
function agreedAbove(shadow, sid, of) {
    const seen = new Set();
    for (let up = of; up && !seen.has(up); up = shadow[up]?.par) {
        if (up === sid) {
            return true;
        }
        seen.add(up);
    }
    return false;
}

function confirmedUnnest(sid, opts) {
    const first = opts.pending.get(sid) ?? opts.now;
    opts.pending.set(sid, first);
    return opts.now - first >= UNNEST_CONFIRM_MS;
}

// Within each group of siblings, tabs that left the order last agreed (or just joined the group)
// get a position between their new neighbours. While order is frozen only tabs that joined a
// group are placed: the others may still sit where the mirror left them halfway.
function captureOrder(state, local, dirty, joined, frozen) {
    const { model, shadow } = state;
    const groupOf = (sid) => (shadow[sid].pin ? ' pinned' : (shadow[sid].par ?? ROOTS));
    const groups = new Map();
    for (const tab of local) {
        if (model[tab.sid] && !model[tab.sid].del) {
            const key = groupOf(tab.sid);
            groups.set(key, [...(groups.get(key) ?? []), tab.sid]);
        }
    }
    const here = new Set(local.map((tab) => tab.sid));
    for (const [group, seq] of groups) {
        const set = (sid, pos) => {
            if (model[sid].pos !== pos) {
                model[sid].pos = pos;
                dirty.add(sid);
            }
            shadow[sid].pos = pos;
        };
        const placed = seq.filter((sid) => Number.isFinite(shadow[sid].pos) && !joined.has(sid));
        const inOrder = longestOrdered(placed, (a, b) =>
            before({ sid: a, pos: shadow[a].pos }, { sid: b, pos: shadow[b].pos })
        );
        const fixed = new Set(frozen ? placed : placed.filter((_, n) => inOrder.has(n)));
        for (let i = 0; i < seq.length; i++) {
            if (fixed.has(seq[i])) {
                continue;
            }
            const next = seq.slice(i + 1).find((sid) => fixed.has(sid));
            // the first of the group goes after the siblings this browser has not opened yet
            const elsewhere = Object.values(model).filter(
                (it) => !it.del && !here.has(it.sid) && Number.isFinite(it.pos)
            );
            const absent = elsewhere
                .filter((it) => (it.pin ? ' pinned' : (it.par ?? ROOTS)) === group)
                .map((it) => it.pos);
            const a = i > 0 ? shadow[seq[i - 1]].pos : absent.length && next === undefined ? Math.max(...absent) : null;
            const b = next === undefined ? null : shadow[next].pos;
            const pos = a === null ? (b === null ? 0 : b - 1) : b === null ? a + 1 : (a + b) / 2;
            if (!frozen && a !== null && b !== null && !(a < pos && pos < b)) {
                // no room left between the neighbours: renumber the group
                seq.forEach((sid, j) => set(sid, j));
                break;
            }
            set(seq[i], pos);
        }
    }
}

export function tombstone(state, sid, now) {
    const old = state.model[sid];
    if (old && !old.del) {
        const where = { par: old.par ?? null, pin: old.pin === true, pos: old.pos };
        state.model[sid] = { sid, del: true, d: now, v: [++state.clock, state.client], ...where };
    }
    delete state.shadow[sid];
}

// Model -> browser. `all` is every tab of the normal windows in order:
// { id, sid, win, active, loaded, pin, par } (sid null when not mirrored, par the opener's sid).
//   navigate: [{ id, sid }]             the tab being looked at follows in place
//   pin:      [{ id, sid, pinned }]
//   remove:   [{ id, sid }]              leaves first
//   place:    [{ sid, id, win, par, create, move, agreed }] in target order; a new or moved
//                                        tab goes right after the entry before it in its window
//   unsafe:   the tree could not be made to match, so nothing may be moved this time
//   stale:    a loaded tab keeps its old address until someone looks at it
//   below:    sids of branches that hold the tab in front (folding one would pull that tab away)
export function plan(state, all, ctx) {
    const { model, shadow } = state;
    const { order: target, parent: wanted } = arrange(model);
    const mirrored = all.filter((t) => t.sid);
    const actual = tree(mirrored);
    const local = all.map((t) => ({ ...t, par: t.sid ? actual.get(t.sid) : null }));
    const tabs = new Map(local.filter((t) => t.sid).map((t) => [t.sid, t]));
    const out = { navigate: [], pin: [], remove: [], place: [], unsafe: false, stale: false, below: new Set() };

    // The tab in front and the branch above it are never rebuilt. A loaded tab, and the branch
    // above it, is not rebuilt for a new address alone: it keeps running and catches up when looked at.
    const blocked = new Set();
    const running = new Set();
    for (const t of local) {
        for (let sid = t.active ? tabs.get(t.sid)?.par : null; sid; sid = tabs.get(sid)?.par) {
            out.below.add(sid);
        }
        for (let sid = t.active ? t.sid : null; sid && !blocked.has(sid); sid = tabs.get(sid)?.par) {
            blocked.add(sid);
        }
        for (let sid = t.loaded || t.active ? t.sid : null; sid && !running.has(sid); sid = tabs.get(sid)?.par) {
            running.add(sid);
        }
    }

    const replace = new Set();
    for (const it of target) {
        const t = tabs.get(it.sid);
        const sh = shadow[it.sid];
        if (!t || !sh) {
            continue;
        }
        const url = it.u !== sh.u;
        const mismatch = wanted.get(it.sid) !== t.par;
        // a parent that changed here and is not in the record yet is a local change still to be
        // read; until then the record's position belongs to its old siblings and must not be used
        const waiting = it.par === sh.par && sh.par !== t.par;
        const structure = (mismatch && !waiting) || replace.has(wanted.get(it.sid));
        if (waiting) {
            out.unsafe = true;
        }
        if (!url && !structure) {
            continue;
        }
        if (!(structure ? blocked : running).has(it.sid)) {
            replace.add(it.sid);
        } else if (structure) {
            out.unsafe = true;
        } else if (t.active && ctx.present) {
            out.navigate.push({ id: t.id, sid: it.sid });
        } else {
            out.stale = true;
        }
    }

    const wins = new Map();
    for (const t of local) {
        if (!wins.has(t.win)) {
            wins.set(t.win, []);
        }
        if (t.sid && model[t.sid] && !model[t.sid].del && !replace.has(t.sid)) {
            wins.get(t.win).push(t);
        }
    }
    const rank = new Map(target.map((it, i) => [it.sid, i]));
    const movers = new Set();
    for (const kept of wins.values()) {
        const steady = kept.filter((t) => model[t.sid].pin === t.pin);
        const inOrder = longestOrdered(steady, (a, b) => rank.get(a.sid) < rank.get(b.sid));
        for (const t of kept.filter((k) => !steady.includes(k))) {
            // pinning or unpinning makes the tab a root, so it can be moved alone
            movers.add(t.sid);
        }
        for (const t of steady.filter((_, i) => !inOrder.has(i))) {
            const branch = kept.filter((k) => {
                for (let sid = k.par; sid; sid = tabs.get(sid)?.par) {
                    if (sid === t.sid) {
                        return true;
                    }
                }
                return false;
            });
            if (!branch.length) {
                movers.add(t.sid);
            } else if ([t, ...branch].some((k) => blocked.has(k.sid))) {
                out.unsafe = true;
            } else {
                // a tab cannot be moved with its children: build the branch again in place
                [t, ...branch].forEach((k) => replace.add(k.sid));
            }
        }
    }

    for (const t of [...local].reverse()) {
        if (t.sid && (replace.has(t.sid) || model[t.sid]?.del)) {
            out.remove.push({ id: t.id, sid: t.sid });
        }
    }
    for (const it of target) {
        const t = tabs.get(it.sid);
        const create = !t || replace.has(it.sid);
        if (t && !create && it.pin !== t.pin) {
            out.pin.push({ id: t.id, sid: it.sid, pinned: it.pin });
        }
        out.place.push({
            sid: it.sid,
            id: create ? null : t.id,
            win: t ? t.win : ctx.mainWin,
            par: wanted.get(it.sid),
            create,
            move: create || movers.has(it.sid),
            agreed: !create && wanted.get(it.sid) === t.par
        });
    }
    return out;
}

// After the browser was brought in line with the record: remember that as the agreed state.
function settle(state, sid, fields) {
    const it = state.model[sid];
    if (it && !it.del) {
        const sh = (state.shadow[sid] ??= {});
        for (const f of fields) {
            sh[f] = it[f];
        }
        if (fields.includes('u')) {
            delete sh.seen;
        }
    }
}

// Run a plan against `browser`:
//   tabs() -> the list plan() takes         remove(id, forget)  navigate(id, url)
//   create(record, win, parentId) -> id     pin(id, pinned)     moveAfter(id, prevId, pinned)
//   fold(id, folded) -> true done, false refused, undefined when folds cannot be set here
// Order stays frozen (state.frozen) for as long as a plan comes back unsafe.
export async function reconcile(state, browser, ctx) {
    const todo = plan(state, await browser.tabs(), ctx);
    // the user may close a tab while this runs: its record is then gone and its steps are skipped
    const open = (sid) => state.model[sid] && !state.model[sid].del;
    for (const { id, sid } of todo.navigate.filter((s) => open(s.sid))) {
        await browser.navigate(id, state.model[sid].u);
        settle(state, sid, ['u']);
    }
    for (const { id, sid } of todo.remove) {
        // a tab closed only to be rebuilt should not sit in the user's list of closed tabs
        await browser.remove(id, !state.model[sid].del);
        if (state.model[sid].del) {
            delete state.shadow[sid];
        }
    }
    for (const { id, sid, pinned } of todo.pin.filter((s) => open(s.sid))) {
        await browser.pin(id, pinned);
        settle(state, sid, ['pin']);
    }
    const ids = new Map(todo.place.filter((s) => s.id !== null).map((s) => [s.sid, s.id]));
    const last = new Map();
    for (const step of todo.place.filter((s) => open(s.sid))) {
        const it = state.model[step.sid];
        if (step.create) {
            const id = await browser.create(it, step.win, ids.get(step.par) ?? null);
            if (id === null) {
                continue; // refused by the browser: tried again next time
            }
            ids.set(step.sid, id);
            settle(state, step.sid, ['u', 'pin', 'par']);
            state.shadow[step.sid].fold = false; // a new tab starts unfolded
        } else if (step.agreed) {
            settle(state, step.sid, ['par']);
        }
        if (!todo.unsafe) {
            if (step.move) {
                await browser.moveAfter(ids.get(step.sid), last.get(`${step.win}/${it.pin}`) ?? null, it.pin);
            }
            settle(state, step.sid, ['pos']);
        }
        last.set(`${step.win}/${it.pin}`, ids.get(step.sid));
    }
    // Folds last, once every branch has its children. Only where this browser's fold state is
    // known (shadow.fold), and never over the tab in front.
    for (const step of todo.unsafe ? [] : todo.place.filter((s) => open(s.sid) && ids.has(s.sid))) {
        const it = state.model[step.sid];
        const sh = state.shadow[step.sid];
        if (sh?.fold === undefined || sh.fold === it.fold) {
            continue;
        }
        if (it.fold && todo.below.has(step.sid)) {
            todo.stale = true;
            continue;
        }
        const done = await browser.fold(ids.get(step.sid), it.fold);
        if (done) {
            sh.fold = it.fold;
        } else if (done === false) {
            todo.stale = true;
        }
    }
    state.frozen = todo.unsafe;
    return todo;
}
