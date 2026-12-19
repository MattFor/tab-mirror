// End-to-end: two Waterfox instances with real Sidebery, a relay each (B's follows A's), driven
// through the test driver extension. Needs Waterfox, Sidebery in a local profile, xlab and python3.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { buildXpi, root, sleep, startRig } from './rig.js';

const ID = 'tab-mirror@mattfor.com';
const TOKEN = 'e2e';
const rig = await startRig();
const base = rig.page('');
const relays = {};
const ports = {};

const freePort = () =>
    new Promise((ok) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => ok(port));
        });
    });

function relayUp(name) {
    const dir = path.join(rig.work, `relay-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const peer = name === 'B' ? `http://127.0.0.1:${ports.A}` : null;
    fs.writeFileSync(
        path.join(dir, 'relay.json'),
        JSON.stringify({ token: TOKEN, port: ports[name], tailnet: false, peer })
    );
    const log = fs.openSync(path.join(dir, 'log'), 'a');
    const env = { ...process.env, TAB_MIRROR_CONFIG: path.join(dir, 'relay.json'), XDG_STATE_HOME: dir };
    relays[name] = spawn('python3', [path.join(root, 'relay/relay.py')], { env, stdio: ['ignore', log, log] });
}

// the relay writes its state file a second after a change
function relayItems(name) {
    const file = path.join(rig.work, `relay-${name}`, 'tab-mirror/state.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

const TREE = '{3c078156-979c-498b-8990-85f7987dd929}';
// every tab with what the Sidebery fork's door says of it
const SNAP = `const tabs = (await browser.tabs.query({})).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
    const tree = {};
    for (const windowId of new Set(tabs.map((t) => t.windowId))) {
        const list = await browser.runtime.sendMessage('${TREE}', { type: 'sidebery-tree', windowId }).catch(() => null);
        for (const n of list ?? []) tree[n.id] = n;
    }
    return tabs.map((t) => ({ id: t.id, index: t.index, url: t.url, pin: t.pinned, unloaded: t.discarded, active: t.active,
        par: tree[t.id]?.parentId ?? -1, fold: tree[t.id]?.folded === true, color: tree[t.id]?.color ?? null, title: tree[t.id]?.title ?? null,
        seps: tree[t.id]?.seps ?? [], ends: tree[t.id]?.sepEnds ?? 0 }))`;
// the name of a test page; an "app" page is the same tab whatever address it gave itself
const nameOf = (t) => (t.url.startsWith(base) ? t.url.slice(base.length).replace(/^(app\w*)-\d+$/, '$1') : null);

async function tabs(inst) {
    return (await rig.run(inst, SNAP)).filter(nameOf);
}

async function view(inst) {
    const all = await tabs(inst);
    const byId = new Map(all.map((t) => [t.id, t]));
    const looks = (t) =>
        `${t.fold ? ' [folded]' : ''}${t.color ? ` #${t.color}` : ''}${t.title ? ` "${t.title}"` : ''}` +
        t.seps.map((h) => ` ={${h.name}${h.folded ? '+' : ''}${h.color ? `:${h.color}` : ''}}`).join('') +
        ' =}'.repeat(t.ends);
    return all.map(
        (t) => `${t.pin ? 'P ' : ''}${nameOf(t)}${byId.has(t.par) ? ` < ${nameOf(byId.get(t.par))}` : ''}${looks(t)}`
    );
}

async function until(what, check, ms = 45000, every = 500) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
        try {
            last = await check();
            if (last === true) {
                return;
            }
        } catch (e) {
            last = String(e);
        }
        await sleep(every);
    }
    throw new Error(`timed out: ${what}${typeof last === 'string' ? `\n${last}` : ''}`);
}

// How long a change made on A takes to show on B.
async function delay(what, change, check) {
    const t0 = Date.now();
    await change();
    await until(what, async () => check(await view('B')) || JSON.stringify(await view('B')), 20000, 100);
    const ms = Date.now() - t0;
    console.log(`      ${what}: ${ms} ms`);
    return ms;
}

// Lay out a window through the door as Sidebery's own moves would: `edit` gets the window's tabs
// in order as { id, parentId, name } and returns the list wanted.
const relayout = (inst, edit) =>
    rig.run(
        inst,
        `const [win] = await browser.windows.getAll({ windowTypes: ['normal'] });
        const tabs = await browser.tabs.query({ windowId: win.id });
        const tree = await browser.runtime.sendMessage('${TREE}', { type: 'sidebery-tree', windowId: win.id });
        const name = (id) => tabs.find((t) => t.id === id)?.url.split('/').pop();
        const list = tree.map((n) => ({ id: n.id, parentId: n.parentId, name: name(n.id) }));
        const byName = (n) => list.find((t) => t.name === n);
        return browser.runtime.sendMessage('${TREE}', { type: 'sidebery-arrange', windowId: win.id, tabs: (${edit})(list, byName) })`
    );
const door = (inst, msg) =>
    rig.run(
        inst,
        `return browser.runtime.sendMessage('${TREE}', { ...${JSON.stringify(msg)}, tabId: ${tab(msg.name)}.id })`
    );

// A tab just pinned is the last pinned tab on both, and stays there.
const pinnedLast = (name) => async () => {
    await mirrored(`${name} pinned last on both`, (v) =>
        v
            .filter((t) => t.startsWith('P '))
            .at(-1)
            ?.startsWith(`P ${name}`)
    );
    await sleep(2000);
    await mirrored(`${name} still pinned last`, (v) =>
        v
            .filter((t) => t.startsWith('P '))
            .at(-1)
            ?.startsWith(`P ${name}`)
    );
};

// Both browsers show the same mirrored tabs, twice in a row, and `check` holds for that view.
async function mirrored(what, check = () => true) {
    let before;
    await until(what, async () => {
        const [a, b] = [await view('A'), await view('B')];
        const now = JSON.stringify(a);
        const ok = now === JSON.stringify(b) && check(a) === true && now === before;
        before = now;
        return ok || `A: ${JSON.stringify(a)}\nB: ${JSON.stringify(b)}`;
    });
}

// by page name; an "app" page carries a suffix it gave itself
const tab = (name) =>
    `(await browser.tabs.query({})).find((t) => t.url === ${JSON.stringify(base + name)} || t.url.startsWith(${JSON.stringify(`${base}${name}-`)}))`;
// resolves once the page is loaded, as a person would see it before doing the next thing
const open = (inst, name, parent) =>
    rig.run(
        inst,
        `const made = await browser.tabs.create({ url: ${JSON.stringify(base + name)}, active: false${parent ? `, openerTabId: ${tab(parent)}.id` : ''} });
        for (let t = made; t.status !== 'complete' || !t.url.startsWith(${JSON.stringify(base + name)}); t = await browser.tabs.get(made.id)) {
            await new Promise((ok) => setTimeout(ok, 50));
        }
        return made.id`
    );
const close = (inst, name) => rig.run(inst, `await browser.tabs.remove(${tab(name)}.id)`);
const update = (inst, name, props) =>
    rig.run(inst, `await browser.tabs.update(${tab(name)}.id, ${JSON.stringify(props)})`);
const hits = (name) => rig.hits[name] ?? 0;
// go somewhere the way a person does: in the tab in front of the window they are at
async function go(inst, name, to) {
    rig.focus(inst);
    await update(inst, name, { active: true });
    await sleep(500);
    await update(inst, name, { url: base + to });
}
const has = (name) => (v) => v.some((line) => line.replace(/^P /, '').split(' < ')[0] === name);

let steps = 0;
// E2E_ONLY=REGEX runs the two setup steps and the steps whose name matches
async function step(name, fn) {
    if (++steps > 2 && process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) {
        return;
    }
    const t0 = Date.now();
    try {
        await fn();
        console.log(`ok    ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (e) {
        console.log(`FAIL  ${name}\n${e.stack ?? e}`);
        for (const inst of ['A', 'B']) {
            console.log(`${inst}: ${JSON.stringify(await view(inst).catch(String))}`);
            // the browser's order next to Sidebery's: they part when Sidebery misses an event
            console.log(
                `${inst} browser and Sidebery:`,
                JSON.stringify(
                    await rig
                        .run(
                            inst,
                            `const [w] = await browser.windows.getAll({ windowTypes: ['normal'] }); const n = await browser.tabs.query({ windowId: w.id }); const tree = await browser.runtime.sendMessage('${TREE}', { type: 'sidebery-tree', windowId: w.id }); return { n: n.map((t) => [t.id, t.index, t.pinned, t.url.split('/').pop()]), s: tree.map((x) => x.id) }`
                        )
                        .catch(String)
                )
            );
            try {
                rig.shot(inst, path.join(process.env.E2E_OUT ?? rig.work, `fail-${inst}.png`));
            } catch {
                // the browser may be gone
            }
        }
        throw e;
    }
}

async function main() {
    ports.A = await freePort();
    ports.B = await freePort();
    const xpi = (inst, firstRun) =>
        buildXpi(path.join(root, 'extension'), path.join(rig.work, `tab-mirror-${inst}.xpi`), {
            'config.json': JSON.stringify({ relay: `http://127.0.0.1:${ports[inst]}`, token: TOKEN, firstRun })
        });

    await step('two sessions like the real ones: 30 tabs with 24 pinned, 25 with 11 pinned', async () => {
        rig.launch('A');
        rig.launch('B');
        for (const [inst, total, pinned] of [
            ['A', 30, 24],
            ['B', 25, 11]
        ]) {
            const names = Array.from(
                { length: total },
                (_, i) => `${inst.toLowerCase()}${String(i + 1).padStart(2, '0')}`
            );
            for (const name of names) {
                await open(inst, name, name === 'a26' ? 'a25' : null);
                if (names.indexOf(name) < pinned) {
                    await update(inst, name, { pinned: true });
                }
            }
            await until(`${inst} has ${total} tabs`, async () => (await tabs(inst)).length === total);
        }
        assert.ok((await view('A')).includes('a26 < a25'));
        await sleep(3000);
        await rig.quit('A');
        await rig.quit('B');
    });

    await step(
        'first sync: every tab stays, the pinned set of A replaces the one of B, nothing is loaded',
        async () => {
            rig.install('A', ID, xpi('A', null));
            rig.install('B', ID, xpi('B', 'replace-pinned'));
            // an extension copied into a profile is registered at the first start and runs from the second
            for (const inst of ['A', 'B']) {
                rig.launch(inst);
                await until(`${inst} registered the extension`, async () => (await rig.run(inst, 'return 1')) === 1);
                await sleep(3000);
                await rig.quit(inst);
            }
            rig.launch('A');
            rig.launch('B');
            await until('both back', async () => (await tabs('A')).length === 30 && (await tabs('B')).length === 25);
            await sleep(8000);
            assert.equal((await tabs('B')).length, 25, 'nothing may happen before the relay is reachable');
            const loaded = JSON.stringify(rig.hits);
            relayUp('A');
            relayUp('B');
            await mirrored('44 tabs on both', (v) => v.length === 44);
            const v = await view('A');
            assert.deepEqual(
                v.slice(0, 24),
                Array.from({ length: 24 }, (_, i) => `P a${String(i + 1).padStart(2, '0')}`)
            );
            assert.ok(v.includes('a26 < a25') && has('b12')(v) && has('b25')(v) && !has('b01')(v) && !has('b11')(v));
            assert.equal(JSON.stringify(rig.hits), loaded, 'a page was fetched during the first sync');
            assert.equal(relayItems('A').filter((it) => !it.del && it.u.startsWith('http')).length, 44);
        }
    );

    await step('open, nest, navigate: the other side follows without fetching anything', async () => {
        await open('A', 'n1');
        await mirrored('n1 on both', has('n1'));
        await open('A', 'n2', 'n1');
        await open('B', 'm1');
        await mirrored('n2 under n1, m1 on both', (v) => v.includes('n2 < n1') && has('m1')(v));
        await go('A', 'n1', 'n1b');
        await mirrored('n1 became n1b and kept its child', (v) => v.includes('n2 < n1b') && !has('n1')(v));
        assert.deepEqual([hits('n1'), hits('n2'), hits('m1'), hits('n1b')], [1, 1, 1, 1]);
        assert.ok((await tabs('B')).find((t) => nameOf(t) === 'n1b').unloaded);
        // B forgets the closed copy a moment after closing it, and the views can agree before that
        await until(
            'no swapped tab left in the list of closed tabs',
            async () => {
                const closed = await rig.run(
                    'B',
                    `return (await browser.sessions.getRecentlyClosed()).map((c) => c.tab?.url ?? '')`
                );
                return !closed.some((url) => /\/p\/n[12]$/.test(url)) || `closed tabs: ${closed}`;
            },
            5000
        );
    });

    await step('pin, unpin, reorder, close', async () => {
        await update('A', 'm1', { pinned: true });
        await pinnedLast('m1')();
        await update('B', 'm1', { pinned: false });
        await mirrored('m1 unpinned', (v) => v.includes('m1'));
        const first = (await rig.run('A', SNAP)).filter((t) => t.pin).length;
        await rig.run('A', `await browser.tabs.move(${tab('m1')}.id, { index: ${first} })`);
        await mirrored('m1 first after the pinned tabs', (v) => v[24] === 'm1');
        await close('A', 'n2');
        await mirrored('n2 closed', (v) => !has('n2')(v));
    });

    await step(
        'an empty tab opens and closes on both, turns into the page typed into it, and the tab in front closes too',
        async () => {
            const empty = async (inst) =>
                (await rig.run(inst, SNAP)).filter((t) =>
                    /^(about:(blank|newtab|home)|chrome:.*blanktab\.html)$/.test(t.url)
                ).length;
            const before = await empty('B');
            assert.equal(await empty('A'), before);
            rig.focus('A');
            const id = await rig.run('A', 'return (await browser.tabs.create({})).id');
            await until('an empty tab appeared on B', async () => (await empty('B')) === before + 1);
            await sleep(1500);
            await rig.run('A', `await browser.tabs.update(${id}, { url: ${JSON.stringify(`${base}typed`)} })`);
            await mirrored('the empty tab became the page', has('typed'));
            assert.deepEqual([await empty('A'), await empty('B'), hits('typed')], [before, before, 1]);
            await rig.run('A', `await browser.tabs.remove(${id})`);
            await mirrored('the tab in front was closed on both', (v) => !has('typed')(v));
            const spare = await rig.run('A', 'return (await browser.tabs.create({ active: false })).id');
            await until('a second empty tab appeared on B', async () => (await empty('B')) === before + 1);
            await rig.run('A', `await browser.tabs.remove(${spare})`);
            await until('and went away again', async () => (await empty('B')) === before);
        }
    );

    await step('un-nest, and closing a parent whose children stay', async () => {
        await open('A', 'c1', 'n1b');
        await open('A', 'c2', 'n1b');
        await mirrored('two children', (v) => v.includes('c1 < n1b') && v.includes('c2 < n1b'));
        const parent = (await rig.run('A', SNAP)).find((t) => nameOf(t) === 'n1b');
        await rig.run('A', `await browser.tabs.move(${tab('c1')}.id, { index: ${parent.index} })`);
        await mirrored('c1 is a root again', (v) => v.includes('c1') && v.includes('c2 < n1b'));
        await close('A', 'n1b');
        await mirrored('parent closed, child kept in its place', (v) => v.at(-1) === 'c2' && !has('n1b')(v));
    });

    await step('a branch folded or expanded on one side is on the other, at once', async () => {
        await open('A', 'f1');
        await open('A', 'f2', 'f1');
        await mirrored('f2 under f1', (v) => v.includes('f2 < f1'));
        const fold = (inst, on) => door(inst, { type: 'sidebery-fold', name: 'f1', folded: on });
        await delay(
            'fold',
            () => fold('A', true),
            (v) => v.includes('f1 [folded]')
        );
        rig.focus('B');
        assert.equal(await fold('B', false), true);
        await until('expanded on A', async () => (await view('A')).includes('f1'));
        await sleep(6000);
        assert.ok(
            [...(await view('A')), ...(await view('B'))].every((l) => !l.includes('[folded]')),
            'the fold came back'
        );
    });

    await step('a loaded tab is nested and taken out of its branch in place, at once', async () => {
        await open('A', 'l1');
        await open('A', 'l2');
        await mirrored('l1 and l2 on both', (v) => has('l2')(v));
        rig.focus('B');
        await update('B', 'l2', { active: true });
        let copy;
        await until('B loaded l2', async () => {
            copy = (await tabs('B')).find((t) => nameOf(t) === 'l2');
            return (copy && !copy.unloaded && hits('l2') === 2) || JSON.stringify([copy ?? null, hits('l2')]);
        });
        const nest = (list, byName) => list.map((t) => (t.name === 'l2' ? { ...t, parentId: byName('l1').id } : t));
        await delay(
            'nest',
            () => relayout('A', nest),
            (v) => v.includes('l2 < l1')
        );
        const out = (list) => [
            ...list.filter((t) => t.name !== 'l2'),
            { ...list.find((t) => t.name === 'l2'), parentId: -1 }
        ];
        await delay(
            'un-nest',
            () => relayout('A', out),
            (v) => v.at(-1) === 'l2'
        );
        const now = (await tabs('B')).find((t) => nameOf(t) === 'l2');
        assert.ok(now.id === copy.id && !now.unloaded && hits('l2') === 2, 'the loaded copy was closed or reloaded');
    });

    await step('sections: a pinned tab heads a branch that folds, and a tab dragged out of it', async () => {
        for (const name of ['s1', 's2', 's3']) {
            await open('A', name);
        }
        await mirrored('s1 to s3 on both', has('s3'));
        await update('A', 's1', { pinned: true });
        await pinnedLast('s1')();
        const section = (list, byName) =>
            list.map((t) => (t.name === 's2' || t.name === 's3' ? { ...t, parentId: byName('s1').id } : t));
        await delay(
            'section',
            () => relayout('A', section),
            (v) => v.includes('s2 < s1') && v.includes('s3 < s1')
        );
        await mirrored('the section on both', (v) => v.includes('P s1') && v.includes('s3 < s1'));
        await delay(
            'fold the section',
            () => door('A', { type: 'sidebery-fold', name: 's1', folded: true }),
            (v) => v.includes('P s1 [folded]')
        );
        const out = (list) => [
            ...list.filter((t) => t.name !== 's2'),
            { ...list.find((t) => t.name === 's2'), parentId: -1 }
        ];
        await delay(
            'drag out of the folded section',
            () => relayout('A', out),
            (v) => v.at(-1) === 's2'
        );
        await mirrored('s3 still in the folded section', (v) => v.includes('s3 < s1') && v.includes('P s1 [folded]'));
    });

    await step('colors and titles go both ways, at once', async () => {
        await delay(
            'color and title',
            () => door('A', { type: 'sidebery-set', name: 's3', color: 'red', title: 'Mine' }),
            (v) => v.includes('s3 < s1 #red "Mine"')
        );
        rig.focus('B');
        assert.equal(await door('B', { type: 'sidebery-set', name: 's3', color: null, title: null }), true);
        await until('cleared on A', async () => (await view('A')).includes('s3 < s1'));
    });

    await step('separators go both ways, folded or not', async () => {
        await delay(
            'a folded separator',
            () => door('A', { type: 'sidebery-set', name: 's1', sep: 'Dev', sepFolded: true }),
            (v) => v.some((t) => t.startsWith('P s1') && t.includes('={Dev+}'))
        );
        rig.focus('B');
        assert.equal(await door('B', { type: 'sidebery-set', name: 's1', sep: null }), true);
        await until('removed on A', async () => !(await view('A')).some((t) => t.includes('={')));
    });

    await step('a container end goes both ways', async () => {
        const ends = (v) => v.filter((t) => t.endsWith(' =}')).map((t) => t.split(' ')[0]);
        for (const name of ['h1', 'h2', 'h3']) await open('A', name);
        await mirrored('h1 to h3 opened', has('h3'));
        await door('A', { type: 'sidebery-set', name: 'h1', sep: 'Box' });
        await door('A', { type: 'sidebery-set', name: 'h2', sepEnd: true });
        await mirrored('Box from h1 to h2', (v) => v.includes('h1 ={Box}') && ends(v).join() === 'h2');
        rig.focus('B');
        assert.equal(await door('B', { type: 'sidebery-set', name: 'h2', sepEnd: false }), true);
        assert.equal(await door('B', { type: 'sidebery-set', name: 'h3', sepEnd: true }), true);
        await mirrored('the end on h3 on both', (v) => v.includes('h1 ={Box}') && ends(v).join() === 'h3');
        // B's unloaded copy of the last tab is swapped for one at the new address: one end, there
        rig.focus('A');
        await go('A', 'h3', 'h3b');
        await mirrored('the end on h3b only', (v) => ends(v).join() === 'h3b' && !has('h3')(v));
        await sleep(3000);
        await mirrored('still only on h3b', (v) => v.includes('h1 ={Box}') && ends(v).join() === 'h3b');
        // closed, it hands the end to the tab before it, once on both
        await close('A', 'h3b');
        await mirrored('the end handed to h2 on both', (v) => ends(v).join() === 'h2' && !has('h3b')(v));
        for (const name of ['h1', 'h2']) await close('A', name);
        await mirrored('h1, h2 closed', (v) => !has('h1')(v) && !has('h2')(v));
    });

    await step('containers in containers go both ways', async () => {
        const marks = (v) => v.filter((t) => /^n\d/.test(t)).join(' | ');
        for (const name of ['n1', 'n2', 'n3']) await open('A', name);
        await mirrored('n1 to n3 opened', has('n3'));
        // Out holds n1 to n3, In holds n1 and n2 and is folded
        const heads = [
            { name: 'Out', box: true },
            { name: 'In', box: true, folded: true }
        ];
        assert.equal(await door('A', { type: 'sidebery-set', name: 'n1', seps: heads }), true);
        assert.equal(await door('A', { type: 'sidebery-set', name: 'n2', sepEnds: 1 }), true);
        assert.equal(await door('A', { type: 'sidebery-set', name: 'n3', sepEnds: 1 }), true);
        await mirrored('Out and In on both', (v) => marks(v) === 'n1 ={Out} ={In+} | n2 =} | n3 =}');
        // from the other side: In now ends with Out on n3, and a separator stands above n2
        rig.focus('B');
        assert.equal(await door('B', { type: 'sidebery-set', name: 'n2', sepEnds: 0 }), true);
        assert.equal(await door('B', { type: 'sidebery-set', name: 'n3', sepEnds: 2 }), true);
        const sep = [{ name: 'Mid', box: false }];
        assert.equal(await door('B', { type: 'sidebery-set', name: 'n2', seps: sep }), true);
        await mirrored('both ends on n3, Mid above n2', (v) => marks(v) === 'n1 ={Out} ={In+} | n2 ={Mid} | n3 =} =}');
        // closed on A, the tab that ends both hands both ends on, once on each side
        rig.focus('A');
        await close('A', 'n3');
        await mirrored('both ends handed to n2', (v) => marks(v) === 'n1 ={Out} ={In+} | n2 ={Mid} =} =}');
        await sleep(3000);
        await mirrored('still so', (v) => marks(v) === 'n1 ={Out} ={In+} | n2 ={Mid} =} =}');
        for (const name of ['n1', 'n2']) await close('A', name);
        await mirrored('n1, n2 closed', (v) => !has('n1')(v) && !has('n2')(v));
    });

    await step('a container color goes both ways; a head sent without one keeps it', async () => {
        const marks = (v) => v.filter((t) => /^k\d/.test(t)).join(' | ');
        for (const name of ['k1', 'k2']) await open('A', name);
        await mirrored('k1, k2 opened', has('k2'));
        const box = (color) => [{ name: 'Box', box: true, ...(color !== undefined && { color }) }];
        assert.equal(await door('A', { type: 'sidebery-set', name: 'k1', seps: box('#2a7fff') }), true);
        assert.equal(await door('A', { type: 'sidebery-set', name: 'k2', sepEnds: 1 }), true);
        // the tabs keep no color: a color set from outside does not go to them
        await mirrored('the blue Box on both', (v) => marks(v) === 'k1 ={Box:#2a7fff} | k2 =}');
        rig.focus('B');
        assert.equal(await door('B', { type: 'sidebery-set', name: 'k1', seps: box('green') }), true);
        await mirrored('the green Box on both', (v) => marks(v) === 'k1 ={Box:green} | k2 =}');
        // as Tab Mirror 1.0 sends heads: with no color key
        assert.equal(await door('B', { type: 'sidebery-set', name: 'k1', seps: box() }), true);
        await sleep(3000);
        await mirrored('still green on both', (v) => marks(v) === 'k1 ={Box:green} | k2 =}');
        assert.equal(await door('B', { type: 'sidebery-set', name: 'k1', seps: box(null) }), true);
        await mirrored('no color on both', (v) => marks(v) === 'k1 ={Box} | k2 =}');
        rig.focus('A');
        for (const name of ['k1', 'k2']) await close('A', name);
        await mirrored('k1, k2 closed', (v) => !has('k1')(v) && !has('k2')(v));
    });

    await step('a separator or container pinned or unpinned whole keeps its line or frame on both', async () => {
        const marks = (v) => v.filter((t) => /^(P )?w\d/.test(t)).join(' | ');
        const lines = (v) => v.filter((t) => t.includes('={Line}')).length;
        const set = async (name, props) =>
            assert.equal(await door('A', { type: 'sidebery-set', name, ...props }), true);
        for (const name of ['w1', 'w2', 'w3']) await open('A', name);
        await mirrored('w1 to w3 opened', has('w3'));
        // a plain separator over w1 and w2, side by side: Stop on w3 ends it
        const line = () => set('w1', { seps: [{ name: 'Line', box: false }] });
        await line();
        await set('w3', { seps: [{ name: 'Stop', box: false }] });
        await mirrored('Line on w1 and w2', (v) => marks(v) === 'w1 ={Line} | w2 | w3 ={Stop}');
        // the fork's own Pin keeps the line; a pin by the browser drops it, so A gets it back here
        await update('A', 'w1', { pinned: true });
        await update('A', 'w2', { pinned: true });
        await line();
        const linePinned = (v) => marks(v) === 'P w1 ={Line} | P w2 | w3 ={Stop}' && lines(v) === 1;
        await mirrored('Line pinned on both', linePinned);
        await sleep(3000);
        await mirrored('still one line on both', linePinned);
        await update('A', 'w2', { pinned: false });
        await update('A', 'w1', { pinned: false });
        await line();
        // back at the top of the panel, the line reaches down to Stop
        const lineUnpinned = (v) => marks(v) === 'w1 ={Line} | w2 | w3 ={Stop}' && lines(v) === 1;
        await mirrored('Line unpinned on both', lineUnpinned);
        await sleep(3000);
        await mirrored('still one line after the unpin', lineUnpinned);
        await set('w1', { sep: null });
        await set('w3', { sep: null });
        await mirrored('lines removed', (v) => !v.some((t) => t.includes('={Line}') || t.includes('={Stop}')));
        // a container over w1 and w2
        const box = async () => {
            await set('w1', { seps: [{ name: 'Box', box: true }] });
            await set('w2', { sepEnds: 1 });
        };
        await box();
        await mirrored('Box on w1 and w2', (v) => marks(v) === 'w1 ={Box} | w2 =} | w3');
        await update('A', 'w1', { pinned: true });
        await update('A', 'w2', { pinned: true });
        await box();
        const pinned = (v) => marks(v) === 'P w1 ={Box} | P w2 =} | w3';
        await mirrored('Box pinned on both', pinned);
        await sleep(3000);
        await mirrored('still framed on both', pinned);
        await update('A', 'w2', { pinned: false });
        await update('A', 'w1', { pinned: false });
        await box();
        const unpinned = (v) => marks(v) === 'w1 ={Box} | w2 =} | w3';
        await mirrored('Box unpinned on both', unpinned);
        await sleep(3000);
        await mirrored('still framed after the unpin', unpinned);
        for (const name of ['w1', 'w2', 'w3']) await close('A', name);
        await mirrored('w1 to w3 closed', (v) => !has('w1')(v) && !has('w3')(v));
    });

    await step('a separator stays single when its tab is swapped or closed', async () => {
        const seps = (v) => v.filter((t) => t.includes('={'));
        const one = (name) => (v) => seps(v).length === 1 && seps(v)[0].startsWith(`P ${name}`);
        await open('A', 'g1');
        await open('A', 'g2');
        await update('A', 'g1', { pinned: true });
        await update('A', 'g2', { pinned: true });
        await mirrored('g1, g2 pinned', (v) => v.some((t) => t.startsWith('P g2')));
        await door('A', { type: 'sidebery-set', name: 'g1', sep: 'G' });
        await mirrored('G on g1', one('g1'));
        // B's unloaded copy of g1 is swapped for one at the new address
        await go('A', 'g1', 'g1b');
        await mirrored('G on g1b only', one('g1b'));
        await sleep(3000);
        await mirrored('still only on g1b', one('g1b'));
        await close('A', 'g1b');
        await mirrored('G handed to g2 on both', (v) => one('g2')(v) && !has('g1b')(v));
        // the browser's own unpin: the separator goes to the next pinned tab, once on both
        await open('A', 'g3');
        await update('A', 'g3', { pinned: true });
        await mirrored('g3 pinned after g2', (v) => v.some((t) => t.startsWith('P g3')));
        await update('A', 'g2', { pinned: false });
        await mirrored('G handed to g3 on both', one('g3'));
        await close('A', 'g2');
        await close('A', 'g3');
        await mirrored('no separator left', (v) => !seps(v).length && !has('g3')(v));
    });

    await step('closing an open section head keeps its branch on both, out of the section', async () => {
        await delay(
            'open the section',
            () => door('A', { type: 'sidebery-fold', name: 's1', folded: false }),
            (v) => v.includes('P s1')
        );
        await close('A', 's1');
        await mirrored('head closed, s3 kept as a root on both', (v) => v.includes('s3') && !has('s1')(v));
    });

    await step('closing a parent never takes its children along on the other machine', async () => {
        await open('A', 'q1');
        await open('A', 'q2', 'q1');
        await mirrored('q2 under q1', (v) => v.includes('q2 < q1'));
        // on B, stand in for Sidebery closing what is still a child of a closed folded parent
        await rig.run(
            'B',
            `const parent = ${tab('q1')}.id, child = ${tab('q2')}.id;
            browser.tabs.onRemoved.addListener(async function gone(id) {
                if (id !== parent) return;
                browser.tabs.onRemoved.removeListener(gone);
                const [win] = await browser.windows.getAll({ windowTypes: ['normal'] });
                const tree = await browser.runtime.sendMessage('${TREE}', { type: 'sidebery-tree', windowId: win.id });
                if (tree.find((n) => n.id === child)?.parentId === parent) browser.tabs.remove(child);
            });`
        );
        await close('A', 'q1');
        await mirrored('q1 closed, q2 on both', (v) => v.includes('q2') && !has('q1')(v));
    });

    await step('changes made on both sides while cut off meet after reconnecting', async () => {
        relays.A.kill();
        await sleep(1000);
        await open('A', 'o1');
        await open('B', 'o2');
        await close('B', 'm1');
        await sleep(4000);
        assert.ok(!has('o2')(await view('A')) && !has('o1')(await view('B')));
        relayUp('A');
        await mirrored('o1 and o2 on both, m1 gone', (v) => has('o1')(v) && has('o2')(v) && !has('m1')(v));
    });

    await step('a second window: its tabs are mirrored, closing the window closes nothing elsewhere', async () => {
        const win = await rig.run(
            'B',
            `return (await browser.windows.create({ url: ${JSON.stringify(`${base}w1`)} })).id`
        );
        await mirrored('w1 on both', has('w1'));
        await rig.run('B', `await browser.windows.remove(${win})`);
        await sleep(6000);
        assert.ok(has('w1')(await view('A')), 'closing a window closed a tab on the other machine');
        await close('A', 'w1');
        await until('w1 gone from A', async () => !has('w1')(await view('A')));
    });

    await step('a tab that is open in front on the other machine waits until someone is there', async () => {
        await open('A', 'x1');
        await mirrored('x1 on both', has('x1'));
        await update('B', 'x1', { active: true });
        await until('B loaded x1', async () => hits('x1') === 2);
        await go('A', 'x1', 'x2');
        await sleep(7000);
        assert.ok(has('x1')(await view('B')) && hits('x2') === 1, 'B followed although nobody was there');
        rig.focus('B');
        await mirrored('x2 on both', (v) => has('x2')(v) && !has('x1')(v));
        const followed = (await tabs('B')).find((t) => nameOf(t) === 'x2');
        assert.ok(
            followed.active && !followed.unloaded && hits('x2') === 2,
            'the tab in front was replaced instead of following'
        );
    });

    await step('a pinned page that changes its own address on loading does not disturb the other machine', async () => {
        const id = await open('A', 'app');
        await update('A', 'app', { pinned: true });
        await pinnedLast('app')();
        const address = (await tabs('A')).find((t) => t.id === id).url;
        const record = () => relayItems('A').find((it) => it.u === address);
        assert.ok(/app-\d+$/.test(address));
        await until('the record holds the address the page gave itself', async () => !!record());
        await rig.quit('B');
        rig.launch('B');
        await until(
            'B loaded its pinned copy',
            async () => hits('app') + Object.keys(rig.hits).filter((n) => /^app-/.test(n)).length >= 2
        );
        rig.focus('B');
        await update('B', 'app', { active: true });
        await sleep(8000);
        const mine = (await tabs('A')).find((t) => t.id === id);
        assert.ok(
            mine && !mine.unloaded && mine.url === address && record(),
            'the other machine swapped or repointed a running tab'
        );
        assert.notEqual((await tabs('B')).find((t) => nameOf(t) === 'app').url, address);
    });

    await step(
        'opening an unloaded copy sends nothing; going somewhere does, and a loaded tab follows when looked at',
        async () => {
            const id = await open('A', 'app2');
            await mirrored('app2 on both', has('app2'));
            const address = (await tabs('A')).find((t) => t.id === id).url;
            rig.focus('B');
            await update('B', 'app2', { active: true });
            await until('B loaded its copy', async () => !(await tabs('B')).find((t) => nameOf(t) === 'app2').unloaded);
            await sleep(7000);
            assert.ok(
                relayItems('A').some((it) => it.u === address),
                'a page finding its feet was taken for the user going somewhere'
            );
            await go('B', 'app2', 'there');
            await until('the record points to the new page', async () =>
                relayItems('A').some((it) => it.u === `${base}there`)
            );
            await sleep(3000);
            const mine = (await tabs('A')).find((t) => t.id === id);
            assert.ok(
                mine && !mine.unloaded && mine.url === address,
                'a loaded tab was swapped or sent somewhere with nobody looking'
            );
            rig.focus('A');
            await rig.run('A', `await browser.tabs.update(${id}, { active: true })`);
            await mirrored('A followed when looked at', has('there'));
            assert.equal((await tabs('A')).find((t) => nameOf(t) === 'there').id, id);
        }
    );

    for (const [inst, other, how] of [
        ['B', 'A', 'menu'],
        ['A', 'B', 'SIGTERM'],
        ['B', 'A', 'SIGKILL']
    ]) {
        await step(`${inst} quits (${how}): ${other} keeps every tab, and ${inst} comes back the same`, async () => {
            const before = await view(other);
            await rig.quit(inst, how);
            await sleep(6000);
            assert.deepEqual(await view(other), before);
            rig.launch(inst);
            await mirrored(`${inst} back`, (v) => JSON.stringify(v) === JSON.stringify(before));
            assert.equal(new Set(before).size, before.length, 'duplicate tabs');
            if (inst === 'A') {
                // a sidebar that just started knows no one to tell of a change until Tab Mirror asks for the tree
                const fold = (on) => door('A', { type: 'sidebery-fold', name: 'f1', folded: on });
                await delay(
                    'fold right after a restart',
                    () => fold(true),
                    (v) => v.includes('f1 [folded]')
                );
                await fold(false);
                await mirrored('expanded again', (v) => v.includes('f1'));
            }
        });
    }

    await step('at rest nothing is exchanged and nothing is fetched', async () => {
        await sleep(8000);
        const top = () => Math.max(...relayItems('A').map((it) => it.v[0]));
        const [v0, h0] = [top(), JSON.stringify(rig.hits)];
        await sleep(15000);
        assert.equal(top(), v0, 'records kept changing');
        assert.equal(JSON.stringify(rig.hits), h0);
    });
}

let failed = false;
try {
    await main();
} catch {
    failed = true;
}
for (const proc of Object.values(relays)) {
    proc.kill();
}
if (process.env.E2E_OUT) {
    for (const name of fs.readdirSync(rig.work).filter((n) => /\.log$|^relay-/.test(n))) {
        fs.cpSync(path.join(rig.work, name), path.join(process.env.E2E_OUT, name), { recursive: true });
    }
}
await rig.stop();
process.exit(failed ? 1 : 0);
