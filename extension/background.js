// Browser side of the mirror: reads tabs into the model, applies the model to tabs, talks to the relay.
import { BLANK, SYNCABLE, capture, heads, merge, newer, reconcile, restoring, tombstone } from './core.js';

const SCAN_DELAY = 150; // after a tab event
const SCAN_EVERY = 5000; // in case a change notice from the tree extension was lost
const QUIET = 400; // the tree extension reacts to our changes; do not read those as the user's
const START_QUIET = 2000; // session restore is over when no tab appeared for this long
const PRESENT_IDLE = 60; // seconds without input before nobody is looking
const RELAY_SILENCE = 45000;
const SETTLE = 5000; // a page that just loaded may still redirect itself

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const EMPTY = /^(about:(blank|newtab|home)|chrome:\/\/browser\/content\/blanktab\.html)$/;
// Sidebery; only its fork MattFor/sidebery answers questions about its tree
const TREE = '{3c078156-979c-498b-8990-85f7987dd929}';
const ask = (msg) => browser.runtime.sendMessage(TREE, msg).catch(() => undefined);
// What a tab shows as far as the mirror cares: a web address, an empty tab, or nothing it can mirror.
const address = (tab) => (EMPTY.test(tab.url) ? BLANK : SYNCABLE.test(tab.url) ? tab.url : null);
const sidOf = new Map(); // tab id -> sid
const tabOf = new Map(); // sid -> tab id
const ours = new Set(); // tab ids we are closing ourselves
const fragile = new Map(); // tab id -> until when its closing counts as a side effect of ours
const navigated = new Set(); // tab ids whose address changed while someone was looking at them
const settling = new Map(); // tab id -> until when a new address is the page finding its feet
let marksDoor = false; // the fork lists the heads of a tab, so it also takes them
let startTabs = new Set(); // ids of the tabs open when the mirror started, until the first scan
let restored = new Map(); // what of those tabs was not read yet, by sid
let cfg;
let base;
let state;
let stream;
let heard = 0;
let held = false; // the last reconcile left something for later
let retries = 0;
let quietUntil = 0;
let queue = Promise.resolve();
let scanTimer;
let reconcileTimer;
let saveTimer;

const serial = (fn) => (queue = queue.then(fn).catch((e) => console.error('tab-mirror', e)));

function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => browser.storage.local.set({ state }), 500);
}

function bind(id, sid) {
    sidOf.set(id, sid);
    tabOf.set(sid, id);
}

function unbind(id) {
    const sid = sidOf.get(id);
    sidOf.delete(id);
    navigated.delete(id);
    settling.delete(id);
    if (tabOf.get(sid) === id) {
        tabOf.delete(sid);
    }
    return sid;
}

async function readTabs() {
    const wins = await browser.windows.getAll({ windowTypes: ['normal'] });
    const normal = new Set(wins.filter((w) => !w.incognito).map((w) => w.id));
    const tabs = (await browser.tabs.query({})).filter((t) => normal.has(t.windowId));
    return tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
}

// Give every mirrored tab its sid: the one stored with the tab, or a new one once it shows a web page.
async function identify(tabs) {
    const open = new Set(tabs.map((t) => t.id));
    for (const id of [...sidOf.keys()]) {
        if (!open.has(id)) {
            unbind(id);
        }
    }
    for (const tab of tabs) {
        if (sidOf.has(tab.id)) {
            continue;
        }
        let sid = await browser.sessions.getTabValue(tab.id, 'sid');
        if (!sid || tabOf.has(sid)) {
            // nothing stored, or a duplicate of a tab that already carries this sid
            if (!address(tab) || tab.status !== 'complete') {
                continue;
            }
            sid = crypto.randomUUID();
            await browser.sessions.setTabValue(tab.id, 'sid', sid);
        }
        bind(tab.id, sid);
    }
}

// The tree extension's view of each tab: tab id -> { parentId, folded, color, title }, for the
// windows whose tree extension answered (the fork installed and its sidebar open). Asking also
// signs up for its change notices.
async function readTree(tabs) {
    const tree = new Map();
    for (const windowId of new Set(tabs.map((t) => t.windowId))) {
        const list = await ask({ type: 'sidebery-tree', windowId });
        for (const it of Array.isArray(list) ? list : []) {
            tree.set(it.id, it);
        }
        if (Array.isArray(list) && list.length) {
            marksDoor = Array.isArray(list[0].seps);
        }
    }
    return tree;
}

