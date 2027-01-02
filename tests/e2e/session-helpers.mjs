/**
 * tests/e2e/session-helpers.mjs — what the tests about opening and loading sessions share: the
 * server, a page with the app ready, session folders on disk, the steps of the pipeline, what Save
 * session would write, and what the screen shows. Not a test itself.
 *
 * Nothing here waits a guessed time for the app to get somewhere: a slow server, share or worker
 * is a gate() the test opens when it is ready.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SAMPLE_VIEWS = ['back', 'mid', 'side', 'top'];

/** BASE from the environment, or `python3 server.py` on a free port. */
export async function serve() {
    if (process.env.BASE) return { base: process.env.BASE, stop: () => {} };
    const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const server = spawn('python3', ['server.py', String(port)], { cwd: ROOT, stdio: 'ignore' });
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) { try { await fetch(`${base}/index.html`); break; } catch (_) { await new Promise(r => setTimeout(r, 200)); } }
    return { base, stop: () => server.kill() };
}

/** Passes every request on to `target`; an answer whose path a rule matches is held or comes in pieces. */
export async function stallingProxy(target) {
    const rules = new Map();   // file name -> {pieces: how many pieces to let through so far, size: of one, after: requests that pass first}
    const waiting = new Set();
    const server = http.createServer((req, res) => {
        http.get(target + req.url, { headers: { ...req.headers, host: new URL(target).host } }, (up) => {
            const chunks = [];
            up.on('data', (c) => chunks.push(c));
            up.on('end', () => {
                const body = req.method === 'HEAD' ? Buffer.alloc(0) : Buffer.concat(chunks), name = req.url.split('?')[0].split('/').pop();
                const held = rules.get(name), passes = held && held.after-- > 0;
                let sent = 0;
                const go = () => {
                    const rule = passes ? null : rules.get(name);
                    if (rule && rule.pieces === 0) return;   // accepted, and not a byte
                    if (!res.headersSent) { res.writeHead(up.statusCode, up.headers); res.flushHeaders(); }
                    const upTo = rule ? Math.min(body.length, rule.pieces * rule.size) : body.length;
                    if (upTo > sent) { res.write(body.subarray(sent, upTo)); sent = upTo; }
                    if (sent === body.length) { waiting.delete(go); res.end(); }
                };
                go.file = name;
                waiting.add(go);
                res.on('close', () => waiting.delete(go));
                go();
            });
        }).on('error', () => res.destroy());
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const move = () => { for (const go of [...waiting]) go(); };
    return {
        base: `http://127.0.0.1:${server.address().port}`,
        hold(name, pieces = 0, size = 1 << 20, after = 0) { rules.set(name, { pieces, size, after }); },
        /** Answer the next request for it; the ones held so far stay unanswered, as on a dead connection. */
        forget(name) { rules.delete(name); for (const go of waiting) if (go.file === name) waiting.delete(go); },
        another(name) { rules.get(name).pieces++; move(); },
        free(name) { rules.delete(name); move(); },
        stop() { server.closeAllConnections(); server.close(); },
    };
}

/** Counts the checks; finish() prints the failures and sets the exit code. */
export function reporter() {
    const t0 = Date.now(), failures = [];
    const line = (ok, msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${ok ? 'ok  ' : 'FAIL'} ${msg}`);
    return {
        check(ok, msg, got) { line(ok, msg); if (!ok) { failures.push(msg); if (got !== undefined) console.log(`       got: ${typeof got === 'string' ? got : JSON.stringify(got)}`); } },
        /** Run one scenario; an error in it is its failure, and the next still runs. */
        async scenario(name, fn) { try { await fn(); } catch (e) { line(false, `${name}: ${e.message}`); failures.push(`${name}: ${e.message}`); } },
        finish() {
            if (failures.length) { console.log(`\nFAILED (${failures.length}):\n${failures.join('\n')}`); process.exit(1); }
            console.log('\nPASS');
        },
    };
}

/** Something slow that ends when the test says so: `await gate.opened` in a route, gate.open() in the test. */
export function gate() {
    const g = {};
    g.opened = new Promise((resolve) => { g.open = resolve; });
    return g;
}

/** Hold the server's answers to `url` until the gate opens. Resolves `asked` when the app first asks for it. */
export async function slow(page, url) {
    const g = gate();
    g.asked = new Promise((resolve) => { g._asked = resolve; });
    await page.route(url, async (route) => { g._asked(); await g.opened; await route.continue().catch(() => {}); });
    return g;
}

/** The app in a fresh page, its workers ready. page.errors: page errors and console errors (not the missing icon Google Chrome asks every site for). */
export async function openApp(browser, base, { query = '', init = null } = {}) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(`page error: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !m.location().url.endsWith('/favicon.ico')) page.errors.push(`console.error: ${m.text()}`); if (process.env.VERBOSE) console.log(`   [${m.type()}] ${m.text()}`); });
    if (init) await page.addInitScript(init);
    const lost = [];
    page.on('requestfailed', (r) => lost.push(`${r.url().replace(base, '')} (${r.failure()?.errorText})`));
    await page.goto(`${base}/index.html${query}`, { waitUntil: 'load' });
    // Ready or failed: workers that could not start say so at once, and waiting for "ready" alone would hide why.
    await page.waitForFunction(() => /\b(ok|err)\b/.test(document.getElementById('workerStatus').className), null, { timeout: 120000 }).catch(() => {});
    const status = await page.evaluate(() => { const e = document.getElementById('workerStatus'); return e.classList.contains('ok') ? null : e.textContent; });
    if (status) {
        await page.waitForTimeout(1000);   // the error banner and the console come just after the status
        throw new Error(`the app's workers did not start ("${status}"): ${await banner(page)}. Requests that failed: ${lost.join(', ') || 'none'}. Errors: ${page.errors.join(' | ') || 'none'}`);
    }
    return page;
}

