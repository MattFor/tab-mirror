// Browser side of the mirror: reads tabs into the model, applies the model to tabs, talks to the relay.
import { BLANK, SYNCABLE, capture, merge, newer, reconcile, tombstone } from './core.js';

const SCAN_DELAY = 400; // after a tab event
const SCAN_EVERY = 5000; // opener ids change without an event
const QUIET = 1000; // the tree extension reacts to our changes; do not read those as the user's
const START_QUIET = 2000; // session restore is over when no tab appeared for this long
const PRESENT_IDLE = 60; // seconds without input before nobody is looking
const RELAY_SILENCE = 45000;
const SETTLE = 5000; // a page that just loaded may still redirect itself

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const EMPTY = /^(about:(blank|newtab|home)|chrome:\/\/browser\/content\/blanktab\.html)$/;
// Sidebery; only its fork MattFor/sidebery-fold-api answers questions about folded branches
const TREE = '{3c078156-979c-498b-8990-85f7987dd929}';
// What a tab shows as far as the mirror cares: a web address, an empty tab, or nothing it can mirror.
const address = (tab) => (EMPTY.test(tab.url) ? BLANK : SYNCABLE.test(tab.url) ? tab.url : null);
const sidOf = new Map(); // tab id -> sid
const tabOf = new Map(); // sid -> tab id
const ours = new Set(); // tab ids we are closing ourselves
const fragile = new Map(); // tab id -> until when its closing counts as a side effect of ours
const pending = new Map(); // tabs that seem to have lost their parent, see capture()
const hadOpener = new Set(); // tab ids seen with an opener since the browser started
const navigated = new Set(); // tab ids whose address changed while someone was looking at them
const settling = new Map(); // tab id -> until when a new address is the page finding its feet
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
    hadOpener.delete(id);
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

// Firefox does not restore opener ids, the tree extension sets them again once its sidebar runs
// (a root gets itself as opener). So a tab that never had one since the browser started says
// nothing: keep what was agreed.
function parentOf(tab) {
    if (tab.openerTabId !== undefined) {
        hadOpener.add(tab.id);
        return tab.openerTabId === tab.id ? null : (sidOf.get(tab.openerTabId) ?? null);
    }
    return hadOpener.has(tab.id) ? null : (state.shadow[sidOf.get(tab.id)]?.par ?? null);
}

// Which tabs head a folded branch, per window: a set of tab ids, or nothing for a window whose
// tree extension did not answer (no fork installed, sidebar closed).
async function readFolds(tabs) {
    const folds = new Map();
    for (const windowId of new Set(tabs.map((t) => t.windowId))) {
        const ids = await browser.runtime.sendMessage(TREE, { type: 'sidebery-folds', windowId }).catch(() => null);
        if (Array.isArray(ids)) {
            folds.set(windowId, new Set(ids));
        }
    }
    return folds;
}

async function scan() {
    if (!state.ready) {
        return;
    }
    while (Date.now() < quietUntil) {
        await sleep(quietUntil - Date.now());
    }
    const tabs = await readTabs();
    await identify(tabs);
    const folds = await readFolds(tabs);
    const local = tabs
        .filter((t) => sidOf.has(t.id))
        .map((t) => ({
            sid: sidOf.get(t.id),
            u: t.status === 'complete' ? address(t) : null,
            user: navigated.has(t.id),
            fold: folds.get(t.windowId)?.has(t.id),
            t: t.title,
            pin: t.pinned,
            par: parentOf(t),
            win: t.windowId
        }));
    const changed = capture(state, local, { now: Date.now(), order: !state.frozen, pending });
    for (const t of tabs.filter((tab) => tab.status === 'complete')) {
        navigated.delete(t.id);
    }
    if (changed.length) {
        save();
        await push(changed);
    }
}

const view = {
    async tabs() {
        const tabs = await readTabs();
        await identify(tabs);
        return tabs.map((t) => ({
            id: t.id,
            sid: sidOf.get(t.id) ?? null,
            win: t.windowId,
            active: t.active,
            // an empty tab has nothing to lose, so it may be swapped like an unloaded one
            loaded: !t.discarded && address(t) !== BLANK,
            pin: t.pinned,
            par: parentOf(t)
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
        await sleep(150);
        const gone = tabs.find((t) => t.id === id);
        const [last] = forget && gone ? await browser.sessions.getRecentlyClosed({ maxResults: 1 }) : [];
        if (last?.tab && last.tab.url === gone.url && last.tab.windowId === gone.windowId) {
            await browser.sessions.forgetClosedTab(last.tab.windowId, last.tab.sessionId).catch(() => {});
        }
    },

    async navigate(id, url) {
        settling.set(id, Infinity);
        await browser.tabs.update(id, { url: url === BLANK ? 'about:blank' : url }).catch(() => {});
    },

    // An unloaded tab: nothing is fetched until someone opens it.
    async create(it, win, parentId) {
        // an empty tab is the browser's own new tab page; anything else starts unloaded
        const page = it.u === BLANK ? {} : { url: it.u, title: it.t || it.u, discarded: true };
        const props = { ...page, active: false, windowId: win };
        const parent = parentId === null ? null : await browser.tabs.get(parentId).catch(() => null);
        if (parent?.windowId === win) {
            props.openerTabId = parentId;
        }
        let tab;
        try {
            tab = await browser.tabs.create(props);
        } catch (e) {
            console.error('tab-mirror: cannot open', it.sid, e);
            return null;
        }
        await browser.sessions.setTabValue(tab.id, 'sid', it.sid);
        bind(tab.id, it.sid);
        // the tree extension places a new tab itself; moving it before that is ignored
        let index;
        for (let n = 0; n < 8 && index !== tab.index; n++) {
            index = tab.index;
            await sleep(400);
            tab = await browser.tabs.get(tab.id);
        }
        if (it.pin) {
            await this.pin(tab.id, true);
        }
        return tab.id;
    },

    async pin(id, pinned) {
        await browser.tabs.update(id, { pinned }).catch(() => {});
        await sleep(200);
    },

    async fold(id, folded) {
        const done = await browser.runtime
            .sendMessage(TREE, { type: 'sidebery-fold', tabId: id, folded })
            .catch(() => null);
        return typeof done === 'boolean' ? done : undefined;
    },

    async moveAfter(id, prevId, pinned) {
        const tab = await browser.tabs.get(id).catch(() => null);
        if (!tab) {
            return; // closed by the user meanwhile
        }
        const tabs = await browser.tabs.query({ windowId: tab.windowId });
        const prev = tabs.find((t) => t.id === prevId);
        let index = prev ? prev.index + 1 : pinned ? 0 : tabs.filter((t) => t.pinned).length;
        if (tab.index < index) {
            index--;
        }
        if (tab.index !== index) {
            await browser.tabs.move(id, { index });
            await sleep(150);
        }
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
    const todo = await reconcile(state, view, { present: await present(), mainWin: await mainWindow() });
    held = todo.unsafe || todo.stale;
    // a change here that is not believed yet clears up in seconds; anything else waits for a tab switch
    if (todo.unsafe && retries-- > 0) {
        setTimeout(applySoon, 3000);
    }
    if (todo.navigate.length || todo.remove.length || todo.pin.length || todo.place.some((s) => s.create || s.move)) {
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
    // what the browser loaded by itself at start-up (pinned tabs, the tab in front) settles too
    for (const tab of (await readTabs()).filter((t) => !t.discarded)) {
        settling.set(tab.id, tab.status === 'complete' ? Date.now() + SETTLE : Infinity);
    }
    listen();
    connect();
}

start();
