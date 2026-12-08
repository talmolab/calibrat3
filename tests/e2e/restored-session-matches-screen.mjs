/**
 * tests/e2e/restored-session-matches-screen.mjs — a session file that "Load session" accepts is
 * applied as the screen then shows it: what the app computes and saves next is what it shows.
 *
 * The app calibrates the sample session, then loads, through the real "Load session" input, a
 * session file of the same videos.
 *
 * 1. Frame numbers written as text ("frame": "12"), as a tool that kept frames as JSON object or
 *    Python dict keys writes them, with 6 frames excluded from intrinsics. The detections were
 *    keyed by the text while the exclusions were numbers, so the strip and gallery showed the 6
 *    frames excluded and "6 frame(s) excluded — recompute to apply", but Compute intrinsics fitted
 *    every camera on all of them (framesExcluded 0). Now the text is read as frame numbers: the
 *    next Compute leaves the 6 frames out. Then the same file with numbers, which always worked.
 *
 * Run: python3 server.py <port> &  BASE=http://localhost:<port> node tests/e2e/restored-session-matches-screen.mjs
 * Without BASE, starts `python3 server.py` on a free port. Env: HEADFUL=1.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let server = null;
let BASE = process.env.BASE;
if (!BASE) {
    const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    server = spawn('python3', ['server.py', String(port)], { cwd: ROOT, stdio: 'ignore' });
    BASE = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) { try { await fetch(`${BASE}/index.html`); break; } catch (_) { await new Promise(r => setTimeout(r, 200)); } }
}

const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const failures = [];
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const fail = (msg) => { failures.push(msg); step(`FAIL ${msg}`); };
const errorBanner = (page) => page.evaluate(() => { const e = document.getElementById('errorMsg'); return e && e.style.display === 'block' ? e.textContent : null; });

/** A fresh page with the sample session open; `calibrate` also detects and computes intrinsics and extrinsics. */
async function samplePage({ calibrate = true } = {}) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
    page.pageErrors = [];
    page.on('pageerror', (e) => page.pageErrors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') page.pageErrors.push(`console.error: ${m.text()}`); });
    await page.goto(`${BASE}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('workerStatus').classList.contains('ok'), null, { timeout: 120000 });
    await page.click('#loadSampleBtn');
    await page.waitForFunction(() => window.__calibrat3.state.views.length === 4 && window.__calibrat3.state.totalFrames > 0, null, { timeout: 60000 });
    await page.evaluate(async () => { await window.__calibrat3.state.sessionLoading; });   // the whole sample load, as Load session waits for it
    if (!calibrate) return page;
    await page.click('#runDetectionBtn');
    await page.waitForFunction(() => !window.__calibrat3.state.detectionRunning && window.__calibrat3.state.detections && window.__calibrat3.state.detections.size > 0, null, { timeout: 300000 });
    await computeIntrinsics(page);
    await page.click('#computeExtrinsicsBtn');
    await page.waitForFunction(() => window.__calibrat3.state.reproj !== null, null, { timeout: 300000 });
    await page.waitForSelector('#exportTomlBtn:not([disabled])', { state: 'attached', timeout: 60000 });
    const banner = await errorBanner(page);
    if (banner) throw new Error(`calibrating the sample session: ${banner}`);
    return page;
}
async function computeIntrinsics(page) {
    await page.click('#computeIntrinsicsBtn');   // disables the button before it returns, until the run ends
    await page.waitForFunction(() => window.__calibrat3.state.intrinsics.filter(Boolean).length === 4 && !document.getElementById('computeIntrinsicsBtn').disabled, null, { timeout: 300000 });
}
/** What Save session would write now, as JSON. */
const sessionJson = (page) => page.evaluate(async () => {
    const { serializeSession } = await import('./import-export/session-save.js');
    return JSON.parse(JSON.stringify(serializeSession(window.__calibrat3.state)));
});
async function loadSessionFile(page, json) {
    await page.evaluate(() => { window.__calibrat3.loaded = window.__calibrat3.state.thumbnails; });
    await page.setInputFiles('#sessionInput', { name: 'colleague.calibrat3.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(json)) });
    // A restore replaces the thumbnails; a refusal shows the error banner.
    await page.waitForFunction(() => window.__calibrat3.state.thumbnails !== window.__calibrat3.loaded || document.getElementById('errorMsg').style.display === 'block', null, { timeout: 30000 });
    return errorBanner(page);
}

try {
    // ---- 1. frame numbers written as text keep the frames the screen shows excluded out of the fit
    {
        const page = await samplePage();
        const file = await sessionJson(page);
        const excluded = file.detections.frames.map(f => f.frame).slice(2, 8);
        file.exclusions.intrinsics = excluded;
        const asText = JSON.parse(JSON.stringify(file));
        for (const fr of asText.detections.frames) fr.frame = String(fr.frame);
        for (const [label, json] of [['frame numbers as text', asText], ['frame numbers as numbers', file]]) {
            const banner = await loadSessionFile(page, json);
            if (banner) { fail(`1. ${label}: the file was refused: "${banner}"`); continue; }
            const shown = await page.textContent('#intrinsicsExclusionInfo');
            if (!shown.startsWith(`${excluded.length} frame(s) excluded`)) { fail(`1. ${label}: the screen does not show the ${excluded.length} exclusions: "${shown}"`); continue; }
            await computeIntrinsics(page);
            const cams = await page.evaluate((ex) => window.__calibrat3.state.intrinsics.map((r, i) => ({
                view: window.__calibrat3.state.views[i].name, framesExcluded: r.framesExcluded,
                excludedButUsed: ex.filter(f => { const k = Array.from(r.perFrame.frames).indexOf(f); return k >= 0 && r.perFrame.used[k] === 1; }),
            })), excluded);
            const wrong = cams.filter(c => c.excludedButUsed.length || c.framesExcluded !== excluded.length);
            if (wrong.length) fail(`1. ${label}: "${shown}" on screen, but Compute intrinsics fitted ${wrong.map(c => `${c.view} on frames ${c.excludedButUsed.join(', ') || '-'} (framesExcluded ${c.framesExcluded})`).join('; ')}`);
            else step(`ok   1. ${label}: the ${excluded.length} frames shown excluded stay out of Compute intrinsics on every camera`);
        }
        if (page.pageErrors.length) fail(`1. page errors: ${page.pageErrors.join(' | ')}`);
        await page.close();
    }
} catch (e) {
    failures.push(`test: ${e.message}`);
} finally {
    await browser.close();
    if (server) server.kill();
}

if (failures.length) { console.log(`\nFAILED (${failures.length}):\n${failures.join('\n')}`); process.exit(1); }
console.log('\nPASS');
