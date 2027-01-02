/**
 * tests/e2e/workers-server-stalls.mjs — workers whose server accepts the connection and then sends
 * nothing (a stalled VPN, a sleeping laptop that serves the app) give up after a while, say so in
 * the top bar, and start again on the next action, with no reload. A slow load that still moves is
 * never cut off.
 *
 *   1. detect-worker.js held, Detect = 2: fails; no longer held, "Detect current frame" works
 *   2. calib-worker.js held, Calib = 1: fails; no longer held, a calibration request is answered
 *   3. opencv.js stops after its first megabytes, Detect = 1: fails, and says where it stopped
 *   4. opencv.js comes in pieces, 50 s apart (over 8 minutes in all), Detect = 3: ready
 *   5. detect-worker.js and calib-worker.js held while the page opens: fails; then both start
 *   6. nothing of sba-solver-wasm answers: Compute extrinsics, which does not use it, works
 *   7. bundle adjustment with "all 9 parameters", which loads it on first use: fails at each of its
 *      three files in turn when that one is never answered; slow, it is not cut off; then it runs
 *
 * The page's clock is Playwright's: minutes pass in the page at once, and nothing here waits them
 * out. The files come from `python3 server.py` (or BASE) through a proxy (session-helpers.mjs) that holds
 * an answer back or passes it on piece by piece, so the browser sees real connections that stall.
 *
 * Run from the repo root: node tests/e2e/workers-server-stalls.mjs   (exit 0 = pass)
 * Env: BASE, HEADFUL=1, VERBOSE=1 (echo page console).
 */
import { chromium } from 'playwright';
import { serve, stallingProxy, reporter, banner, press, openSample, detect, intrinsics } from './session-helpers.mjs';

const LIMIT_S = 300;   // simulated seconds after which a start that heard nothing must have given up

