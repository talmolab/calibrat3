/**
 * tests/e2e/sample-session-stalls.mjs — "Load sample session" from a server that accepts the
 * connection and then sends nothing (a stalled VPN, a sleeping laptop that serves the app): after a
 * minute of silence the app says what it could not read, and the next try works, with no reload. A
 * slow server that still sends is never given up.
 *
 *   1. board.toml held: the open fails; then it opens
 *   2. the four videos held: the same
 *   3. one video stops on the way: the session opens without that camera, and says so
 *   4. the videos come in pieces, 50 s apart: the session opens
 *   5. one video's first frame held: the session opens with that view blank, and says so; batch
 *      detection says why it has no images of it; once it answers, the next step shows it and
 *      detection works
 *   6. a video held during playback: playback stops and says why; then it plays again
 *   7. Cancel of a batch detection while a video is held, while a seek before it waits for that
 *      video, and while a folder's file (on a network drive) does not come: at once, and the next
 *      batch detection works. And Cancel while Auto still looks for the board in a video that does
 *      not come: nothing of that run is kept
 *
 * The page's clock is Playwright's (the minutes are not waited out), the connections are real ones
 * that stall, through the proxy of session-helpers.mjs.
 *
 * Run from the repo root: node tests/e2e/sample-session-stalls.mjs   (exit 0 = pass)
 * Env: BASE, HEADFUL=1, VERBOSE=1 (echo page console).
 */
import { chromium } from 'playwright';
import { serve, stallingProxy, reporter, banner, logText, SAMPLE_VIEWS } from './session-helpers.mjs';

