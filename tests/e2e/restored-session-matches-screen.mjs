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
 * 2. Files that leave parts out: only the header (no board, detections or results), detections
 *    with exclusions but no calibration, detections and intrinsics without extrinsics, and the
 *    whole session. The stages used to be redrawn only for the parts a file has, so after the
 *    header-only file the screen still showed "21 sampled", the intrinsics and a full TOML preview
 *    while the state was empty: Save session wrote no detections and Export said "Complete
 *    intrinsics and extrinsics first.". Now the screen after loading a file over the calibrated
 *    session (with a frame excluded from extrinsics) must be the screen after loading it into a
 *    page that only has the videos open: every stage status, result section, exclusion count,
 *    the TOML preview, the Compute / Save / Export buttons and the forms (the board form only when
 *    the file has a board: otherwise it stays each page's own). No page error or console error
 *    (an event handler that throws logs one).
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
/** What the screen shows of the session: every stage's status, sections, buttons, forms and the TOML preview. */
const screenOf = (page) => page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const val = (id) => ($(id).type === 'checkbox' ? String($(id).checked) : $(id).value);
    const shown = (id) => $(id).style.display !== 'none';
    return {
        stages: [1, 2, 3, 4, 5].map(i => `${$(`stage${i}Status`).textContent} (${$(`stage${i}Status`).className})`),
        board: [...['boardX', 'boardY', 'squareLength', 'markerLength', 'arucoDict', 'boardPattern', 'boardPreset'].map(val), $('boardSource').textContent],
        detection: ['fastDetectCheck', 'recoverMarkersCheck', 'minMarkers', 'minMarkerPerimeterRate', 'markerRefinement', 'adaptiveThreshWinSizeMax', 'referenceCamera'].map(val),
        shown: ['detectionResults', 'intrinsicsResults', 'extrinsicsResults', 'refinedResults', 'sbaPanel', 'sbaResult', 'revertSbaBtn', 'clearIntrinsicsExclusionsBtn', 'clearExtrinsicsExclusionsBtn'].filter(shown),
        enabled: ['computeIntrinsicsBtn', 'computeExtrinsicsBtn', 'runSbaBtn', 'exportTomlBtn', 'exportSbaJsonBtn', 'saveSessionBtn'].filter(id => !$(id).disabled),
        detections: shown('detectionResults') ? `${$('detectionSummary').textContent} | ${$('tableCount').textContent}` : '',
        intrinsics: shown('intrinsicsResults') ? $('intrinsicsTableBody').textContent : '',
        exclusions: [$('intrinsicsExclusionInfo').textContent, $('extrinsicsExclusionInfo').textContent],
        toml: $('tomlPreview').textContent.split('\n').filter(l => !l.startsWith('# Generated')).join('\n'),
    };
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

    // ---- 2. the screen after a load is drawn from the file alone, whatever it showed before
    {
        let calibrated = await samplePage();
        const mine = await sessionJson(calibrated);
        const header = { app: mine.app, version: mine.version, session: mine.session };
        const frames = mine.detections.frames.map(f => f.frame);
        const FILES = [
            ['only the header', header],
            ['detections with exclusions, no calibration', { ...header, board: mine.board, detectionOptions: mine.detectionOptions, sampledFrames: mine.sampledFrames, detections: mine.detections,
                exclusions: { intrinsics: frames.slice(2, 4), extrinsics: frames.slice(5, 6) } }],
            ['detections and intrinsics, no extrinsics', { ...mine, extrinsics: [], extrinsicsMeta: null, sba: null }],
            ['the whole session', mine],
        ];
        for (const [label, file] of FILES) {
            const page = calibrated || await samplePage();
            calibrated = null;
            const fresh = await samplePage({ calibrate: false });
            try {
                // The open session also has a frame excluded from extrinsics (X on the frame shown).
                await page.click('#excludeCurrentBtn');
                await page.waitForFunction(() => window.__calibrat3.state.exclusions.extrinsics.size === 1, null, { timeout: 10000 });
                const banners = [await loadSessionFile(page, file), await loadSessionFile(fresh, file)];
                if (banners.some(Boolean)) { fail(`2. ${label}: the file was refused: "${banners.filter(Boolean).join('" / "')}"`); continue; }
                const [over, alone] = [await screenOf(page), await screenOf(fresh)];
                // A file without a board keeps each page's own board form (the calibrated page's pattern probe set Auto to Current).
                const differ = Object.keys(alone).filter(k => (k !== 'board' || file.board) && JSON.stringify(over[k]) !== JSON.stringify(alone[k]));
                const errors = [...page.pageErrors, ...fresh.pageErrors];
                if (differ.length) fail(`2. ${label}: loaded over the calibrated session, the screen differs from the same file loaded with only the videos open:\n${differ.map(k => `    ${k}: ${JSON.stringify(over[k]).slice(0, 300)}\n    ${' '.repeat(k.length)}  vs ${JSON.stringify(alone[k]).slice(0, 300)}`).join('\n')}`);
                else if (errors.length) fail(`2. ${label}: page errors: ${errors.join(' | ')}`);
                else step(`ok   2. ${label}: the screen is the file's (stages: ${alone.stages.slice(1).map(t => t.replace(/ \(.*\)$/, '')).join(' / ')}; Save session ${alone.enabled.includes('saveSessionBtn') ? 'on' : 'off'})`);
            } catch (e) {
                fail(`2. ${label}: ${e.message}`);
            } finally {
                await page.close();
                await fresh.close();
            }
        }
    }
} catch (e) {
    failures.push(`test: ${e.message}`);
} finally {
    await browser.close();
    if (server) server.kill();
}

if (failures.length) { console.log(`\nFAILED (${failures.length}):\n${failures.join('\n')}`); process.exit(1); }
console.log('\nPASS');
