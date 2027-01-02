/**
 * tests/e2e/workers-after-server-drop.mjs — a worker count chosen while the app's server is out
 * of reach fails, and once the server is back the workers start again, with no reload.
 *
 * The fault: the server the page came from goes away for a moment (`python3 server.py` stopped
 * and started again, Wi-Fi or a VPN dropping on the deployed site). The page keeps running, but
 * new workers cannot load their script while it is gone.
 *
 *   1. sample session, workers ready, "Detect current frame" works
 *   2. server stopped, Detect = 2: the new workers cannot load
 *   3. server back, Detect = 3: 3 detection workers ready, "Detect current frame" works
 *   4. server stopped, Detect = 1: fails; server back, "Detect current frame" with no other
 *      change starts the 1 worker again and detects, and the top bar no longer says "failed"
 *   5. server stopped, Calib = 1: fails; server back, Calib = 2: 2 calibration workers that
 *      answer a request (`ping`, as the calibration stages' requests do)
 *   6. server stopped, Calib = 1: fails; server back, a calibration request with no other
 *      change starts the 1 worker again, and the top bar no longer says "failed"
 *
 * Starts its own `python3 server.py` on a free port (it has to stop and restart it).
 * Run from the repo root: node tests/e2e/workers-after-server-drop.mjs   (exit 0 = pass)
 * Env: HEADFUL=1, VERBOSE=1 (echo page console).
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const BASE = `http://localhost:${port}`;
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- server -----------------------------------------------------------------------
let server = null;
async function startServer() {
    server = spawn('python3', ['server.py', String(port)], { cwd: ROOT, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
        try { const r = await fetch(`${BASE}/index.html`); if (r.ok) return; } catch (_) { /* not up yet */ }
        await sleep(100);
    }
    throw new Error('server did not start');
}
async function stopServer() {
    const exited = new Promise(r => server.once('exit', r));
    server.kill('SIGTERM');
    await exited;
    server = null;
    for (let i = 0; i < 50; i++) {
        try { await fetch(`${BASE}/index.html`); } catch (_) { return; }
        await sleep(100);
    }
    throw new Error('server still answering after it was stopped');
}