const VIDEOS = SAMPLE_VIEWS.map(v => `${v}.mp4`), SILENT = 'the server sent nothing for 60 s';
const { base, stop } = await serve();
const proxy = await stallingProxy(base);
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const r = reporter();
try {
    const open = async () => {
        const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
        if (process.env.VERBOSE) page.on('console', (m) => console.log(`   [${m.type()}] ${m.text()}`));
        page.broken = [];
        page.on('pageerror', (e) => page.broken.push(e.message));
        await page.clock.install();
        await page.goto(`${proxy.base}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => document.getElementById('workerStatus').classList.contains('ok'), null, { timeout: 120000 });
        return page;
    };
    const real = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Seconds pass in the page; real time around them, for what the server and the decoders do. */
    const pass = async (page, seconds) => { await real(1000); await page.clock.runFor(seconds * 1000); await real(300); };
    const now = async (page) => ({
        banner: await banner(page),
        ...await page.evaluate(() => {
            const s = window.__calibrat3.state;
            return { stage1: document.getElementById('stage1Status').textContent, views: s.views.map(v => v.name), blank: s.views.filter(v => !v.lastBitmap).map(v => v.name), frame: s.currentFrame, playing: s.isPlaying, usable: !document.getElementById('detectCurrentBtn').disabled };
        }),
    });
    const load = (page) => page.click('#loadSampleBtn');
    const whole = (s) => s.views.length === 4 && s.blank.length === 0 && s.usable;
    /** Ask for the session again, the server answering: it opens, all of it. */
    const opens = async (page) => {
        await load(page);
        await page.waitForFunction(() => window.__calibrat3.state.views.length === 4 && !document.getElementById('detectCurrentBtn').disabled, null, { timeout: 30000 }).catch(() => {});
        return now(page);
    };
    /** Load with `files` held; after 20 s it is still waiting, after 66 s not. */
    const stalled = async (page, n, what) => {
        await load(page);
        await pass(page, 20);
        let s = await now(page);
        r.check(s.banner === null && !s.usable, `${n}. ${what}: after 20 s it is still awaited`, s);
        await pass(page, 45);
        return now(page);
    };
    const end = async (page, n) => { r.check(page.broken.length === 0, `${n}. no error went unhandled`, page.broken); for (const f of ['board.toml', ...VIDEOS]) proxy.free(f); await page.close(); };

    await r.scenario('1. board.toml held', async () => {
        const page = await open();
        proxy.hold('board.toml');
        let s = await stalled(page, 1, 'board.toml never answered');
        r.check(s.banner === `Sample session failed: sample_session/board.toml: ${SILENT}`, '1. then the open fails and says why', s);
        proxy.forget('board.toml');
        if (s.banner) { s = await opens(page); r.check(whole(s), '1. the next try opens the session', s); }
        await end(page, 1);
    });

    await r.scenario('2. the videos held', async () => {
        const page = await open();
        for (const f of VIDEOS) proxy.hold(f);
        let s = await stalled(page, 2, 'no video ever answered');
        r.check(s.banner === `No video could be opened: back, mid, side, top (${SILENT}).` && s.stage1 === 'Failed', '2. then the open fails and says why', s);
        for (const f of VIDEOS) proxy.forget(f);
        if (s.banner) { s = await opens(page); r.check(whole(s), '2. the next try opens the session', s); }
        await end(page, 2);
    });

    await r.scenario('3. one video stops on the way', async () => {
        const page = await open();
        proxy.hold('top.mp4', 1, 100000);
        let s = await stalled(page, 3, 'top.mp4 stopped after 100 kB');
        r.check(s.views.join() === 'back,mid,side' && s.usable && s.banner?.includes(`top (${SILENT})`), '3. then the session opens without that camera, and says so', s);
        proxy.forget('top.mp4');
        if (s.usable) { s = await opens(page); r.check(whole(s), '3. the next try opens all four', s); }
        await end(page, 3);
    });

    await r.scenario('4. the videos come slowly', async () => {
        const page = await open();
        for (const f of VIDEOS) proxy.hold(f, 1, 60000);
        await load(page);
        for (let i = 0; i < 6; i++) { await pass(page, 50); for (const f of VIDEOS) proxy.another(f); }
        let s = await now(page);
        r.check(s.banner === null && s.stage1 === 'Loading…', '4. pieces 50 s apart: after 300 s nothing has been given up', s);
        for (const f of VIDEOS) proxy.free(f);
        await page.waitForSelector('#detectCurrentBtn:not([disabled])', { timeout: 30000 }).catch(() => {});
        s = await now(page);
        r.check(whole(s), '4. and the session opens', s);
        await end(page, 4);
    });

    await r.scenario('5. the first frame of one video held', async () => {
        const page = await open();
        proxy.hold('top.mp4', 0, 1, 2);   // its HEAD and its index come, the frames do not
        let s = await stalled(page, 5, 'the frames of top.mp4 never came');
        r.check(s.views.length === 4 && s.usable && s.blank.join() === 'top' && s.banner?.startsWith(`Frame 0 could not be read: top (${SILENT})`), '5. then the session is open, that view blank, and says so', s);
        if (s.usable) {
            await page.click('#runDetectionBtn');
            await pass(page, 65);
            await page.waitForFunction(() => !window.__calibrat3.state.detectionRunning && !document.getElementById('detectCurrentBtn').disabled, null, { timeout: 30000 }).catch(() => {});
            const status = await page.textContent('#stage2Status'), log = await logText(page);
            r.check(/21 images not read \(top 21\)/.test(status) && log.includes(`the video could not be read there (top: ${SILENT})`), '5. batch detection with it still silent: says that top was not read, and why', { status, log: log.split('\n').slice(-6) });
        }
        proxy.forget('top.mp4');
        if (s.usable) {
            await page.click('#nextFrameBtn');
            await page.waitForFunction(() => window.__calibrat3.state.views.every(v => v.lastBitmap), null, { timeout: 30000 }).catch(() => {});
            s = await now(page);
            r.check(whole(s) && s.frame === 1, '5. the next frame shows all four', s);
            await page.click('#detectCurrentBtn');
            await page.waitForFunction(() => /top: \d+ markers/.test(document.getElementById('detectCurrentResult').textContent), null, { timeout: 30000 }).catch(() => {});
            const text = await page.textContent('#detectCurrentResult');
            r.check(/top: \d+ markers/.test(text), '5. and "Detect current frame" detects in all four', text);
        }
        await end(page, 5);
    });

    await r.scenario('6. a video held during playback', async () => {
        const page = await open();
        await opens(page);
        // A video longer than the sample's is read on as it plays; here the app forgets what it has of this one.
        await page.evaluate(() => { const d = window.__calibrat3.state.views[3].decoder; d._gopBuf = null; d._stream = null; for (const b of d.cache.values()) b.close(); d.cache.clear(); });
        proxy.hold('top.mp4');
        await page.click('#playBtn');
        await pass(page, 65);
        let s = await now(page);
        r.check(!s.playing && /^Frame \d+ could not be read: top \(/.test(s.banner || ''), '6. playback stops, and says why', s);
        proxy.forget('top.mp4');
        if (!s.playing) {
            await page.click('#playBtn');
            await page.waitForFunction((f) => window.__calibrat3.state.currentFrame > f + 3 && window.__calibrat3.state.views.every(v => v.lastBitmap), s.frame, { timeout: 30000 }).catch(() => {});
            const t = await now(page);
            r.check(t.playing && t.frame > s.frame + 3 && t.blank.length === 0, '6. then it plays on', t);
        }
        await end(page, 6);
    });

    await r.scenario('7. Cancel during a stall', async () => {
        const page = await open();
        await opens(page);
        /** The app forgets what it has of top.mp4, as of a video too long to keep. */
        const forgetTop = () => page.evaluate(() => { const d = window.__calibrat3.state.views[3].decoder; d._gopBuf = null; d._stream = null; for (const b of d.cache.values()) b.close(); d.cache.clear(); });
        const batch = () => page.evaluate(() => ({ running: window.__calibrat3.state.detectionRunning, progress: document.getElementById('detectionProgress').textContent.replace(/\s+/g, ' ').trim(), usable: !document.getElementById('runDetectionBtn').disabled, status: document.getElementById('stage2Status').textContent }));
        /** A batch detection that gets nowhere with top.mp4, cancelled after 10 s; then, the video there again, one that works. */
        const cancelled = async (what, answer) => {
            await page.click('#runDetectionBtn');
            await pass(page, 10);
            let s = await batch();
            r.check(s.running, `7. ${what}: after 10 s batch detection is still running`, s);
            await page.click('#cancelDetectionBtn');
            await real(1000);   // none of it on the page's clock but what passes by itself
            s = await batch();
            r.check(!s.running && s.usable && /Cancelled/.test(s.progress), `7. ${what}: Cancel ends it at once`, s);
            await answer();
            if (s.running) return false;
            await page.click('#runDetectionBtn');
            await page.waitForFunction(() => !window.__calibrat3.state.detectionRunning && /^21 frames good in all views/.test(document.getElementById('stage2Status').textContent), null, { timeout: 30000 }).catch(() => {});
            s = await batch();
            r.check(/^21 frames good in all views \(21 sampled\)$/.test(s.status), `7. ${what}: the next batch detection reads every image`, s);
            return true;
        };
        await forgetTop();
        proxy.hold('top.mp4');
        if (!await cancelled('the video held', () => proxy.forget('top.mp4'))) return end(page, 7);

        await forgetTop();
        proxy.hold('top.mp4');
        await page.click('#nextFrameBtn');
        if (!await cancelled('a seek waiting for the video', async () => { proxy.free('top.mp4'); await real(500); })) return end(page, 7);

        await forgetTop();
        await page.evaluate(async () => {
            const d = window.__calibrat3.state.views[3].decoder, url = d.url;
            const file = await (await fetch(url)).blob();
            d.url = null;
            d.file = { slice: () => ({ arrayBuffer: () => new Promise(() => {}) }) };
            window.__driveBack = () => { d.file = file; };
        });
        if (!await cancelled('a file on a drive that does not answer', () => page.evaluate(() => window.__driveBack()))) return end(page, 7);

        await forgetTop();
        await page.evaluate(() => {
            const d = window.__calibrat3.state.views[3].decoder, file = d.file, late = [];
            d.file = { slice: (a, b) => ({ arrayBuffer: () => new Promise((resolve) => late.push(() => resolve(file.slice(a, b).arrayBuffer()))) }) };
            window.__driveBack = () => { d.file = file; for (const answer of late) answer(); };
        });
        const before = (await batch()).status;
        await page.selectOption('#boardPreset', 'auto');
        await page.click('#runDetectionBtn');
        await pass(page, 10);
        const controls = () => page.evaluate(() => ({ cancel: document.getElementById('cancelDetectionBtn').style.display !== 'none', locked: document.getElementById('detectionWorkers').disabled, preset: document.getElementById('boardPreset').value, status: document.getElementById('stage2Status').textContent }));
        let c = await controls();
        r.check(c.cancel && c.locked, '7. Auto waiting for a video: Cancel is there', c);
        if (!c.cancel) return end(page, 7);
        await page.click('#cancelDetectionBtn');
        await real(500);
        c = await controls();
        r.check(!c.cancel && !c.locked && c.preset === 'auto' && c.status === before, '7. Auto waiting for a video: Cancel ends it at once, and the last results stay', c);
        await page.evaluate(() => window.__driveBack());   // what it waited for comes after all
        await pass(page, 2);
        c = { ...await controls(), banner: await banner(page) };
        r.check(!c.cancel && c.preset === 'auto' && c.status === before && c.banner === null, '7. Auto waiting for a video: what comes after the Cancel changes nothing', c);
        await page.selectOption('#boardPreset', 'custom');
        await page.click('#runDetectionBtn');
        await page.waitForFunction(() => window.__calibrat3.state.detectionRunning, null, { timeout: 30000, polling: 20 }).catch(() => {});
        await page.waitForFunction(() => !window.__calibrat3.state.detectionRunning, null, { timeout: 30000 }).catch(() => {});
        const s = await batch();
        r.check(/^21 frames good in all views \(21 sampled\)$/.test(s.status), '7. Auto waiting for a video: the next batch detection reads every image', s);
        await end(page, 7);
    });
} finally {
    await browser.close();
    proxy.stop();
    stop();
}
r.finish();