const { base, stop } = await serve();
const proxy = await stallingProxy(base);
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const r = reporter();
try {
    const open = async () => {
        const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
        if (process.env.VERBOSE) page.on('console', (m) => console.log(`   [${m.type()}] ${m.text()}`));
        await page.clock.install();
        // 4 workers of each kind on any machine: a count the pool already has restarts nothing, and the counts set below are 1 to 3
        await page.addInitScript(() => Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 6 }));
        await page.goto(`${proxy.base}/index.html`, { waitUntil: 'load' });
        return page;
    };
    const ready = (page) => page.waitForFunction(() => document.getElementById('workerStatus').classList.contains('ok'), null, { timeout: 120000 });
    const now = (page) => page.evaluate(() => {
        const c = window.__calibrat3.controllers, s = document.getElementById('workerStatus');
        return {
            status: s.textContent, failed: s.classList.contains('err'), ok: s.classList.contains('ok'), why: s.title,
            detect: c.pool.workers.length, calib: c.calib.workers.length,
            locked: ['detectionWorkers', 'calibrationWorkers'].filter(id => document.getElementById(id).disabled),
        };
    });
    const setWorkers = async (page, id, n) => { await page.fill(`#${id}`, String(n)); await page.$eval(`#${id}`, (e) => e.blur()); };
    /** Let real time pass too, so that what the workers sent has reached the page. */
    const real = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const pass = async (page, seconds) => { await real(1000); await page.clock.runFor(seconds * 1000); await real(200); };
    const gaveUp = (s, pool) => s.failed && s.locked.length === 0 && s[pool] === 0;
    const detectCurrent = async (page) => {
        await page.click('#detectCurrentBtn');
        await page.waitForFunction(() => { const t = document.getElementById('detectCurrentResult').textContent; return t && t !== 'detecting…'; }, null, { timeout: 60000 });
        return page.textContent('#detectCurrentResult');
    };
    const ping = (page) => page.evaluate(() => window.__calibrat3.controllers.calib.request('ping', {}).then(() => 'answered', e => `error: ${e.message}`));

    await r.scenario('1. detect-worker.js held', async () => {
        const page = await open();
        await ready(page);
        const auto = await now(page);
        r.check(auto.detect === 4 && auto.calib === 4, 'the page opens with 4 workers of each kind: every count set below restarts a pool', auto);
        await page.click('#loadSampleBtn');
        await page.waitForSelector('#detectCurrentBtn:not([disabled])', { timeout: 60000 });
        proxy.hold('detect-worker.js');
        await setWorkers(page, 'detectionWorkers', 2);
        await pass(page, 20);
        let s = await now(page);
        r.check(!s.failed && s.locked.includes('detectionWorkers'), '1. after 20 s without an answer the workers are still awaited', s);
        await pass(page, LIMIT_S);
        s = await now(page);
        r.check(gaveUp(s, 'detect'), `1. detect-worker.js never answered: after ${LIMIT_S} s the start has failed, its workers are gone and the count can be set`, s);
        r.check(/no answer/.test(s.status) && /detect-worker\.js/.test(s.why), '1. the top bar says that nothing answered, and for which file', s);
        proxy.free('detect-worker.js');
        if (!s.failed) return page.close();
        const det = await detectCurrent(page);
        s = await now(page);
        r.check(/markers \/ \d+ corners/.test(det) && s.ok && s.detect === 2, '1. once it answers again, "Detect current frame" starts the 2 workers and detects', { det, s });
        await page.close();
    });

    await r.scenario('2. calib-worker.js held', async () => {
        const page = await open();
        await ready(page);
        proxy.hold('calib-worker.js');
        await setWorkers(page, 'calibrationWorkers', 1);
        await pass(page, LIMIT_S);
        let s = await now(page);
        r.check(gaveUp(s, 'calib') && /no answer/.test(s.status), `2. calib-worker.js never answered: the same for the calibration workers`, s);
        proxy.free('calib-worker.js');
        if (!s.failed) return page.close();
        const answer = await ping(page);
        s = await now(page);
        r.check(answer === 'answered' && s.ok && s.calib === 1, '2. once it answers again, a calibration request starts the worker and is answered', { answer, s });
        await page.close();
    });

    await r.scenario('3. opencv.js stops on the way', async () => {
        const page = await open();
        await ready(page);
        proxy.hold('opencv.js', 3);
        await setWorkers(page, 'detectionWorkers', 1);
        await pass(page, LIMIT_S);
        const s = await now(page), said = await banner(page);
        r.check(gaveUp(s, 'detect') && /opencv\.js/.test(s.why), '3. opencv.js stopped after 3 MB: the start has failed and names it', { s, said });
        proxy.free('opencv.js');
        await page.close();
    });

    await r.scenario('4. opencv.js comes slowly', async () => {
        const page = await open();
        await ready(page);
        proxy.hold('opencv.js', 1);
        await setWorkers(page, 'detectionWorkers', 3);
        for (let i = 0; i < 10; i++) { await pass(page, 50); proxy.another('opencv.js'); }
        const s = await now(page);
        r.check(!s.failed, '4. opencv.js in pieces 50 s apart: after 500 s the start has not been given up', s);
        proxy.free('opencv.js');
        await ready(page);
        r.check((await now(page)).detect === 3, '4. and it ends with 3 workers ready', await now(page));
        await page.close();
    });

    await r.scenario('5. held while the page opens', async () => {
        proxy.hold('detect-worker.js');
        proxy.hold('calib-worker.js');
        const page = await open();
        await pass(page, LIMIT_S);
        let s = await now(page);
        r.check(gaveUp(s, 'detect') && gaveUp(s, 'calib'), '5. neither answers when the page opens: both have failed and both counts can be set', s);
        proxy.free('detect-worker.js');
        proxy.free('calib-worker.js');
        if (!s.failed) return page.close();
        await setWorkers(page, 'detectionWorkers', 1);
        await setWorkers(page, 'calibrationWorkers', 1);
        await ready(page);
        s = await now(page);
        r.check(s.detect === 1 && s.calib === 1, '5. once they answer, a count starts each', s);
        await page.close();
    });

    const SOLVER = ['wrapper.js', 'sba_solver_wasm.js', 'sba_solver_wasm_bg.wasm'];
    await r.scenario('6-7. the bundle adjustment solver', async () => {
        const page = await open();
        await ready(page);
        await openSample(page);
        await detect(page);
        await intrinsics(page);
        for (const f of SOLVER) proxy.hold(f);
        await press(page, '#computeExtrinsicsBtn');
        const extrinsics = await page.waitForFunction(() => window.__calibrat3.state.reproj !== null, null, { timeout: 60000 }).then(() => true, () => false);
        r.check(extrinsics, '6. sba-solver-wasm held: Compute extrinsics works all the same');
        for (const f of SOLVER) proxy.free(f);
        await page.waitForSelector('#runSbaBtn:not([disabled])', { state: 'attached', timeout: 60000 });

        await setWorkers(page, 'calibrationWorkers', 1);   // a worker that has loaded no solver
        await page.waitForFunction(() => window.__calibrat3.controllers.calib.workers.length === 1 && !document.getElementById('calibrationWorkers').disabled, null, { timeout: 60000 });
        await page.evaluate(() => { document.getElementById('sbaIntrModel').value = 'wasm'; });
        const sba = () => page.evaluate(() => ({ running: document.getElementById('runSbaBtn').disabled, pending: window.__calibrat3.controllers.calib.pending.size, result: !!window.__calibrat3.state.sbaResult, summary: document.getElementById('sbaSummary').textContent, workers: window.__calibrat3.controllers.calib.workers.length, banner: document.getElementById('errorMsg').textContent }));
        for (const f of SOLVER) {
            proxy.hold(f);
            await press(page, '#runSbaBtn');
            await pass(page, 20);
            let s = await sba();
            r.check(s.running, `7. ${f} held: after 20 s it is still awaited`, s);
            await pass(page, 60);
            s = await sba();
            r.check(!s.running && s.pending === 0 && s.workers === 1 && s.banner.includes(`no answer for 60 s (waiting for ${f})`), `7. ${f} never answered: after 80 s bundle adjustment has failed, says so, and can be run again`, s);
            if (s.running) return page.close();
            proxy.forget(f);
        }
        proxy.hold('sba_solver_wasm_bg.wasm', 1, 100000);
        await press(page, '#runSbaBtn');
        for (let i = 0; i < 6; i++) { await pass(page, 50); proxy.another('sba_solver_wasm_bg.wasm'); }
        let s = await sba();
        r.check(s.running && s.pending === 1, '7. the solver in pieces 50 s apart: after 300 s it has not been given up', s);
        proxy.free('sba_solver_wasm_bg.wasm');
        await page.waitForFunction(() => !document.getElementById('runSbaBtn').disabled, null, { timeout: 120000 });
        s = await sba();
        r.check(s.result || /^No improvement/.test(s.summary), '7. and then bundle adjustment runs to its end', s);
        await page.close();
    });
} finally {
    await browser.close();
    proxy.stop();
    stop();
}
r.finish();
