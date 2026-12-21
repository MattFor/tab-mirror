import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const relayPy = path.join(path.dirname(fileURLToPath(import.meta.url)), '../relay/relay.py');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-relay-'));
const procs = [];
after(() => {
    procs.forEach((p) => p.kill());
    fs.rmSync(work, { recursive: true, force: true });
});

const freePort = () =>
    new Promise((ok) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => ok(port));
        });
    });

async function relay(name, port, peer = null) {
    const dir = path.join(work, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'relay.json'), JSON.stringify({ token: 'secret', port, tailnet: false, peer }));
    const env = { ...process.env, TAB_MIRROR_CONFIG: path.join(dir, 'relay.json'), XDG_STATE_HOME: dir };
    const proc = spawn('python3', [relayPy], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    procs.push(proc);
    // a warning about the state file can come before the port opens
    await new Promise((ok) => proc.stdout.on('data', (d) => String(d).includes('listening on') && ok()));
    return proc;
}

test('a relay with an unreadable state file starts and keeps the file', async () => {
    const port = await freePort();
    const state = path.join(work, 'broken', 'tab-mirror');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'state.json'), '[{"sid": "a"');
    await relay('broken', port);
    assert.equal((await push(port, [{ sid: 'n1', v: [1, 'x'], u: 'https://example.com/' }])).status, 200);
    assert.ok(fs.existsSync(path.join(state, 'state.bad')));
});

const push = (port, items, token = 'secret') =>
    fetch(`http://127.0.0.1:${port}/${token}/push`, {
        method: 'POST',
        body: JSON.stringify({ client: 'test', items })
    });

// The events a new subscriber gets within `ms`.
async function listen(port, ms) {
    const ctl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/secret/events?client=reader`, { signal: ctl.signal });
    const events = [];
    setTimeout(() => ctl.abort(), ms);
    let text = '';
    try {
        for await (const chunk of res.body) {
            text += Buffer.from(chunk).toString();
        }
    } catch {
        // aborted
    }
    for (const block of text.split('\n\n').filter(Boolean)) {
        const [, name, data] = block.match(/^event: (\w+)\ndata: (.*)$/s);
        events.push([name, JSON.parse(data)]);
    }
    return events;
}

const item = (sid, counter, extra = {}) => ({
    sid,
    u: `https://example.org/${sid}`,
    t: sid,
    pin: false,
    par: null,
    pos: 1,
    v: [counter, 'c'],
    ...extra
});

test('a relay keeps the newest record, refuses a wrong token and drops bad records', async () => {
    const port = await freePort();
    await relay('solo', port);
    assert.equal((await push(port, [item('a', 1)], 'wrong')).status, 403);
    const empty = item('e', 1, { u: 'about:newtab' });
    const res = await push(port, [
        item('a', 2),
        item('a', 1),
        empty,
        item('b', 1, { u: 'file:///etc/passwd' }),
        { sid: 'c' }
    ]);
    assert.deepEqual(await res.json(), { accepted: 2 });
    const [[name, state]] = await listen(port, 300);
    assert.equal(name, 'state');
    assert.deepEqual(state.map((it) => [it.sid, it.v[0]]).sort(), [
        ['a', 2],
        ['e', 1]
    ]);
});

test('two relays exchange what each has, in both directions, and what arrives later', async () => {
    const [pa, pb] = [await freePort(), await freePort()];
    await relay('first', pa);
    await push(pa, [item('from-first', 1)]);
    await relay('second', pb, `http://127.0.0.1:${pa}`);
    await push(pb, [item('from-second', 1)]);
    const heard = listen(pa, 1500);
    await new Promise((ok) => setTimeout(ok, 500));
    await push(pb, [item('later', 5), { sid: 'from-first', del: true, d: 1, v: [9, 'c'] }]);
    const sids = (events) =>
        events.flatMap(([, items]) =>
            Array.isArray(items) ? items.map((it) => `${it.sid}${it.del ? ' closed' : ''}`) : []
        );
    assert.deepEqual(sids(await heard).sort(), ['from-first', 'from-first closed', 'from-second', 'later']);
    assert.deepEqual(sids(await listen(pb, 300)).sort(), ['from-first closed', 'from-second', 'later']);
});

test('state survives a restart', async () => {
    const port = await freePort();
    const proc = await relay('kept', port);
    await push(port, [item('kept', 3)]);
    await new Promise((ok) => setTimeout(ok, 1500));
    proc.kill();
    await new Promise((ok) => proc.once('exit', ok));
    await relay('kept', port);
    const [[, state]] = await listen(port, 300);
    assert.deepEqual(
        state.map((it) => it.sid),
        ['kept']
    );
});