export const banner = (page) => page.evaluate(() => { const e = document.getElementById('errorMsg'); return e.style.display === 'block' ? e.textContent : null; });
export const waitBanner = (page) => page.waitForFunction(() => document.getElementById('errorMsg').style.display === 'block', null, { timeout: 60000 });
export const logText = (page) => page.evaluate(async () => (await import('./ui/log-panel.js')).dumpLog());
/** (Polled from here: waitForFunction does not await an async predicate.) */
export async function waitLog(page, needle, times = 1, timeout = 60000) {
    for (const end = Date.now() + timeout; Date.now() < end; await page.waitForTimeout(50)) if ((await logText(page)).split(needle).length > times) return;
    throw new Error(`the log never said "${needle}"${times > 1 ? ` ${times} times` : ''}; its end:\n${(await logText(page)).split('\n').slice(-6).join('\n')}`);
}
/** The session that is opening is open, its board in the form, and nothing else is being opened. */
export const opened = async (page, times = 1) => {
    await waitLog(page, 'Session open in', times);
    await page.evaluate(async () => { await window.__calibrat3.state.sessionLoading; });
};
/** Nothing about the open session has changed for a second, and no worker has anything to do: also when the app opened, loaded or wrote more than it should have. */
export async function quiet(page) {
    const now = () => page.evaluate(() => {
        const s = window.__calibrat3.state, { calib, pool } = window.__calibrat3.controllers;
        return { busy: calib.pending.size > 0 || pool.pending.size > 0 || s.detectionRunning, seen: JSON.stringify([s.views.map(v => v.name), s.detections?.size, document.getElementById('stage1Status').textContent]) };
    });
    const end = Date.now() + 60000;
    for (let last = null, since = Date.now(); Date.now() - since < 1000; await page.waitForTimeout(50)) {
        const n = await now();
        if (n.busy || n.seen !== last) { last = n.seen; since = Date.now(); }
        if (Date.now() > end) throw new Error(`the app was still busy after 60 s: ${JSON.stringify(n)}`);
    }
}

export async function openSample(page, times = 1) { await page.click('#loadSampleBtn'); await opened(page, times); }
/** Open a folder through the app's <input webkitdirectory>. */
export const pickFolder = (page, dir) => page.setInputFiles('#folderInput', dir);
export const pickSessionFile = (page, json, name = 'saved.calibrat3.json') =>
    page.setInputFiles('#sessionInput', { name, mimeType: 'application/json', buffer: Buffer.from(typeof json === 'string' ? json : JSON.stringify(json)) });

/** Click a button once it is enabled, also in a stage that is folded up. */
export async function press(page, button) {
    await page.waitForSelector(`${button}:not([disabled])`, { state: 'attached', timeout: 60000 });
    await page.evaluate((b) => document.querySelector(b).click(), button);
}
/** Click `button` and wait until the step it starts has ended and it can be clicked again. */
async function step(page, button, done) {
    await press(page, button);   // disabled before the click returns, until the step ends
    await page.waitForFunction(([b, d]) => !document.querySelector(b).disabled && window.__calibrat3.controllers.calib.pending.size === 0 && new Function('s', `return ${d}`)(window.__calibrat3.state), [button, done], { timeout: 300000 });
}
export async function detect(page) { await step(page, '#runDetectionBtn', '!s.detectionRunning && s.detections && s.detections.size > 0'); }
export async function intrinsics(page) { await step(page, '#computeIntrinsicsBtn', 's.intrinsics.filter(Boolean).length === s.views.length'); }
export async function extrinsics(page) { await step(page, '#computeExtrinsicsBtn', 's.reproj !== null'); }
export async function bundleAdjustment(page) { await step(page, '#runSbaBtn', 's.sbaResult !== null'); }

/**
 * From now on what `window.__calibrat3.controllers[pool][method]` answers (only for requests whose
 * first argument is `type`, if given) reaches the app only after release(page): the workers' real
 * answers, late however fast the computer is. asked(page) resolves when one has been asked for.
 */
