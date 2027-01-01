/**
 * tests/e2e/overlapping-session-opens.mjs — sessions asked for while another is still opening:
 * the last one asked for is the one open, alone, and a saved session waits for the one before it.
 *
 * An open finds its files (a folder scan, the sample's board.toml) and then opens its videos; on a
 * slow share or server each takes a while. Two that overlapped both added their videos to the same
 * list: a double click on "Load sample session" opened 8 views. And a saved session waited only
 * for the second part: chosen during the first, it was applied to the old videos, reported as
 * restored, and wiped when the open went on.
 *
 * The slow part is the server's answer for the sample's board.toml (finding the files) or for one
 * of its videos (opening them), held until the test lets it go. Folders go through the
 * <input webkitdirectory>, except in the last scenario, which stubs the browser's folder picker.
 *
 * Run: node tests/e2e/overlapping-session-opens.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { serve, reporter, openApp, openSample, opened, quiet, slow, folders, pickFolder, pickSessionFile, sessionJson, screenOf, differences, detect, waitLog, waitBanner, banner, logText, BOARD_30MM, SAMPLE_VIEWS } from './session-helpers.mjs';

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
    const twin = disk.make('other_day', SAMPLE_VIEWS, BOARD_30MM);   // same camera names and sizes, another recording
    const none = disk.make('no_videos', [], BOARD_30MM);

    // What a page shows that opened only the one or the other, and a saved session of the sample.
    const alone = {};
    for (const [name, open] of [['sample', (p) => p.click('#loadSampleBtn')], ['two', (p) => pickFolder(p, two)], ['twin', (p) => pickFolder(p, twin)]]) {
        const page = await openApp(browser, base);
        await open(page);
        await opened(page);
        await quiet(page);
        alone[name] = { views: await views(page), screen: await screenOf(page) };
        if (name === 'sample') {
            await detect(page);
            alone.file = await sessionJson(page);
            alone.file.exclusions.intrinsics = [alone.file.sampledFrames[2]];
        }
        await page.close();
    }
    const saved = JSON.stringify(alone.file);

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

    // ---- a saved session and an open
    for (const [part, url] of [['its files are being found', BOARD], ['its videos are being opened', VIDEO]]) {
        const what = `a saved session chosen while the sample session opens (${part})`;
        await t.scenario(what, async () => {
            const page = await openApp(browser, base);
            await openSample(page);
            const held = await slow(page, url);
            await page.click('#loadSampleBtn');
            await held.asked;
            await pickSessionFile(page, saved);
            await page.waitForTimeout(500);   // time enough to apply it too early
            t.check(!(await logText(page)).includes('Restored session'), `${what}: it waits`);
            held.open();
            await waitLog(page, 'Restored session');
            await opened(page, 2);
            await quiet(page);
            t.check(JSON.stringify(await sessionJson(page)) === saved, `${what}: the app holds what the file holds (${alone.file.detections.frames.length} frames)`, `${(await sessionJson(page)).detections?.frames.length ?? 0} frames`);
            const { stages, detections } = await screenOf(page);
            t.check(/restored/.test(stages[1]) && /sampled/.test(detections), `${what}: the screen shows it`, `stage 2 "${stages[1]}", "${detections}"`);
            await page.close();
        });
    }
    await t.scenario('a folder opened after a saved session was chosen', async () => {
        const what = 'a folder opened after a saved session was chosen, which still waited';
        const page = await openApp(browser, base);
        const held = await slow(page, VIDEO);
        await page.click('#loadSampleBtn');
        await held.asked;
        await pickSessionFile(page, saved);   // for the sample; the folder's videos have the same names and sizes
        await pickFolder(page, twin);
        await opened(page);
        held.open();
        await only(page, what, alone.twin);
        t.check((await sessionJson(page)).detections === null, `${what}: does not get that file's detections`);
        t.check((await logText(page)).includes('Saved session "saved.calibrat3.json" is not opened'), `${what}: the log says the file was not loaded`);
        await page.close();
    });
    await t.scenario('a saved session chosen with no videos open', async () => {
        const what = 'a saved session chosen with no videos open, its folder picked when asked';
        const page = await openApp(browser, base, { init: () => {
            window.showDirectoryPicker = async () => {
                const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('sample_session', { create: true });
                for (const name of ['back.mp4', 'mid.mp4', 'side.mp4', 'top.mp4', 'board.toml']) {
                    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
                    await w.write(await (await fetch(`sample_session/${name}`)).blob()); await w.close();
                }
                return dir;
            };
        } });
        await pickSessionFile(page, saved);
        await waitLog(page, 'Restored session');
        await quiet(page);
        t.check(JSON.stringify((await sessionJson(page)).detections) === JSON.stringify(alone.file.detections), `${what}: the app holds the file's detections`);
        t.check(await views(page) === alone.sample.views && !await banner(page), `${what}: its videos are open`, `${await views(page)}, banner ${await banner(page)}`);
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
