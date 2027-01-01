/**
 * tests/e2e/failed-open-closes-session.mjs — opening a session closes the one before it, also when
 * none of the new one's videos opens: its results leave the screen and can't be saved as if they
 * were still there.
 *
 * The state was emptied as soon as an open began, and the screen only once its videos were open.
 * When none opened (a codec the browser lacks, a share or server that went away), the old
 * session's detections, calibration and TOML stayed on screen with Save session enabled, which
 * wrote a file with no views and no detections and reported it saved. The same held for as long
 * as an open took.
 *
 * The sample session is calibrated; then it is opened again with every video answering 404, or
 * with one video held back. The screen must be the one of a page where nothing else was ever
 * open. Then the videos are back, and the session opens and detects.
 *
 * Run: node tests/e2e/failed-open-closes-session.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { serve, reporter, openApp, openSample, opened, quiet, slow, detect, intrinsics, extrinsics, sessionJson, screenOf, differences, waitBanner, banner } from './session-helpers.mjs';

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const VIDEOS = '**/sample_session/*.mp4';
const gone = (page) => page.route(VIDEOS, (route) => route.fulfill({ status: 404 }));

async function failToOpen(page) {
    await gone(page);
    await page.click('#loadSampleBtn');
    await waitBanner(page);
    await page.evaluate(async () => { await window.__calibrat3.state.sessionLoading; });
    await quiet(page);
}
/** If Save session is offered, what it writes; else null. */
async function saveIfOffered(page) {
    if (await page.evaluate(() => document.getElementById('saveSessionBtn').disabled)) return null;
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.evaluate(() => document.getElementById('saveSessionBtn').click())]);
    const s = JSON.parse(readFileSync(await dl.path(), 'utf8'));
    return `a file with ${s.session.views.length} views and ${s.detections ? s.detections.frames.length : 0} frames of detections`;
}

try {
    const fresh = await openApp(browser, base);
    await failToOpen(fresh);
    const nothing = await screenOf(fresh);
    delete nothing.board;   // the board form still keeps the closed session's
    await fresh.close();
    t.check(!nothing.enabled.length && /Failed/.test(nothing.stages[0]), 'setup: a page where no video could be opened offers nothing', nothing);

    const page = await openApp(browser, base);
    await openSample(page);
    await detect(page);
    await intrinsics(page);
    await extrinsics(page);
    const before = await sessionJson(page);

    await t.scenario('a session none of whose videos opens', async () => {
        await failToOpen(page);
        t.check(/No video could be opened/.test(await banner(page)), 'none of the videos opens: the app says so', await banner(page));
        const wrote = await saveIfOffered(page);
        t.check(wrote === null, `none of the videos opens: Save session is off (the closed session had ${before.detections.frames.length} frames)`, `it wrote ${wrote}`);
        const differ = differences(await screenOf(page), nothing);
        t.check(!differ, 'none of the videos opens: the screen is that of a page where nothing else was open', differ);
    });

    await t.scenario('the videos are back', async () => {
        await page.unroute(VIDEOS);
        await openSample(page, 2);
        await detect(page);
        t.check(JSON.stringify((await sessionJson(page)).detections.frames.map(f => f.frame)) === JSON.stringify(before.detections.frames.map(f => f.frame)), 'the videos are back: the session opens and detects again');
    });

    await t.scenario('a session that is still opening', async () => {
        const held = await slow(page, '**/sample_session/back.mp4');
        await page.click('#loadSampleBtn');
        await held.asked;
        const wrote = await saveIfOffered(page);
        t.check(wrote === null, 'while the next session opens: Save session is off', `it wrote ${wrote}`);
        const s = await screenOf(page);
        t.check(!s.enabled.length && !s.shown.length, 'while the next session opens: nothing of the closed one is shown or can be clicked', { shown: s.shown, enabled: s.enabled });
        held.open();
        await opened(page, 3);
    });
    const unexpected = page.errors.filter(e => !/404|Failed to open (back|mid|side|top): HTTP 404/.test(e));
    t.check(!unexpected.length, 'no error but the videos\' 404', unexpected);
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
}
t.finish();