// Every tab with what the tree extension knows of it; undefined where it does not answer.
async function read() {
    const tabs = await readTabs();
    await identify(tabs);
    const tree = await readTree(tabs);
    return tabs.map((t) => {
        const node = tree.get(t.id);
        return {
            tab: t,
            par: node && (sidOf.get(node.parentId) ?? null),
            fold: node?.folded,
            color: node && (node.color ?? null),
            name: node && (node.title ?? null),
            // a fork from before nested containers says nothing of them: unknown, not "none"
            seps: node && Array.isArray(node.seps) ? heads(node.seps) : undefined,
            ends: node && Array.isArray(node.seps) && Number.isInteger(node.sepEnds) ? node.sepEnds : undefined
        };
    });
}

async function scan() {
    if (!state.ready) {
        return;
    }
    while (Date.now() < quietUntil) {
        await sleep(quietUntil - Date.now());
    }
    const rows = await read();
    if (startTabs.size) {
        restored = restoring(
            rows.filter(({ tab }) => startTabs.has(tab.id) && sidOf.has(tab.id)).map(({ tab }) => sidOf.get(tab.id))
        );
        startTabs.clear();
    }
    const left = () => [...restored.values()].reduce((n, fields) => n + fields.size, 0);
    const unread = left();
    const local = rows
        .filter(({ tab }) => sidOf.has(tab.id))
        .map(({ tab: t, ...tree }) => ({
            ...tree,
            sid: sidOf.get(t.id),
            u: t.status === 'complete' ? address(t) : null,
            user: navigated.has(t.id),
            t: t.title,
            pin: t.pinned,
            win: t.windowId
        }));
    const changed = capture(state, local, { order: !state.frozen, restored });
    for (const { tab } of rows.filter((row) => row.tab.status === 'complete')) {
        navigated.delete(tab.id);
    }
    if (changed.length) {
        save();
        await push(changed);
    }
    // this window may not be in the order every browser keeps yet, as with a new section; and
    // a tab read for the first time since the start gets the record's tree again
    if (changed.length || left() < unread) {
        retries = 2;
        applySoon();
    }
}

const view = {
    async tabs() {
        return (await read()).map(({ tab: t, par }) => ({
            id: t.id,
            sid: sidOf.get(t.id) ?? null,
            win: t.windowId,
            active: t.active,
            // an empty tab has nothing to lose, so it may be swapped like an unloaded one
            loaded: !t.discarded && address(t) !== BLANK,
            pin: t.pinned,
            par
        }));
    },

    async remove(id, forget) {
        // the tree extension may close the children of a folded parent along with it
        const tabs = await browser.tabs.query({});
        const under = (t) =>
            t && (t.openerTabId === id || under(tabs.find((p) => p.id === t.openerTabId && p.index < t.index)));
        for (const t of tabs.filter(under)) {
            fragile.set(t.id, Date.now() + 2000);
        }
        ours.add(id);
        unbind(id);
        await browser.tabs.remove(id).catch(() => {});
        const gone = tabs.find((t) => t.id === id);
        // the browser files a closed tab a moment later, after any it closed just before
        for (let n = 0; forget && gone && n < 10; n++) {
            await sleep(100);
            const recent = await browser.sessions.getRecentlyClosed({ maxResults: 5 });
            const it = recent.find((c) => c.tab?.url === gone.url && c.tab.windowId === gone.windowId)?.tab;
            if (it) {
                await browser.sessions.forgetClosedTab(it.windowId, it.sessionId).catch(() => {});
                break;
            }
        }
    },

    async navigate(id, url) {
        settling.set(id, Infinity);
        await browser.tabs.update(id, { url: url === BLANK ? 'about:blank' : url }).catch(() => {});
    },

    // An unloaded tab: nothing is fetched until someone opens it. The layout puts it in place.
    async create(it, win) {
        // an empty tab is the browser's own new tab page; anything else starts unloaded
        const page = it.u === BLANK ? {} : { url: it.u, title: it.t || it.u, discarded: true };
        let tab;
        try {
            tab = await browser.tabs.create({ ...page, active: false, windowId: win });
        } catch (e) {
            console.error('tab-mirror: cannot open', it.sid, e);
            return null;
        }
        await browser.sessions.setTabValue(tab.id, 'sid', it.sid);
        bind(tab.id, it.sid);
        if (it.pin) {
            await this.pin(tab.id, true); // a pinned tab cannot be created unloaded
        }
        return tab.id;
    },

    async pin(id, pinned) {
        await browser.tabs.update(id, { pinned }).catch(() => {});
        await sleep(200);
    },

    async fold(id, folded) {
        const done = await ask({ type: 'sidebery-fold', tabId: id, folded });
        return typeof done === 'boolean' ? done : undefined;
    },

    async layout(windowId, seq) {
        const tabs = seq.map((s) => ({ id: s.id, parentId: s.par ?? -1 }));
        const done = await ask({ type: 'sidebery-arrange', windowId, tabs });
        return typeof done === 'boolean' ? done : undefined;
    },

    // Answers the fields that were set: a fork from before nested containers takes no heads
    async set(id, change) {
        const { color, name, seps, ends } = change;
        const msg = { type: 'sidebery-set', tabId: id, color, title: name };
        const set = { ...change };
        if (marksDoor) {
            Object.assign(msg, { seps, sepEnds: ends });
        } else {
            delete set.seps;
            delete set.ends;
        }
        return (await ask(msg)) === true ? set : false;
    }
};

