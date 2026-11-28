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

function relayItems(name) {
    const file = path.join(rig.work, `relay-${name}`, 'tab-mirror/state.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

const SNAP = `return (await browser.tabs.query({})).sort((a, b) => a.windowId - b.windowId || a.index - b.index)
    .map((t) => ({ id: t.id, index: t.index, url: t.url, pin: t.pinned, unloaded: t.discarded, active: t.active, op: t.openerTabId ?? null }))`;
// the name of a test page; an "app" page is the same tab whatever address it gave itself
const nameOf = (t) => (t.url.startsWith(base) ? t.url.slice(base.length).replace(/^(app\w*)-\d+$/, '$1') : null);

async function tabs(inst) {
    return (await rig.run(inst, SNAP)).filter(nameOf);
}

async function view(inst) {
    const all = await tabs(inst);
    const byId = new Map(all.map((t) => [t.id, t]));
    // Sidebery marks a root by pointing its opener at itself
    return all.map(
        (t) =>
            `${t.pin ? 'P ' : ''}${nameOf(t)}${byId.has(t.op) && t.op !== t.id ? ` < ${nameOf(byId.get(t.op))}` : ''}`
    );
}

async function until(what, check, ms = 45000) {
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
        await sleep(500);
    }
    throw new Error(`timed out: ${what}${typeof last === 'string' ? `\n${last}` : ''}`);
}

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

async function step(name, fn) {
    const t0 = Date.now();
    try {
        await fn();
        console.log(`ok    ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (e) {
        console.log(`FAIL  ${name}\n${e.stack ?? e}`);
        for (const inst of ['A', 'B']) {
            console.log(`${inst}: ${JSON.stringify(await view(inst).catch(String))}`);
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
        const closed = await rig.run(
            'B',
            `return (await browser.sessions.getRecentlyClosed()).map((c) => c.tab?.url ?? '')`
        );
        assert.ok(!closed.some((url) => /\/p\/n[12]$/.test(url)), 'a rebuilt tab was left in the list of closed tabs');
    });

    await step('pin, unpin, reorder, close', async () => {
        await update('A', 'm1', { pinned: true });
        await mirrored('m1 pinned', (v) => v.includes('P m1'));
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

    await step(
        'a branch folded or expanded on one side is on the other (Sidebery fork with the fold door)',
        async () => {
            const tree = '{3c078156-979c-498b-8990-85f7987dd929}';
            // names of the tabs that head a folded branch, or null when this Sidebery cannot be asked
            const folded = (inst) =>
                rig.run(
                    inst,
                    `const [win] = await browser.windows.getAll({ windowTypes: ['normal'] });
                const ids = await browser.runtime.sendMessage('${tree}', { type: 'sidebery-folds', windowId: win.id }).catch(() => null);
                const tabs = await browser.tabs.query({});
                return Array.isArray(ids) ? ids.map((id) => tabs.find((t) => t.id === id).url.split('/').pop()).sort() : null`
                );
            const fold = (inst, name, on) =>
                rig.run(
                    inst,
                    `return browser.runtime.sendMessage('${tree}', { type: 'sidebery-fold', tabId: ${tab(name)}.id, folded: ${on} })`
                );
            if ((await folded('A')) === null) {
                console.log('      skipped: this Sidebery has no fold door (set SIDEBERY_XPI to the fork)');
                return;
            }
            await open('A', 'f1');
            await open('A', 'f2', 'f1');
            await mirrored('f2 under f1', (v) => v.includes('f2 < f1'));
            assert.equal(await fold('A', 'f1', true), true);
            await until('folded on B', async () => (await folded('B')).includes('f1'));
            assert.equal(await fold('B', 'f1', false), true);
            await until('expanded on A', async () => !(await folded('A')).includes('f1'));
            await sleep(6000);
            assert.deepEqual([await folded('A'), await folded('B')], [[], []], 'the fold came back');
        }
    );

    await step('tabs the tree extension closes as a side effect come back instead of spreading', async () => {
        await open('A', 'q1');
        await open('A', 'q2', 'q1');
        await mirrored('q2 under q1', (v) => v.includes('q2 < q1'));
        // on B, stand in for Sidebery closing the children of a folded parent
        await rig.run(
            'B',
            `const parent = ${tab('q1')}.id, child = ${tab('q2')}.id;
            browser.tabs.onRemoved.addListener(function gone(id) {
                if (id === parent) { browser.tabs.onRemoved.removeListener(gone); browser.tabs.remove(child); }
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
        await mirrored('app pinned on both', (v) => v.includes('P app'));
        const address = (await tabs('A')).find((t) => t.id === id).url;
        const record = () => relayItems('A').find((it) => it.u === address);
        assert.ok(/app-\d+$/.test(address) && record());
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