export const hold = (page, pool, method, type = null) => page.evaluate(([pool, method, type]) => {
    const o = window.__calibrat3.controllers[pool], real = o[method];
    const h = window.__held = {};
    const released = new Promise((resolve) => { h.release = () => { o[method] = real; resolve(); }; });
    h.asked = new Promise((resolve) => {
        o[method] = function (...args) {
            const answer = real.apply(this, args);
            if (type !== null && args[0] !== type) return answer;
            resolve();
            return answer.then(async (v) => { await released; return v; }, async (e) => { await released; throw e; });
        };
    });
}, [pool, method, type]);
export const asked = (page) => page.evaluate(() => window.__held.asked);
/** The answers arrive; wait until the app has done whatever it does with them. */
export const release = async (page) => { await page.evaluate(() => window.__held.release()); await quiet(page); };

/** Another calibration of the same videos. */
export function otherCalibration(mine) {
    const s = JSON.parse(JSON.stringify(mine));
    s.board = { ...s.board, squareLength: 30, markerLength: 23.4375 };
    for (const r of s.intrinsics) { r.fx *= 1.25; r.fy *= 1.25; r.K[0][0] *= 1.25; r.K[1][1] *= 1.25; }
    for (const e of s.extrinsics) e.tvec = [e.tvec[0] + 50, e.tvec[1], e.tvec[2]];
    return s;
}

/** What Save session would write now, less its time stamp. */
export const sessionJson = (page) => page.evaluate(async () => {
    const { serializeSession } = await import('./import-export/session-save.js');
    const s = JSON.parse(JSON.stringify(serializeSession(window.__calibrat3.state)));
    delete s.created;
    return s;
});

/** What the screen shows of the session: stage statuses, sections, progress bars, buttons, the board form, the tables and the TOML preview. */
export const screenOf = (page) => page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const shown = (id) => $(id).style.display !== 'none';
    return {
        stages: [1, 2, 3, 4, 5].map(i => `${$(`stage${i}Status`).textContent} (${$(`stage${i}Status`).className})`),
        videos: Array.from(document.querySelectorAll('#videoGrid .video-label')).map(e => e.textContent),
        cameras: Array.from($('referenceCamera').options).map(o => o.textContent),
        frames: $('totalFrames').textContent,
        board: [...['boardX', 'boardY', 'squareLength', 'markerLength', 'arucoDict', 'boardPattern', 'boardPreset'].map(id => $(id).value), $('boardSource').textContent],
        shown: ['detectionResults', 'intrinsicsResults', 'extrinsicsResults', 'refinedResults', 'sbaPanel', 'sbaResult', 'revertSbaBtn'].filter(shown),
        running: ['detectionProgress', 'intrinsicsProgress', 'extrinsicsProgress', 'sbaProgress'].filter(id => $(id).classList.contains('active')),
        enabled: ['detectCurrentBtn', 'runDetectionBtn', 'computeIntrinsicsBtn', 'computeExtrinsicsBtn', 'runSbaBtn', 'exportTomlBtn', 'exportSbaJsonBtn', 'exportBoardBtn', 'saveSessionBtn'].filter(id => !$(id).disabled),
        detections: shown('detectionResults') ? $('detectionSummary').textContent : '',
        intrinsics: shown('intrinsicsResults') ? $('intrinsicsTableBody').textContent : '',
        toml: $('tomlPreview').textContent.split('\n').filter(l => !l.startsWith('# Generated')).join('\n'),
    };
});
/** The parts of two screens that differ, in words; '' when they are the same. */
export const differences = (got, want) => Object.keys(want).filter(k => JSON.stringify(got[k]) !== JSON.stringify(want[k]))
    .map(k => `${k}: ${JSON.stringify(got[k]).slice(0, 260)} instead of ${JSON.stringify(want[k]).slice(0, 260)}`).join('; ');

/** Session folders on disk, made of the sample's videos. remove() deletes them. */
export function folders() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'calibrat3-e2e-'));
    return {
        /** @param {string[]} views names of the videos; @param {string|null} toml the text of board.toml, null for none */
        make(name, views, toml = null) {
            const dir = path.join(tmp, name);
            fs.mkdirSync(dir);
            views.forEach((v, i) => fs.copyFileSync(path.join(ROOT, 'sample_session', `${SAMPLE_VIEWS[i % 4]}.mp4`), path.join(dir, `${v}.mp4`)));
            if (toml !== null) fs.writeFileSync(path.join(dir, 'board.toml'), toml);
            return dir;
        },
        remove() { fs.rmSync(tmp, { recursive: true, force: true }); },
    };
}
/** A board.toml unlike the sample's (8 x 11, 24 mm) and the form's starting values. */
export const BOARD_30MM = 'board_x = 10\nboard_y = 7\nsquare_length = 30.0\nmarker_length = 22.0\nmarker_bits = 4\ndict_size = 1000\n';