async function present() {
    const win = await browser.windows.getLastFocused().catch(() => null);
    return win?.focused === true && (await browser.idle.queryState(PRESENT_IDLE)) === 'active';
}

async function mainWindow() {
    const count = new Map();
    for (const tab of await readTabs()) {
        count.set(tab.windowId, (count.get(tab.windowId) ?? 0) + (sidOf.has(tab.id) ? 1 : 0));
    }
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
}

async function apply() {
    await scan();
    const todo = await reconcile(state, view, { present: await present(), mainWin: await mainWindow(), restored });
    held = todo.unsafe || todo.stale;
    // a change here that is not believed yet clears up in seconds; anything else waits for a tab switch
    if (todo.unsafe && retries-- > 0) {
        setTimeout(applySoon, 3000);
    }
    if (todo.navigate.length || todo.remove.length || todo.pin.length || todo.create.length) {
        quietUntil = Date.now() + QUIET;
    }
    save();
}

function scanSoon() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => serial(scan), SCAN_DELAY);
}

function applySoon() {
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => serial(apply), 200);
}

async function push(sids) {
    const items = sids.map((sid) => state.model[sid]).filter(Boolean);
    try {
        await fetch(`${base}/push`, { method: 'POST', body: JSON.stringify({ client: state.client, items }) });
    } catch {
        // the next connect sends everything the relay lacks
    }
}

// The first contact decides what a fresh install starts from.
async function begin(items) {
    if (cfg.firstRun === 'replace-pinned') {
        if (!items.some((it) => it?.pin === true && !it.del)) {
            return false; // the other machine's pinned tabs are not here yet
        }
        for (const tab of (await readTabs()).filter((t) => t.pinned)) {
            await view.remove(tab.id);
        }
    }
    state.ready = true;
    return true;
}

async function onRemote(items, snapshot) {
    heard = Date.now();
    if (!state.ready && !(await begin(items))) {
        return;
    }
    // records first, so tabs this browser adds on its first sync go after the ones already mirrored
    const taken = merge(state, items);
    await scan();
    if (snapshot) {
        const theirs = new Map(items.filter((it) => Array.isArray(it?.v)).map((it) => [it.sid, it.v]));
        const mine = Object.values(state.model).filter((it) => newer(it.v, theirs.get(it.sid)));
        await push(mine.map((it) => it.sid));
    }
    if (taken.length || snapshot) {
        retries = 2;
        save();
        applySoon();
    }
}

