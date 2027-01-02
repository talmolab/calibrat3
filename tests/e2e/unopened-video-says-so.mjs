/**
 * tests/e2e/unopened-video-says-so.mjs — a session that opens without one of its cameras says so in
 * the error banner, with the camera and the reason, and its stage shows how many of them are open.
 *
 * The camera's row in stage 1 turned red and the log had the reason, and that was all: stage 2
 * unfolds next, and the calibration leaves the camera out. And a file without an MP4 index (cut
 * short by a crash, or not an MP4) was waited for forever: the session never opened, with no message.
 *
 * Run: node tests/e2e/unopened-video-says-so.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { serve, reporter, openApp, openSample, opened, pickFolder, folders, detect, sessionJson, banner, SAMPLE_VIEWS } from './session-helpers.mjs';

/** An MP4 whose header describes a 64 x 64 H.264 track, and which ends there (ffmpeg -movflags frag_keyframe+empty_moov, cut before the first fragment). */
const NO_FRAMES = Buffer.from(
    'AAAAJGZ0eXBpc29tAAACAGlzb21pc282aXNvMmF2YzFtcDQxAAAC7G1vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAAAAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAA' +
    'AQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAHvdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB' +
    'AAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAABAAAAAQAAAAAABi21kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAKAAAAAAAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAA' +
    'AAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAATZtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAD2c3RibAAAAKpzdHNkAAAA' +
    'AAAAAAEAAACaYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAABAAEAASAAAAEgAAAAAAAAAARRMYXZjNjEuMy4xMDAgbGlieDI2NAAAAAAAAAAAAAAAABj//wAAADRhdmNDAfQACv/h' +
    'ABdn9AAKkZsohNgIgAAAAwCAAAAKB4kSywEABmjr48RIRP/4+AAAAAAQcGFzcAAAAAEAAAABAAAAEHN0dHMAAAAAAAAAAAAAABBzdHNjAAAAAAAAAAAAAAAUc3RzegAAAAAAAAAAAAAA' +
    'AAAAABBzdGNvAAAAAAAAAAAAAAAobXZleAAAACB0cmV4AAAAAAAAAAEAAAABAAAAAAAAAAAAAAAAAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAA' +
    'AAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2MS4xLjEwMA==', 'base64');

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const disk = folders();
const status = (page) => page.evaluate(() => document.getElementById('stage1Status').textContent);

/** Checks the banner: it names each of the `missing` cameras with its reason ({camera: part of the reason}), and no other camera. */
function checkBanner(text, missing, when) {
    for (const [view, why] of Object.entries(missing)) {
        const said = (text || '').split(`${view} (`)[1] || '';
        t.check(said && said.split(')')[0].includes(why), `${when}: the banner names ${view} and why`, text ?? 'no banner');
    }
    const open = SAMPLE_VIEWS.filter(v => !(v in missing) && (text || '').includes(`${v} (`));
    t.check(!open.length, `${when}: it names no camera that is open`, `${open.join(', ')}: ${text}`);
}

try {
    const page = await openApp(browser, base);
    await t.scenario('every video opens', async () => {
        await openSample(page);
        t.check(await banner(page) === null, 'every video opens: no banner', await banner(page));
        t.check(await status(page) === '4 views · 21 frames', 'every video opens: stage 1 says 4 views', await status(page));
    });

    await t.scenario('one video is not there', async () => {
        const url = '**/sample_session/back.mp4';
        await page.route(url, (route) => route.fulfill({ status: 404 }));
        await openSample(page, 2);
        checkBanner(await banner(page), { back: 'HTTP 404' }, 'one video is not there');
        t.check(await status(page) === '3 of 4 views · 21 frames', 'one video is not there: stage 1 says 3 of 4 views', await status(page));
        await detect(page);
        const s = await sessionJson(page);
        t.check(s.session.views.length === 3 && s.detections.frames.length === 21, 'one video is not there: the other three detect', { views: s.session.views.length, frames: s.detections.frames.length });
        await page.unroute(url);
    });

    await t.scenario('the next session has all its videos', async () => {
        await openSample(page, 3);
        t.check(await banner(page) === null, 'the next session has all its videos: the banner is gone', await banner(page));
    });

    await t.scenario('a camera that recorded nothing', async () => {
        const dir = disk.make('nothing-recorded', SAMPLE_VIEWS);
        writeFileSync(path.join(dir, 'mid.mp4'), NO_FRAMES);
        await pickFolder(page, dir);
        await opened(page, 4);
        checkBanner(await banner(page), { mid: 'No samples' }, 'a camera that recorded nothing');
        t.check(await status(page) === '3 of 4 views · 21 frames', 'a camera that recorded nothing: the others keep their 21 frames', await status(page));
    });

    await t.scenario('two damaged videos and a damaged board.toml', async () => {
        const dir = disk.make('damaged', SAMPLE_VIEWS, 'preset = "no-such-board"\n');
        writeFileSync(path.join(dir, 'side.mp4'), 'not a video');
        const whole = path.join(dir, 'top.mp4');
        writeFileSync(whole, readFileSync(whole).subarray(0, 200000));   // its index is at the end
        await pickFolder(page, dir);
        await opened(page, 5);
        const text = await banner(page);
        checkBanner(text, { side: 'no MP4 index', top: 'no MP4 index' }, 'two damaged videos');
        t.check(/board\.toml could not be read/.test(text || ''), 'two damaged videos and a damaged board.toml: the banner says both', text);
        console.log(`       the banner: ${text}`);
    });

    const unexpected = page.errors.filter(e => !/404|Failed to open (back|mid|side|top): /.test(e));
    t.check(!unexpected.length, 'no error but the videos that could not be opened', unexpected);
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    disk.remove();
    stop();
}
t.finish();
