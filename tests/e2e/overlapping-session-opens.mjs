/**
 * tests/e2e/overlapping-session-opens.mjs — sessions asked for while another is still opening:
 * the last one asked for is the one open, alone.
 *
 * An open finds its files (a folder scan, the sample's board.toml) and then opens its videos; on a
 * slow share or server each takes a while. Two that overlapped both added their videos to the same
 * list: a double click on "Load sample session" opened 8 views.
 *
 * The slow part is the server's answer for the sample's board.toml (finding the files) or for one
 * of its videos (opening them), held until the test lets it go.
 *
 * Run: node tests/e2e/overlapping-session-opens.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { serve, reporter, openApp, opened, quiet, slow, folders, pickFolder, screenOf, differences, waitBanner, banner, BOARD_30MM } from './session-helpers.mjs';

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const disk = folders();
const BOARD = '**/sample_session/board.toml', VIDEO = '**/sample_session/back.mp4';

const views = (page) => page.evaluate(() => window.__calibrat3.state.views.map(v => v.name).join());
/** Every view drew its first frame: the canvas is not blank. */
const drawn = (page) => page.evaluate(() => window.__calibrat3.state.views.every(v => v.ctx.getImageData(v.canvas.width >> 1, v.canvas.height >> 1, 1, 1).data[3] === 255));
/** `name` is the only session on the page: its views, its board, the screen of a page that only opened it. */
async function only(page, what, want) {
    await quiet(page);
    t.check(await views(page) === want.views, `${what}: its views are open, once (${want.views})`, await views(page));
    const differ = differences(await screenOf(page), want.screen);
    t.check(!differ, `${what}: the screen is that session's`, differ);
    t.check(await drawn(page), `${what}: its first frame is on screen`);
    t.check(!page.errors.length && !await banner(page), `${what}: no error`, [...page.errors, await banner(page)]);
}

try {
    const two = disk.make('two_cameras', ['left', 'right'], BOARD_30MM);
    const none = disk.make('no_videos', [], BOARD_30MM);

    // What a page shows that opened only the one or the other.
    const alone = {};
    for (const [name, open] of [['sample', (p) => p.click('#loadSampleBtn')], ['two', (p) => pickFolder(p, two)]]) {
        const page = await openApp(browser, base);
        await open(page);
        await opened(page);
        await quiet(page);
        alone[name] = { views: await views(page), screen: await screenOf(page) };
        await page.close();
    }

    // ---- two opens
    await t.scenario('a double click on Load sample session', async () => {
        const page = await openApp(browser, base);
        await page.dblclick('#loadSampleBtn');
        await opened(page);
        await only(page, 'a double click on Load sample session', alone.sample);
        await page.close();
    });
    for (const [part, url] of [['its files are being found', BOARD], ['its videos are being opened', VIDEO]]) {
        const what = `a folder opened after the sample session, while ${part}`;
        await t.scenario(what, async () => {
            const page = await openApp(browser, base);
            const held = await slow(page, url);
            await page.click('#loadSampleBtn');
            await held.asked;
            await pickFolder(page, two);
            await opened(page);   // does not wait for the slow one
            held.open();          // which now gets its answer
            await only(page, what, alone.two);
            await page.close();
        });
        const empty = `a folder without videos picked while ${part}`;
        await t.scenario(empty, async () => {
            const page = await openApp(browser, base);
            const held = await slow(page, url);
            await page.click('#loadSampleBtn');
            await held.asked;
            await pickFolder(page, none);
            await waitBanner(page);
            t.check(/No calibration videos found/.test(await banner(page)), `${empty}: the app says so`, await banner(page));
            held.open();
            await opened(page);
            await quiet(page);
            t.check(await views(page) === alone.sample.views, `${empty}: the sample session still opens`, await views(page));
            await page.close();
        });
    }
    await t.scenario('a session opened while a frame of the last one is being read', async () => {
        const page = await openApp(browser, base);
        await pickFolder(page, two);
        await opened(page);
        // The share stops answering in the middle of a seek, and answers again only after the next session is open.
        await page.evaluate(() => {
            const d = window.__calibrat3.state.views[0].decoder, read = d.readSampleRange;
            const h = window.__read = {};
            const answered = new Promise((resolve) => { h.answer = resolve; });
            h.asked = new Promise((resolve) => { d.readSampleRange = async function (...a) { resolve(); await answered; return read.apply(this, a); }; });
            d.close = ((close) => function () { close.call(this); h.closed = true; })(d.close);
            window.__calibrat3.controllers.video.seekToFrame(d.totalFrames - 1);
        });
        await page.evaluate(() => window.__read.asked);
        await page.click('#loadSampleBtn');
        await opened(page, 2);
        t.check(await page.evaluate(() => window.__read.closed), 'a session opened while a frame of the last one is being read: the last one is closed');
        await page.evaluate(() => window.__read.answer());
        await only(page, 'a session opened while a frame of the last one is being read', alone.sample);
        await page.close();
    });

} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
    disk.remove();
}
t.finish();