function online(up) {
    browser.browserAction.setBadgeText({ text: up ? '' : '!' });
    browser.browserAction.setTitle({ title: up ? 'Tab Mirror: connected' : 'Tab Mirror: relay not reachable' });
}

function connect() {
    stream?.close();
    heard = Date.now();
    stream = new EventSource(`${base}/events?client=${state.client}`);
    stream.addEventListener('state', (e) => serial(() => onRemote(JSON.parse(e.data), true)));
    stream.addEventListener('items', (e) => serial(() => onRemote(JSON.parse(e.data), false)));
    stream.addEventListener('ping', () => (heard = Date.now()));
    stream.onopen = () => online(true);
    stream.onerror = () => {
        online(false);
        // the browser retries a lost connection itself, but gives up on a refused one
        if (stream.readyState === EventSource.CLOSED) {
            setTimeout(connect, 5000);
        }
    };
}

function listen() {
    browser.tabs.onCreated.addListener(scanSoon);
    browser.tabs.onMoved.addListener(scanSoon);
    browser.tabs.onAttached.addListener(scanSoon);
    browser.tabs.onDetached.addListener(scanSoon);
    browser.tabs.onUpdated.addListener(
        (id, change, tab) => {
            // A tab that was just woken, or sent somewhere by us, may redirect itself: only what
            // happens after it came to rest, in front of someone, is the user going somewhere.
            if (change.discarded === false) {
                settling.set(id, Infinity);
            }
            if (change.status === 'complete' && settling.get(id) === Infinity) {
                settling.set(id, Date.now() + SETTLE);
            }
            if (change.url && tab.active && !(settling.get(id) > Date.now())) {
                present().then((there) => there && navigated.add(id));
            }
            if (change.discarded && held) {
                applySoon(); // an unloaded tab can take the address it was held back from
            }
            scanSoon();
        },
        { properties: ['url', 'status', 'pinned', 'discarded'] }
    );
    browser.tabs.onRemoved.addListener((id, info) => {
        const sid = unbind(id);
        // a closing window is not the user closing tabs, and quitting must never empty the other machine
        if (ours.delete(id) || !sid || info.isWindowClosing) {
            return;
        }
        if (fragile.get(id) > Date.now()) {
            applySoon(); // a side effect of our own changes: put the tab back
            return;
        }
        tombstone(state, sid, Date.now());
        save();
        serial(() => push([sid]));
    });
    // the tree extension tells when a parent, fold, color or title changed there
    browser.runtime.onMessageExternal.addListener((msg, sender) => {
        if (sender.id === TREE && msg?.type === 'sidebery-changed') {
            scanSoon();
        }
    });
    const maybeApply = () => held && applySoon();
    browser.tabs.onActivated.addListener(maybeApply);
    browser.windows.onFocusChanged.addListener(maybeApply);
    browser.idle.onStateChanged.addListener(maybeApply);
    setInterval(() => serial(scan), SCAN_EVERY);
    setInterval(() => Date.now() - heard > RELAY_SILENCE && connect(), 15000);
}

async function sessionRestored() {
    let last = Date.now();
    const seen = () => (last = Date.now());
    browser.tabs.onCreated.addListener(seen);
    await sleep(3000);
    while (Date.now() - last < START_QUIET) {
        await sleep(250);
    }
    browser.tabs.onCreated.removeListener(seen);
}

async function start() {
    cfg = await (await fetch(browser.runtime.getURL('config.json'))).json();
    base = `${cfg.relay}/${cfg.token}`;
    const fresh = {
        client: crypto.randomUUID().slice(0, 8),
        clock: 0,
        model: {},
        shadow: {},
        frozen: false,
        ready: false
    };
    state = (await browser.storage.local.get('state')).state ?? fresh;
    online(false);
    await sessionRestored();
    const open = await readTabs();
    startTabs = new Set(open.map((t) => t.id));
    // what the browser loaded by itself at start-up (pinned tabs, the tab in front) settles too
    for (const tab of open.filter((t) => !t.discarded)) {
        settling.set(tab.id, tab.status === 'complete' ? Date.now() + SETTLE : Infinity);
    }
    listen();
    connect();
}

start();
