// Test only: runs code sent by the e2e rig, so a test can act through browser.tabs like a user would.
const base = `http://127.0.0.1:${CONFIG.port}`;

async function loop() {
    for (;;) {
        try {
            const res = await fetch(`${base}/next?inst=${CONFIG.inst}`);
            if (res.status !== 200) {
                continue;
            }
            const { id, code } = await res.json();
            let out;
            try {
                out = { id, ok: true, value: await new Function(`return (async () => { ${code} })()`)() };
            } catch (e) {
                out = { id, ok: false, error: String(e) };
            }
            await fetch(`${base}/result`, { method: 'POST', body: JSON.stringify(out) });
        } catch {
            await new Promise((r) => setTimeout(r, 500));
        }
    }
}

loop();
