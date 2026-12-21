// Test rig: private X display, throwaway Waterfox profiles with real Sidebery, and a command channel
// to the driver extension in each one. `node test/rig.js spike A B` keeps instances up for manual pokes.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.dirname(here);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIDEBERY_ID = '{3c078156-979c-498b-8990-85f7987dd929}';
const PREFS = {
    'extensions.autoDisableScopes': 0,
    'extensions.enabledScopes': 15,
    'extensions.update.enabled': false,
    'app.update.auto': false,
    'app.update.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.page': 3,
    'browser.startup.homepage': 'about:blank',
    'browser.newtabpage.enabled': false,
    'browser.warnOnQuit': false,
    'browser.warnOnQuitShortcut': false,
    'browser.tabs.warnOnClose': false,
    'browser.sessionstore.max_resumed_crashes': -1,
    'browser.aboutwelcome.enabled': false,
    'startup.homepage_welcome_url': '',
    'startup.homepage_welcome_url.additional': '',
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionPolicyBypassNotification': true,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
    // the real profiles run with this off: a tab opened from a link is made last, then moved
    'browser.tabs.insertRelatedAfterCurrent': false,
    // the real profiles run with this on; it is why the extension only talks to loopback
    'dom.security.https_only_mode': true,
    // on in the real profiles too: a web page asks before it opens a WebSocket to this machine
    'network.lna.websocket.enabled': true,
    'devtools.console.stdout.content': true,
    'devtools.console.stdout.chrome': true
};

function sideberyXpi() {
    if (process.env.SIDEBERY_XPI) {
        return process.env.SIDEBERY_XPI;
    }
    const base = path.join(os.homedir(), '.waterfox');
    for (const profile of fs.readdirSync(base)) {
        const file = path.join(base, profile, 'extensions', `${SIDEBERY_ID}.xpi`);
        if (fs.existsSync(file)) {
            return file;
        }
    }
    throw new Error('Sidebery xpi not found: set SIDEBERY_XPI');
}

export function buildXpi(srcDir, outFile, extra = {}) {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-xpi-'));
    fs.cpSync(srcDir, stage, { recursive: true });
    for (const [name, text] of Object.entries(extra)) {
        fs.writeFileSync(path.join(stage, name), text);
    }
    fs.rmSync(outFile, { force: true });
    execFileSync('zip', ['-qr', outFile, '.'], { cwd: stage });
    fs.rmSync(stage, { recursive: true });
    return outFile;
}