await startServer();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const problems = [];
const statusProblems = [];   // workers back but the top bar still says they failed
let failed = null;
try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    if (process.env.VERBOSE) page.on('console', (m) => console.log(`[${m.type()}] ${m.text()}`));
    const pools = () => page.evaluate(() => {
        const c = window.__calibrat3.controllers, status = document.getElementById('workerStatus');
        return { status: status.textContent, ok: status.classList.contains('ok'), detect: c.pool.workers.length, calib: c.calib.workers.length };
    });
    // Set a top-bar worker field as a user does (type, then leave the field: one change event),
    // then wait until it is usable again (ui/worker-controls.js disables it during a resize).
    const setWorkers = async (id, n) => {
        await page.fill(`#${id}`, String(n));
        await page.$eval(`#${id}`, (el) => el.blur());
        await page.waitForFunction((id) => !document.getElementById(id).disabled, id, { timeout: 120000 });
    };
    const detectCurrent = async () => {
        await page.evaluate(() => { document.getElementById('detectCurrentResult').textContent = ''; });
        await page.click('#detectCurrentBtn');
        await page.waitForFunction(() => { const t = document.getElementById('detectCurrentResult').textContent; return t && t !== 'detecting…'; }, null, { timeout: 120000 });
        return page.textContent('#detectCurrentResult');
    };
    const detected = (text) => /markers \/ \d+ corners/.test(text);
    /** A calibration request through the pool (answer or error within 60 s). */
    const calibPing = () => page.evaluate(() => Promise.race([
        window.__calibrat3.controllers.calib.request('ping', {}).then(r => `ok ${JSON.stringify(r)}`, e => `error: ${e.message}`),
        new Promise(r => setTimeout(() => r('no answer in 60 s'), 60000)),
    ]));

    // 4 workers of each kind on any machine: a count the pool already has restarts nothing, and the counts set below are 1 to 3
    await page.addInitScript(() => Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 6 }));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('workerStatus').classList.contains('ok'), null, { timeout: 120000 });
    await page.click('#loadSampleBtn');
    await page.waitForFunction(() => window.__calibrat3.state.views.length === 4 && window.__calibrat3.state.totalFrames > 0, null, { timeout: 60000 });
    await page.waitForSelector('#detectCurrentBtn:not([disabled])', { timeout: 60000 });
    const before = await detectCurrent();
    step(`1. ${JSON.stringify(await pools())}; Detect current frame: ${before}`);
    if (!detected(before)) throw new Error(`setup: Detect current frame did not work before the fault: ${before}`);

    await stopServer();
    await setWorkers('detectionWorkers', 2);
    const down = await pools();
    step(`2. server stopped, Detect = 2: ${JSON.stringify(down)}`);
    if (down.ok || down.detect !== 0) problems.push(`Detect = 2 with the server stopped left ${JSON.stringify(down)} (expected a failed start and no workers)`);
    await startServer();
    await setWorkers('detectionWorkers', 3);
    const after = await pools();
    const det = await detectCurrent();
    step(`3. server back, Detect = 3: ${JSON.stringify(after)}; Detect current frame: ${det}`);
    if (!after.ok || after.detect !== 3) problems.push(`Detect = 3 with the server back left ${JSON.stringify(after)} (expected 3 workers ready)`);
    if (!detected(det)) problems.push(`"Detect current frame" after Detect = 3 with the server back: ${det}`);

    await stopServer();
    await setWorkers('detectionWorkers', 1);
    await startServer();
    const retry = await detectCurrent();
    const afterRetry = await pools();
    step(`4. Detect = 1 failed; server back, Detect current frame: ${retry}; ${JSON.stringify(afterRetry)}`);
    if (!detected(retry) || afterRetry.detect !== 1) problems.push(`"Detect current frame" with the server back after Detect = 1 failed: ${retry}, ${afterRetry.detect} workers (expected 1)`);
    if (detected(retry) && !afterRetry.ok) statusProblems.push(`detection works again but the top bar says "${afterRetry.status}"`);

    await stopServer();
    await setWorkers('calibrationWorkers', 1);
    await startServer();
    await setWorkers('calibrationWorkers', 2);
    const calib = await pools();
    const ping = await calibPing();
    step(`5. Calib = 1 failed; server back, Calib = 2: ${JSON.stringify(calib)}; request: ${ping}`);
    if (calib.calib !== 2 || !ping.startsWith('ok')) problems.push(`Calib = 2 with the server back: ${calib.calib} workers, a request gives "${ping}" (expected 2 workers that answer)`);

    await stopServer();
    await setWorkers('calibrationWorkers', 1);
    const calibFailed = await pools();
    await startServer();
    const ping2 = await calibPing();
    const calibRetry = await pools();
    step(`6. Calib = 1 failed (${calibFailed.status}); server back, request: ${ping2}; ${JSON.stringify(calibRetry)}`);
    if (!ping2.startsWith('ok') || calibRetry.calib !== 1) problems.push(`a calibration request with the server back after Calib = 1 failed: "${ping2}", ${calibRetry.calib} workers (expected 1 that answers)`);
    if (ping2.startsWith('ok') && !calibRetry.ok) statusProblems.push(`calibration works again but the top bar says "${calibRetry.status}"`);
} catch (e) {
    failed = `test error: ${e.stack || e.message}`;
} finally {
    await browser.close();
    if (server) await stopServer().catch(() => {});
}
if (!failed && problems.length) failed = 'after the server came back, the workers stay dead until the page is reloaded: ' + problems.join('; ');
if (!failed && statusProblems.length) failed = 'the workers started again but the top bar still says they failed: ' + statusProblems.join('; ');
if (failed) { console.log(`\nFAIL ${failed}`); process.exit(1); }
console.log('\nPASS');
