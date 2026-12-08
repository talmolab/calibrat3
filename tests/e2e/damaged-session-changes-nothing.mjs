/**
 * tests/e2e/damaged-session-changes-nothing.mjs — "Load session" with a file that cannot be
 * decoded, or whose parts are not the shape the app writes, leaves the open session exactly as
 * it was.
 *
 * The app calibrates the sample session (detection, intrinsics, extrinsics). Then session
 * files of the same videos are loaded through the real "Load session" input, one at a time.
 * Each holds another calibration (30 mm squares instead of 24, every focal length x1.25,
 * cameras moved 50 mm, every other frame's detections) and one damaged part, as a hand edit,
 * a tool that rewrote the JSON or a crafted file could leave it. They pass validateSession
 * (same views, valid detector settings). Each must end in "Failed to load session" with a
 * message naming the damaged part, and change nothing: everything a save writes, the board
 * form, the detection summary, the TOML preview and Export calibration.toml stay the app's own.
 *
 * One case for each place the restore decodes, which used to throw half-way with the parts
 * before it already applied:
 *   - detections (DetectionStore.fromJSON): Compute then used the file's 30 mm board while
 *     the form showed 24 mm, translations 25 % too large;
 *   - the intrinsics' per-frame arrays (typedFromB64): Save session wrote the file's 11
 *     frames beside the app's intrinsics;
 *   - the extrinsics' relative poses (new Map): Export wrote the file's cameras while the
 *     preview showed the app's.
 * plus other damage that throws at the same places. Then parts the restore used to take as
 * given, in shapes the app never writes: they were applied, and either the redraw then threw
 * (extrinsics that are an object: Export wrote the file's cameras while the preview showed the
 * app's) or the file loaded with no message. Last, the same file undamaged must load, so the
 * cases fail on their damage alone.
 *
 * Run: python3 server.py <port> &  BASE=http://localhost:<port> node tests/e2e/damaged-session-changes-nothing.mjs
 * Without BASE, starts `python3 server.py` on a free port. Env: HEADFUL=1.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

// Each case damages one part of the other session's file. `part` is the part the message must name.
const CASES = [
    { name: 'a detection whose corner ids are 3 bytes, not a whole Int32', part: 'detections',
      damage: (s) => { const fr = s.detections.frames[s.detections.frames.length - 1]; const v = Math.max(0, fr.views.findIndex(Boolean)); fr.views[v] = { ids: 'AAAA', corners: '', numMarkers: 1, ms: 1 }; } },
    { name: 'a detection whose base64 has characters base64 does not use', part: 'detections',
      damage: (s) => { const fr = s.detections.frames[0]; const v = Math.max(0, fr.views.findIndex(Boolean)); fr.views[v] = { ...fr.views[v], corners: '!!!!' }; } },
    { name: 'a detection list that is not a list', part: 'detections',
      damage: (s) => { s.detections.frames = { 0: s.detections.frames[0] }; } },
    { name: 'a per-frame intrinsics array of 3 bytes, not a whole Float32', part: 'intrinsics',
      damage: (s) => { s.intrinsics.find(Boolean).perFrame.errors.b64 = 'AAAA'; } },
    { name: 'a per-frame intrinsics array with no data', part: 'intrinsics',
      damage: (s) => { delete s.intrinsics[s.intrinsics.length - 1].perFrame.rvecs.b64; } },
    { name: 'relative poses that are an object, not a list of [key, pose] pairs', part: 'extrinsicsMeta',
      damage: (s) => { s.extrinsicsMeta.relativePoses = Object.fromEntries(s.extrinsicsMeta.relativePoses); } },
    // Parts the restore took as given.
    { name: 'extrinsics that are an object keyed by camera, not a list', part: 'extrinsics',
      damage: (s) => { s.extrinsics = Object.fromEntries(s.extrinsics.map((e, i) => [String(i), e])); } },
    { name: 'a camera whose intrinsics have no per-frame arrays', part: 'intrinsics',
      damage: (s) => { s.intrinsics[1].perFrame = null; } },
    { name: 'a board whose markers are larger than its squares', part: 'board',
      damage: (s) => { s.board.markerLength = 40; } },
    { name: 'sampled frames given as a count, not a list', part: 'sampledFrames',
      damage: (s) => { s.sampledFrames = s.sampledFrames.length; } },
    { name: 'exclusions written as text', part: 'exclusions',
      damage: (s) => { s.exclusions.intrinsics = s.detections.frames.slice(0, 3).map(f => f.frame).join(','); } },
    { name: 'a reference camera the session does not have', part: 'referenceView',
      damage: (s) => { s.referenceView = s.session.views.length; } },
    { name: 'detections of one camera fewer than the session has', part: 'detections',
      damage: (s) => { s.detections.viewNames.pop(); for (const fr of s.detections.frames) fr.views.pop(); } },
    { name: 'bundle adjustment without its result', part: 'sba',
      damage: (s) => { s.sba = { config: { engine: 'js' }, meta: {} }; } },
    { name: 'a detection on frame 2.5', part: 'detections',
      damage: (s) => { s.detections.frames[1].frame = 2.5; } },
];

const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const failures = [];
const t0 = Date.now();
const step = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const fail = (msg) => { failures.push(msg); step(`FAIL ${msg}`); };
const body = (t) => t.split('\n').filter(l => !l.startsWith('#')).join('\n').trim();

/** A fresh page with the sample session detected and calibrated (intrinsics + extrinsics). */
async function calibratedPage() {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
    page.pageErrors = [];
    page.on('pageerror', (e) => page.pageErrors.push(e.message));
    await page.goto(`${BASE}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.getElementById('workerStatus').classList.contains('ok'), null, { timeout: 120000 });
    await page.click('#loadSampleBtn');
    await page.waitForFunction(() => window.__calibrat3.state.views.length === 4 && window.__calibrat3.state.totalFrames > 0, null, { timeout: 60000 });
    await page.click('#runDetectionBtn');
    await page.waitForFunction(() => !window.__calibrat3.state.detectionRunning && window.__calibrat3.state.detections && window.__calibrat3.state.detections.size > 0, null, { timeout: 300000 });
    await page.click('#computeIntrinsicsBtn');
    await page.waitForFunction(() => window.__calibrat3.state.intrinsics.filter(Boolean).length === 4 && !document.getElementById('computeIntrinsicsBtn').disabled, null, { timeout: 300000 });
    await page.click('#computeExtrinsicsBtn');
    await page.waitForFunction(() => window.__calibrat3.state.reproj !== null, null, { timeout: 300000 });
    await page.waitForSelector('#exportTomlBtn:not([disabled])', { state: 'attached', timeout: 60000 });
    const banner = await errorBanner(page);
    if (banner) throw new Error(`calibrating the sample session: ${banner}`);
    return page;
}
const errorBanner = (page) => page.evaluate(() => { const e = document.getElementById('errorMsg'); return e && e.style.display === 'block' ? e.textContent : null; });
// Everything Save session writes (less its time stamp).
const savedNow = (page) => page.evaluate(async () => {
    const { serializeSession } = await import('./import-export/session-save.js');
    const json = serializeSession(window.__calibrat3.state);
    delete json.created;
    return JSON.stringify(json);
});
// What the screen shows of the session: board form, detector settings, detection summary, TOML preview.
const screenNow = (page) => page.evaluate(() => {
    const val = (id) => { const e = document.getElementById(id); return e ? (e.type === 'checkbox' ? String(e.checked) : e.value) : '-'; };
    return JSON.stringify({
        board: ['boardX', 'boardY', 'squareLength', 'markerLength', 'arucoDict', 'boardPattern'].map(val),
        detection: ['fastDetectCheck', 'recoverMarkersCheck', 'minMarkers', 'minMarkerPerimeterRate', 'markerRefinement', 'adaptiveThreshWinSizeMax'].map(val),
        reference: val('referenceCamera'),
        summary: document.getElementById('detectionSummary').textContent,
        toml: document.getElementById('tomlPreview').textContent,
    });
});
async function exportToml(page) {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.evaluate(() => document.getElementById('exportTomlBtn').click())]);
    return readFileSync(await dl.path(), 'utf8');
}
const loadSessionFile = (page, json) => page.setInputFiles('#sessionInput', { name: 'colleague.calibrat3.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(json)) });

// Another calibration of the same videos, as a colleague's session file would hold it.
const otherSession = (page) => page.evaluate(async () => {
    const { serializeSession } = await import('./import-export/session-save.js');
    const s = JSON.parse(JSON.stringify(serializeSession(window.__calibrat3.state)));
    s.board = { ...s.board, squareLength: 30, markerLength: 23.4375 };
    s.detections.frames = s.detections.frames.filter((_, i) => i % 2 === 0);
    s.sampledFrames = s.detections.frames.map(f => f.frame);
    for (const r of s.intrinsics) if (r) { r.fx *= 1.25; r.fy *= 1.25; r.K = r.K.map(row => row.slice()); r.K[0][0] *= 1.25; r.K[1][1] *= 1.25; }
    for (const e of s.extrinsics) if (e && e.tvec) e.tvec = e.tvec.map((v, i) => (i === 0 ? v + 50 : v));
    return s;
});

try {
    // Each case on its own freshly calibrated page, so a case that changed something cannot hide or
    // cause another's result.
    for (const c of CASES) {
        const page = await calibratedPage();
        try {
            const other = await otherSession(page);
            c.damage(other);
            const mine = await savedNow(page), shown = await screenNow(page), exported = await exportToml(page);
            if (body(exported) !== body(JSON.parse(shown).toml)) throw new Error('Export calibration.toml differs from the preview before any session was loaded');
            await page.evaluate(() => { const st = window.__calibrat3.state; window.__kept = { reproj: st.reproj, thumbnails: st.thumbnails }; });
            await loadSessionFile(page, other);
            await page.waitForFunction(() => document.getElementById('errorMsg').style.display === 'block', null, { timeout: 30000 }).catch(() => {});
            const banner = await errorBanner(page);
            if (!banner || !banner.startsWith('Failed to load session')) { fail(`${c.part}, ${c.name}: expected "Failed to load session", got ${banner ? `"${banner}"` : 'no error'}`); continue; }
            const changed = [];
            if (await savedNow(page) !== mine) changed.push('what Save session writes (board, detections, intrinsics, extrinsics or exclusions)');
            if (await screenNow(page) !== shown) changed.push('the screen (board form, detector settings, detection summary or TOML preview)');
            if (!await page.evaluate(() => { const st = window.__calibrat3.state; return st.reproj === window.__kept.reproj && st.thumbnails === window.__kept.thumbnails; })) changed.push('the cross-view reprojection or the thumbnails');
            if (body(await exportToml(page)) !== body(exported)) changed.push('Export calibration.toml, which no longer writes what the TOML preview shows');
            if (changed.length) fail(`${c.part}, ${c.name}: the load failed ("${banner}") but changed ${changed.join('; ')}`);
            else if (page.pageErrors.length) fail(`${c.part}, ${c.name}: page errors: ${page.pageErrors.join(' | ')}`);
            else if (!new RegExp(`\\b${c.part}\\b`).test(banner)) fail(`${c.part}, ${c.name}: nothing changed, but the message does not name ${c.part}: "${banner}"`);
            else step(`ok   ${c.part}, ${c.name}: "${banner}", nothing changed`);
        } catch (e) {
            fail(`${c.part}, ${c.name}: ${e.message}`);
        } finally {
            await page.close();
        }
    }

    // The same file undamaged loads, so the cases above failed on their damage alone.
    const page = await calibratedPage();
    const other = await otherSession(page);
    await loadSessionFile(page, other);
    await page.waitForFunction((n) => window.__calibrat3.state.detections && window.__calibrat3.state.detections.size === n, other.detections.frames.length, { timeout: 30000 }).catch(() => {});
    const banner = await errorBanner(page);
    const loaded = await page.evaluate(() => ({ square: window.__calibrat3.state.board.squareLength, form: document.getElementById('squareLength').value, frames: window.__calibrat3.state.detections ? window.__calibrat3.state.detections.size : 0 }));
    delete other.created;
    if (banner || await savedNow(page) !== JSON.stringify(other) || loaded.square !== 30 || Number(loaded.form) !== 30 || loaded.frames !== other.detections.frames.length || page.pageErrors.length) {
        fail(`the other session undamaged did not load as saved: ${banner ? `"${banner}", ` : ''}board ${loaded.square} mm (form ${loaded.form}), ${loaded.frames} frames${page.pageErrors.length ? `, page errors: ${page.pageErrors.join(' | ')}` : ''}`);
    } else step(`ok   the other session undamaged loads: ${loaded.frames} frames, ${loaded.square} mm squares`);
    await page.close();
} catch (e) {
    failures.push(`test: ${e.message}`);
} finally {
    await browser.close();
    if (server) server.kill();
}

if (failures.length) { console.log(`\nFAILED (${failures.length}):\n${failures.join('\n')}`); process.exit(1); }
console.log('\nPASS');
