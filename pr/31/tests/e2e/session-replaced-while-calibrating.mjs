/**
 * tests/e2e/session-replaced-while-calibrating.mjs — a calibration step that is still running when
 * another session is opened or loaded writes nothing into it.
 *
 * Each step (Compute intrinsics, Compute extrinsics, bundle adjustment, Revert) runs for seconds to
 * minutes in the calibration workers, with the buttons that open and load sessions enabled, and
 * used to write its result to whatever session was open when it ended: a saved session loaded
 * during Compute intrinsics kept the file's board and lost its cameras, with no message.
 *
 * For every request a step waits for, the worker's real answer is held back until the other session
 * is in, so it always arrives too late, however fast the computer is. The other session is a saved
 * file with another calibration (30 mm squares, focal lengths x 1.25, cameras moved 50 mm) or the
 * sample session opened again. Then what Save session writes must be that session's, unchanged,
 * and the screen (stage statuses, sections, progress bars, buttons, board form, tables, TOML
 * preview) the one a page shows that opened or loaded it with nothing running; the log says the
 * step's result was dropped; the new session calibrates.
 *
 * Controls: a file the app refuses and a folder without videos replace nothing, so the running
 * step must end as usual.
 *
 * Run: node tests/e2e/session-replaced-while-calibrating.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { serve, reporter, openApp, openSample, quiet, press, detect, intrinsics, extrinsics, bundleAdjustment, sessionJson, screenOf, differences, pickSessionFile, pickFolder, folders, waitLog, waitBanner, banner, logText } from './session-helpers.mjs';

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const disk = folders();

// What a step waits for, in the order it asks: [the step, its button, the worker request held back, what must be done before]
const WAITS = [
    ['Compute intrinsics', '#computeIntrinsicsBtn', 'intrinsics', []],
    ['Compute extrinsics', '#computeExtrinsicsBtn', 'extrinsics', []],
    ['Compute extrinsics', '#computeExtrinsicsBtn', 'reprojection', []],
    ['Bundle adjustment', '#runSbaBtn', 'sba', [extrinsics]],
    ['Bundle adjustment', '#runSbaBtn', 'reprojection', [extrinsics]],
    ['Bundle adjustment', '#runSbaBtn', 'reprojectFrames', [extrinsics]],
    ['Revert', '#revertSbaBtn', 'reprojection', [extrinsics, bundleAdjustment]],
];

/** From now on the workers' answers to `type` requests reach the app only after release(page). Resolves when one has been asked for. */
const hold = (page, type) => page.evaluate((type) => {
    const calib = window.__calibrat3.controllers.calib, request = calib.request;
    const h = window.__held = {};
    const released = new Promise((resolve) => { h.release = () => { calib.request = request; resolve(); }; });
    h.asked = new Promise((resolve) => {
        calib.request = function (t, ...rest) {
            const answer = request.call(this, t, ...rest);
            if (t !== type) return answer;
            resolve();
            return answer.then(async (v) => { await released; return v; }, async (e) => { await released; throw e; });
        };
    });
}, type);
const asked = (page) => page.evaluate(() => window.__held.asked);
/** The answers arrive; wait until the step has done whatever it does with them. */
const release = async (page) => { await page.evaluate(() => window.__held.release()); await quiet(page); };

/** Another calibration of the same videos. */
function otherCalibration(mine) {
    const s = JSON.parse(JSON.stringify(mine));
    s.board = { ...s.board, squareLength: 30, markerLength: 23.4375 };
    for (const r of s.intrinsics) { r.fx *= 1.25; r.fy *= 1.25; r.K[0][0] *= 1.25; r.K[1][1] *= 1.25; }
    for (const e of s.extrinsics) e.tvec = [e.tvec[0] + 50, e.tvec[1], e.tvec[2]];
    return s;
}
const fx = (s) => s.intrinsics.map(r => (r ? r.fx.toFixed(1) : '-')).join(' / ') || 'none';

try {
    // The sample session's own calibration, and what a page shows that only opened it, or only loaded the other one.
    const first = await openApp(browser, base);
    await openSample(first);
    await quiet(first);
    const opening = { json: await sessionJson(first), screen: await screenOf(first) };
    await detect(first);
    await intrinsics(first);
    await extrinsics(first);
    const mine = await sessionJson(first), other = otherCalibration(mine);
    await first.close();
    const alone = await openApp(browser, base);
    await openSample(alone);
    await pickSessionFile(alone, other);
    await waitLog(alone, 'Restored session');
    await quiet(alone);
    const loading = { json: await sessionJson(alone), screen: await screenOf(alone) };
    await alone.close();
    t.check(JSON.stringify(loading.json) === JSON.stringify(other), 'setup: the other session loads as it was saved');

    for (const [name, button, request, before] of WAITS) {
        for (const how of ['loaded', 'opened']) {
            const what = `${name}, waiting for "${request}", when another session is ${how}`;
            await t.scenario(what, async () => {
                const page = await openApp(browser, base);
                await openSample(page);
                await pickSessionFile(page, mine);
                await waitLog(page, 'Restored session');
                for (const step of before) await step(page);
                await hold(page, request);
                await press(page, button);
                await asked(page);
                if (how === 'loaded') { await pickSessionFile(page, other, 'other.calibrat3.json'); await waitLog(page, 'Restored session', 2); }
                else await openSample(page, 2);
                await release(page);
                const want = how === 'loaded' ? loading : opening, got = await sessionJson(page);
                t.check(JSON.stringify(got) === JSON.stringify(want.json), `${what}: its calibration is kept (fx ${fx(want.json)})`,
                    `fx ${fx(got)}, board ${got.board.squareLength} mm, ${got.extrinsics.filter(Boolean).length} extrinsics, bundle adjustment ${got.sba ? 'yes' : 'no'}`);
                const differ = differences(await screenOf(page), want.screen);
                t.check(!differ, `${what}: the screen is that session's`, differ);
                t.check((await logText(page)).includes(`${name} was still running when another session was opened or loaded: its result is dropped`), `${what}: the log says the result was dropped`);
                t.check(!page.errors.length && !await banner(page), `${what}: no error`, [...page.errors, await banner(page)]);
                if (how === 'opened' && request === 'intrinsics') {
                    await detect(page); await intrinsics(page); await extrinsics(page);
                    const again = await sessionJson(page);
                    t.check(fx(again) === fx(mine), `${what}: that session calibrates (fx ${fx(again)})`);
                }
                await page.close();
            });
        }
    }

    // ---- what replaces nothing stops nothing
    const noVideos = disk.make('no_videos', [], 'board_x = 8\n');
    for (const [what, replace] of [
        ['a file the app refuses', (page) => pickSessionFile(page, { ...other, intrinsics: 'none' })],
        ['a folder without videos', (page) => pickFolder(page, noVideos)],
    ]) {
        await t.scenario(`${what} during Compute intrinsics`, async () => {
            const page = await openApp(browser, base);
            await openSample(page);
            await detect(page);
            await hold(page, 'intrinsics');
            await press(page, '#computeIntrinsicsBtn');
            await asked(page);
            await replace(page);
            await waitBanner(page);
            await release(page);
            const got = await sessionJson(page);
            t.check(fx(got) === fx(mine), `${what} during Compute intrinsics: the step ends as usual (fx ${fx(got)})`, `fx ${fx(got)}, stage 3 "${(await screenOf(page)).stages[2]}"`);
            await page.close();
        });
    }
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
    disk.remove();
}
t.finish();