export async function startRig() {
    const queues = {};
    const waiters = {};
    const pending = {};
    const hits = {};
    const procs = {};
    let seq = 0;

    const body = (req) =>
        new Promise((ok) => {
            let text = '';
            req.on('data', (c) => (text += c));
            req.on('end', () => ok(text));
        });

    function run(inst, code, timeout = 30000) {
        const id = ++seq;
        const cmd = { id, code };
        const done = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${inst}: no answer to: ${code.slice(0, 80)}`)), timeout);
            pending[id] = (out) => {
                clearTimeout(timer);
                out.ok ? resolve(out.value) : reject(new Error(`${inst}: ${out.error}`));
            };
        });
        if (waiters[inst]) {
            waiters[inst](cmd);
            delete waiters[inst];
        } else {
            (queues[inst] ??= []).push(cmd);
        }
        return done;
    }

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const inst = url.searchParams.get('inst');
        const json = (value, status = 200) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(value));
        };
        if (url.pathname === '/next') {
            const cmd = queues[inst]?.shift();
            if (cmd) {
                return json(cmd);
            }
            const timer = setTimeout(() => {
                delete waiters[inst];
                res.writeHead(204).end();
            }, 20000);
            const waiter = (c) => {
                clearTimeout(timer);
                json(c);
            };
            waiters[inst] = waiter;
            // a browser that quit must not swallow the next command
            res.on('close', () => {
                if (waiters[inst] === waiter) {
                    clearTimeout(timer);
                    delete waiters[inst];
                }
            });
        } else if (url.pathname === '/result') {
            const out = JSON.parse(await body(req));
            pending[out.id]?.(out);
            delete pending[out.id];
            res.writeHead(204).end();
        } else if (url.pathname === '/run') {
            try {
                json({ ok: true, value: await run(inst, await body(req)) });
            } catch (e) {
                json({ ok: false, error: String(e) });
            }
        } else if (url.pathname === '/hits') {
            json(hits);
        } else if (url.pathname.startsWith('/p/')) {
            const name = decodeURIComponent(url.pathname.slice(3));
            hits[name] = (hits[name] ?? 0) + 1;
            res.writeHead(200, { 'content-type': 'text/html' });
            // an "app" page gives itself a new address on every load, as web apps and logins do
            const wander = name.startsWith('app')
                ? `<script>history.replaceState(null, '', location.pathname.replace(/(-\\d+)?$/, '-' + Date.now()))</script>`
                : '';
            res.end(`<!doctype html><title>${name}</title><p>${name}</p>${wander}`);
        } else {
            res.writeHead(404).end();
        }
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const port = server.address().port;

    const env = { ...process.env };
    for (const m of execFileSync('xlab', ['up', '1400x900'])
        .toString()
        .matchAll(/export (\w+)=(\S+)/g)) {
        env[m[1]] = m[2];
    }

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rig-'));
    const driver = (inst) =>
        buildXpi(path.join(here, 'driver'), path.join(work, `driver-${inst}.xpi`), {
            'config.js': `const CONFIG = ${JSON.stringify({ inst, port })};\n`
        });

    // xpis: { id: file } installed besides Sidebery and the driver; the profile survives a relaunch.
    function launch(inst, xpis = {}) {
        const dir = path.join(work, `profile-${inst}`);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(path.join(dir, 'extensions'), { recursive: true });
            const lines = Object.entries(PREFS).map(
                ([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`
            );
            fs.writeFileSync(path.join(dir, 'user.js'), lines.join('\n') + '\n');
            const all = { [SIDEBERY_ID]: sideberyXpi(), 'driver@tab-mirror.test': driver(inst), ...xpis };
            for (const [id, file] of Object.entries(all)) {
                fs.copyFileSync(file, path.join(dir, 'extensions', `${id}.xpi`));
            }
        }
        const log = fs.openSync(path.join(work, `${inst}.log`), 'a');
        // its own window class, so the rig can tell the instances apart
        const args = ['--no-remote', '--class', `tm-${inst}`, '--profile', dir];
        procs[inst] = spawn('waterfox', args, { env, stdio: ['ignore', log, log] });
        return dir;
    }

    const win = (inst) =>
        execFileSync('xlab', ['-d', env.DISPLAY, 'win', `tm-${inst}`, '--class'])
            .toString()
            .split(' ')[0];

    // Make `inst` the window someone is at.
    function focus(inst) {
        execFileSync('xlab', ['-d', env.DISPLAY, 'input', '-w', win(inst), 'focus', 'key', 'shift']);
    }

    // Add an extension to a profile that is not running; it loads at the next launch.
    function install(inst, id, file) {
        fs.copyFileSync(file, path.join(work, `profile-${inst}`, 'extensions', `${id}.xpi`));
    }

    // how: 'menu' quits like the user does (Ctrl+Q), otherwise a signal name
    async function quit(inst, how = 'menu') {
        const proc = procs[inst];
        if (!proc || proc.exitCode !== null) {
            return;
        }
        const gone = new Promise((ok) => proc.once('exit', ok));
        if (how === 'menu') {
            execFileSync('xlab', ['-d', env.DISPLAY, 'input', '-w', win(inst), 'focus', 'key', 'ctrl+q']);
        } else {
            proc.kill(how);
        }
        if ((await Promise.race([gone, sleep(30000)])) === undefined && proc.exitCode === null) {
            throw new Error(`${inst} did not quit (${how})`);
        }
    }

    function shot(inst, file) {
        execFileSync('xlab', ['-d', env.DISPLAY, 'shot', '-w', win(inst), file]);
    }

    async function stop() {
        await Promise.all(Object.keys(procs).map((inst) => quit(inst, 'SIGKILL')));
        server.close();
        execFileSync('xlab', ['down', env.DISPLAY]);
        fs.rmSync(work, { recursive: true, force: true });
    }

    const page = (name) => `http://127.0.0.1:${port}/p/${name}`;
    return { port, hits, env, work, run, launch, install, quit, focus, shot, stop, page };
}

if (process.argv[2] === 'spike') {
    const rig = await startRig();
    for (const inst of process.argv.slice(3)) {
        rig.launch(inst);
    }
    console.log(JSON.stringify({ port: rig.port, display: rig.env.DISPLAY, work: rig.work }));
    process.on('SIGTERM', async () => {
        await rig.stop();
        process.exit(0);
    });
}
