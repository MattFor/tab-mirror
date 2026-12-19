// Sync logic without browser APIs, shared by the background page and the unit tests.
//
// state.model:  sid -> record { sid, u, t, pin, par, pos, fold, color, name, seps, ends, v: [counter, client], del?, d? }
// state.shadow: sid -> { u, pin, par, pos, fold, color, name, seps, ends } as last agreed between this browser and the model.
// A field where the browser differs from the shadow changed here; one where the model differs
// from the shadow changed elsewhere. The tree (par, fold, color, name, the separators and
// containers that start on a tab: seps, outermost first, and how many containers end on it:
// ends) comes from the tree extension; in a window where it does not answer those fields are
// unknown (undefined) and nothing structural changes there.

export const SYNCABLE = /^https?:\/\//;
// what a record holds for an empty tab, whichever page the browser shows in one
export const BLANK = 'about:newtab';
const COLOR = /^[\w#-]{1,32}$/;
// what the tree extension keeps for a tab besides its parent; null is "none", undefined "not known"
const LOOKS = ['fold', 'color', 'name', 'seps', 'ends'];
// what the tree extension sets with one call
const SET = ['color', 'name', 'seps', 'ends'];
const MARKS = ['seps', 'ends'];
// what of a tab the browser restores at start; pos stands for the order
const RESTORED = ['pin', 'par', 'pos', ...LOOKS];
const SEP_MAX = 100;
// the most separators and containers that start or end on one tab
export const SEP_DEPTH = 16;

// A group's color as the tree extension draws it: a color name or #rrggbb
const HEAD_COLOR = /^(#[0-9a-fA-F]{6}|blue|turquoise|cyan|green|yellow|orange|red|pink|purple|gray)$/;

// The heads of a tab as records hold them: null for none, else [{ name, folded, box?, color? }]
// with box true for a container, false for a separator, absent when the tree extension does not
// say. color is null for none and absent when the tree extension does not say: it then keeps the
// color it has. Returns undefined for anything else.
export function heads(v) {
    if (v === null || (Array.isArray(v) && !v.length)) {
        return null;
    }
    if (!Array.isArray(v) || v.length > SEP_DEPTH) {
        return undefined;
    }
    const out = [];
    for (const h of v) {
        const name = typeof h?.name === 'string' && h.name.length <= SEP_MAX;
        const box = h?.box === undefined || typeof h.box === 'boolean';
        const color = h?.color === undefined || h.color === null || HEAD_COLOR.test(h.color);
        if (!name || !box || !color || (h.folded !== undefined && typeof h.folded !== 'boolean')) {
            return undefined;
        }
        out.push({
            name: h.name,
            folded: h.folded === true,
            ...(h.box !== undefined && { box: h.box }),
            ...(h.color !== undefined && { color: h.color })
        });
    }
    return out;
}

// A field's values are the same; a list of heads by what it holds, where a head with no color key
// (from Tab Mirror 1.0) and one with color null are the same head
const headsKey = (v) =>
    JSON.stringify(v.map((h) => (h && typeof h === 'object' ? { ...h, color: h.color ?? null } : h)));
const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && headsKey(a) === headsKey(b));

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
    // a record from a version without colors or titles leaves them unknown
    const color = it.color === null || (typeof it.color === 'string' && COLOR.test(it.color));
    const name = it.name === null || typeof it.name === 'string';
    // nor separators and containers; the fields of 0.4 (sep, sepFold, sepEnd) are not read
    const seps = heads(it.seps);
    const ends = Number.isInteger(it.ends) && it.ends >= 0 && it.ends <= SEP_DEPTH;
    return {
        sid: it.sid,
        v: it.v,
        u: it.u,
        t: String(it.t ?? '').slice(0, 300),
        pin: it.pin === true,
        fold: it.fold === true,
        par: typeof it.par === 'string' ? it.par : null,
        pos: it.pos,
        ...(color && { color: it.color }),
        ...(name && { name: it.name === null ? null : it.name.slice(0, 300) }),
        ...(seps !== undefined && { seps }),
        ...(ends && { ends: it.ends })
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
// A pinned tab heads a branch but is never in one; the browser keeps pinned tabs first, so the
// branches of pinned tabs come right after them, then the other tabs. A closed tab keeps its
// place in the walk while its record lives, so children it left behind stay where it was.
// Returns { order: [record], parent: sid -> sid | null }.
export function arrange(model) {
    const placed = (it) => !it.del || Number.isFinite(it.pos);
    const nodes = Object.values(model).filter(placed);
    const children = new Map();
    for (const it of nodes) {
        let under = it.pin ? null : (it.par ?? null);
        // a parent that is forgotten or its own descendant is no parent
        for (let up = under, steps = 0; up !== null; up = model[up].pin ? null : (model[up].par ?? null), steps++) {
            if (!model[up] || !placed(model[up]) || up === it.sid || steps > nodes.length) {
                under = null;
                break;
            }
        }
        children.set(under ?? ROOTS, [...(children.get(under ?? ROOTS) ?? []), it]);
    }
    const order = [];
    const parent = new Map();
    const sorted = (key) => (children.get(key) ?? []).sort((a, b) => (before(a, b) ? -1 : 1));
    const visit = (it, openParent) => {
        if (!it.del) {
            order.push(it);
            parent.set(it.sid, openParent);
        }
    };
    const walk = (key, openParent) => {
        for (const it of sorted(key)) {
            visit(it, openParent);
            walk(it.sid, it.del ? openParent : it.sid);
        }
    };
    const roots = sorted(ROOTS);
    const pinned = roots.filter((it) => it.pin);
    pinned.forEach((it) => visit(it, null));
    pinned.forEach((it) => walk(it.sid, it.del ? null : it.sid));
    for (const it of roots.filter((r) => !r.pin)) {
        visit(it, null);
        walk(it.sid, it.del ? null : it.sid);
    }
    return { order, parent };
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

// The tabs the browser brought back at start: sid -> what of them was not read yet.
export const restoring = (sids) => new Map(sids.map((sid) => [sid, new Set(RESTORED)]));

// What the browser restores at start can be older than the records: after a crash its session
// file lags behind by seconds. So the first value read after a start is taken as agreed where
// a value was agreed before, and reconcile gives the tab the record's value again.
function restore(sh, tab, pending) {
    for (const f of pending) {
        if (f !== 'pos' && tab[f] !== undefined) {
            if (sh[f] !== undefined) {
                sh[f] = tab[f];
            }
            pending.delete(f);
        }
    }
}

// Browser -> model. `local` is this browser's syncable tabs in order:
// { sid, u, t, pin, par, fold, color, name, win } (u null while unknown; par, fold, color and
// name undefined where the tree extension did not answer). `opts`: { order, restored }, with
// restored from restoring(); capture takes from it what it read, reconcile the order it laid out.
// Returns the sids whose record changed.
export function capture(state, local, opts) {
    const { model, shadow } = state;
    const restored = opts.restored ?? new Map();
    const dirty = new Set();
    const joined = new Set(); // tabs whose group of siblings changed: their old position means nothing there
    let frozen = !opts.order;

    for (const tab of local) {
        let it = model[tab.sid];
        const pending = restored.get(tab.sid);
        if (!it || it.del) {
            pending?.delete('pos'); // no record lays it out
            // closed elsewhere and still open here: reconcile closes it; without a shadow it was
            // reopened, unless the browser brought it back at start after a crash
            if (!tab.u || (it && (shadow[tab.sid] || pending))) {
                continue;
            }
            restored.delete(tab.sid);
            it = model[tab.sid] = { sid: tab.sid, u: tab.u, t: tab.t, pin: tab.pin, par: tab.par ?? null };
            it.fold = tab.fold === true;
            shadow[tab.sid] = { u: it.u, pin: it.pin, par: tab.par, fold: tab.fold };
            // what the tree extension did not say stays unknown: a record that said "none" would
            // wipe what the tab shows once the tree extension answers
            for (const f of SET) {
                if (tab[f] !== undefined) {
                    it[f] = shadow[tab.sid][f] = tab[f];
                }
            }
            dirty.add(tab.sid);
            joined.add(tab.sid);
            continue;
        }
        const sh = (shadow[tab.sid] ??= { u: tab.u ?? it.u, pin: tab.pin, pos: it.pos });
        if (pending) {
            restore(sh, tab, pending);
            // the order the browser restored is not a move made here, until reconcile lays it out
            frozen ||= pending.has('pos');
        }
        const take = (field, value) => {
            sh[field] = value;
            if (!same(it[field], value)) {
                it[field] = value;
                dirty.add(tab.sid);
            }
        };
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
        for (const f of LOOKS) {
            if (tab[f] === undefined || same(tab[f], sh[f])) {
                continue;
            }
            if (sh[f] !== undefined) {
                take(f, tab[f]);
            } else {
                // first sight: what is here counts as agreed; it fills a record that does not know
                // the field, and a branch already folded here wins over an unfolded record. A copy
                // the mirror made here fills nothing: what it lacks is not what its tab has elsewhere
                sh[f] = tab[f];
                if ((it[f] === undefined && !sh.copy) || (f === 'fold' && tab.fold && !it.fold)) {
                    take(f, tab[f]);
                }
            }
        }
        if (tab.pin !== sh.pin) {
            joined.add(tab.sid);
            take('pin', tab.pin);
        }
        if (tab.par !== undefined && tab.par !== sh.par) {
            // at first sight the record wins: what is here may be from before a change elsewhere
            if (sh.par === undefined) {
                sh.par = tab.par;
            } else {
                joined.add(tab.sid);
                take('par', tab.par);
            }
        }
    }

    // a tab closed since is no longer the one restored, also when it is reopened
    const here = new Set(local.map((tab) => tab.sid));
    for (const [sid, pending] of restored) {
        if (!pending.size || !here.has(sid)) {
            restored.delete(sid);
        }
    }
    captureOrder(state, local, dirty, joined, frozen);
    for (const sid of dirty) {
        model[sid].v = [++state.clock, state.client];
    }
    return [...dirty];
}

// Within each group of siblings, tabs that left the order last agreed (or just joined the group)
// get a position between their new neighbours. While order is frozen only tabs that joined a
// group are placed: the others may still sit where the mirror left them halfway.
function captureOrder(state, local, dirty, joined, frozen) {
    const { model, shadow } = state;
    const groupOf = (sid) => (shadow[sid].pin ? ' pinned' : (shadow[sid].par ?? model[sid].par ?? ROOTS));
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
// { id, sid, win, active, loaded, pin, par } (sid null when not mirrored; par the parent's sid,
// null for none or an unmirrored parent, undefined where the tree extension did not answer).
//   navigate: [{ id, sid }]          the tab being looked at follows in place
//   pin:      [{ id, sid, pinned }]
//   create:   [{ sid, win }]          unloaded, in target order
//   windows:  [{ win, want: [{ sid, par }], layout }]  each window's mirrored tabs in target
//                                     order; layout when the window does not look like that yet
//   remove:   [{ id, sid }]           closed records, and copies swapped for a new address
//   ids:      sid -> tab id of the tabs kept
//   unsafe:   (set by reconcile) a window needs a layout its tree extension did not give: order stays frozen
//   stale:    a loaded tab keeps its old address until someone looks at it
//   below:    sids of branches that hold the tab in front (folding one would pull that tab away)
export function plan(state, all, ctx) {
    const { model, shadow } = state;
    const { order: target, parent: wanted } = arrange(model);
    const tabs = new Map(all.filter((t) => t.sid).map((t) => [t.sid, t]));
    const out = {
        navigate: [],
        pin: [],
        create: [],
        windows: [],
        remove: [],
        ids: new Map(),
        unsafe: false,
        stale: false,
        below: new Set()
    };

    for (const t of all.filter((tab) => tab.active)) {
        for (let sid = t.par, steps = 0; sid && steps < all.length; sid = tabs.get(sid)?.par, steps++) {
            out.below.add(sid);
        }
    }

    // An unloaded copy is swapped for an unloaded copy at the new address. A loaded tab keeps
    // running and catches up when looked at.
    const replace = new Set();
    for (const it of target) {
        const t = tabs.get(it.sid);
        const sh = shadow[it.sid];
        if (!t || !sh || it.u === sh.u) {
            continue;
        }
        if (!t.loaded && !t.active) {
            replace.add(it.sid);
        } else if (t.active && ctx.present) {
            out.navigate.push({ id: t.id, sid: it.sid });
        } else {
            out.stale = true;
        }
    }

    const winOf = new Map();
    for (const it of target) {
        const t = tabs.get(it.sid);
        winOf.set(it.sid, t ? t.win : ctx.mainWin);
        if (t && !replace.has(it.sid)) {
            out.ids.set(it.sid, t.id);
            if (it.pin !== t.pin) {
                out.pin.push({ id: t.id, sid: it.sid, pinned: it.pin });
            }
        } else {
            out.create.push({ sid: it.sid, win: winOf.get(it.sid) });
        }
    }
    for (const win of new Set(winOf.values())) {
        // a parent in another window cannot hold the tab
        const want = target
            .filter((it) => winOf.get(it.sid) === win)
            .map((it) => ({ sid: it.sid, par: winOf.get(wanted.get(it.sid)) === win ? wanted.get(it.sid) : null }));
        const have = all.filter((t) => t.win === win && out.ids.get(t.sid) === t.id);
        const layout =
            want.length !== have.length ||
            want.some((w, i) => w.sid !== have[i].sid || w.par !== have[i].par || model[w.sid].pin !== have[i].pin);
        out.windows.push({ win, want, layout });
    }

    for (const t of [...all].reverse()) {
        if (t.sid && model[t.sid] && out.ids.get(t.sid) !== t.id) {
            out.remove.push({ id: t.id, sid: t.sid });
        }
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
//   tabs() -> the list plan() takes      navigate(id, url)     pin(id, pinned)
//   create(record, win) -> id | null     remove(id, forget)
//   layout(win, [{ id, par }]) -> true done, false refused, undefined when the tree cannot be set
//   fold(id, folded), set(id, { color, name }) -> the same
// New tabs and the layout come before closing anything, so no branch is closed with its parent.
// Order stays frozen (state.frozen) for as long as a plan comes back unsafe. `ctx`: { present,
// mainWin, restored }, with restored the map capture takes.
export async function reconcile(state, browser, ctx) {
    const todo = plan(state, await browser.tabs(), ctx);
    const { model, shadow } = state;
    // the user may close a tab while this runs: its record is then gone and its steps are skipped
    const open = (sid) => model[sid] && !model[sid].del;
    for (const { id, sid } of todo.navigate.filter((s) => open(s.sid))) {
        await browser.navigate(id, model[sid].u);
        settle(state, sid, ['u']);
    }
    // a tab the browser pins or unpins hands its marks on, and a container that goes whole loses
    // them: the tab gets the record's marks back below, as the machine that pinned it shows them
    const repinned = new Set();
    for (const { id, sid, pinned } of todo.pin.filter((s) => open(s.sid))) {
        await browser.pin(id, pinned);
        settle(state, sid, ['pin']);
        repinned.add(sid);
    }
    const marked = (r) => r && (Array.isArray(r.seps) || r.ends > 0);
    // read before the copies below forget what the tabs they replace show
    const shown = new Set(todo.remove.filter((s) => marked(shadow[s.sid])).map((s) => s.sid));
    const fresh = new Set();
    for (const { sid, win } of todo.create.filter((s) => open(s.sid))) {
        const id = await browser.create(model[sid], win);
        if (id === null) {
            continue; // refused by the browser: tried again next time
        }
        todo.ids.set(sid, id);
        fresh.add(sid);
        settle(state, sid, ['u', 'pin']);
        shadow[sid].fold = false; // a new tab starts unfolded
        shadow[sid].copy = true;
        // what it shows is not known until set: a copy left unset now is not read as cleared
        for (const f of SET) {
            delete shadow[sid][f];
        }
    }
    const ready = new Set(); // tabs whose window has the tree the records ask for
    for (const { win, want, layout } of todo.windows) {
        const seq = want.filter((w) => open(w.sid) && todo.ids.has(w.sid));
        const id = (sid) => (sid === null ? null : (todo.ids.get(sid) ?? null));
        const done = layout
            ? await browser.layout(
                  win,
                  seq.map((w) => ({ id: id(w.sid), par: id(w.par) }))
              )
            : true;
        // while order is frozen a position is taken as agreed, so new tabs do not count as moved
        seq.forEach((w) => settle(state, w.sid, done ? ['par', 'pos'] : ['pos']));
        if (done) {
            seq.forEach((w) => {
                ready.add(w.sid);
                ctx.restored?.get(w.sid)?.delete('pos');
            });
        } else {
            todo.unsafe = true;
        }
    }
    for (const { id, sid } of todo.remove) {
        // a tab closed only to be swapped hands no separator or end on: its copy has them
        if (open(sid) && (shown.has(sid) || marked(model[sid]))) {
            await browser.set(id, { seps: null, ends: 0 });
        }
        // a tab closed only to be swapped should not sit in the user's list of closed tabs
        await browser.remove(id, open(sid));
        if (!open(sid)) {
            delete shadow[sid];
        }
    }
    // Folds once every branch has its children, then colors and titles; only where this
    // browser's state is known, and never folding over the tab in front.
    for (const sid of [...ready].filter(open)) {
        const it = model[sid];
        const sh = shadow[sid];
        const id = todo.ids.get(sid);
        if (sh.fold !== undefined && sh.fold !== it.fold) {
            const done = it.fold && todo.below.has(sid) ? false : await browser.fold(id, it.fold);
            if (done) {
                sh.fold = it.fold;
            } else if (done === false) {
                todo.stale = true;
            }
        }
        const change = {};
        for (const f of SET) {
            // a new tab may have taken a color from its parent: it gets the record's in any case
            const known = fresh.has(sid) || (repinned.has(sid) && MARKS.includes(f));
            if (it[f] !== undefined && (known || (sh[f] !== undefined && !same(sh[f], it[f])))) {
                change[f] = it[f];
            }
        }
        // set() answers true, or the fields it could set where the tree extension takes only some
        const done = Object.keys(change).length ? await browser.set(id, change) : false;
        if (done) {
            Object.assign(sh, done === true ? change : done);
        }
    }
    state.frozen = todo.unsafe;
    return todo;
}
