/**
 * tests/e2e/session-replaced-while-detecting.mjs — a detection that is still running when another
 * session is opened or loaded writes nothing into it.
 *
 * Detection waits for the detect workers, and for the videos, several times: to identify the board
 * (Auto), to probe the board pattern, to configure, and for each frame. It used to go on with
 * whatever session was open when the answer came: "Detect current frame" drew the old session's
 * corners on the new one's frame, Auto set the new session's board form back to Custom, and a
 * batch gave the new session its frame counts and thumbnails, and hid a loaded calibration.
 *
 * As in session-replaced-while-calibrating.mjs, the workers' real answers are held back until the
 * other session is in: a saved file with another calibration, or a folder with the same camera
 * names whose board.toml says Auto, or which has none. Then what Save session writes and the
 * screen must be those of a page that only opened or loaded it, the thumbnails and the current
 * frame's corners none, and the new session must detect.
 *
 * Run: node tests/e2e/session-replaced-while-detecting.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import { serve, reporter, openApp, openSample, opened, quiet, press, hold, asked, release, otherCalibration, detect, intrinsics, extrinsics, sessionJson, screenOf, differences, pickSessionFile, pickFolder, folders, waitLog, banner, logText, SAMPLE_VIEWS } from './session-helpers.mjs';

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const disk = folders();

const choose = (id, value) => (page) => page.evaluate(([id, value]) => { const e = document.getElementById(id); e.value = value; e.dispatchEvent(new Event('change', { bubbles: true })); }, [id, value]);
const auto = choose('boardPreset', 'auto'), evenRows = choose('boardY', '10'), probePattern = choose('boardPattern', 'auto');
// What a detection waits for: [what, its button, the workers' answer held back, how the form is set before]
const WAITS = [
    ['Detect current frame', '#detectCurrentBtn', 'markers', [auto]],
    ['Detect current frame', '#detectCurrentBtn', 'configure', [evenRows, probePattern]],
    ['Detect current frame', '#detectCurrentBtn', 'detect', []],
    ['Batch detection', '#runDetectionBtn', 'markers', [auto]],
    ['Batch detection', '#runDetectionBtn', 'configure', []],
    ['Batch detection', '#runDetectionBtn', 'detect', []],
];
/** What no file holds: the thumbnails, the current frame's corners, and whether a detection still counts as running. */
const extras = (page) => page.evaluate(() => { const s = window.__calibrat3.state; return JSON.stringify({ thumbnails: s.thumbnails.size, live: !!s.liveDetection, text: document.getElementById('detectCurrentResult').textContent, running: s.detectionRunning, cancel: document.getElementById('cancelDetectionBtn').style.display !== 'none' }); });
const NOTHING = JSON.stringify({ thumbnails: 0, live: false, text: '', running: false, cancel: false });
const look = async (page) => ({ json: await sessionJson(page), screen: await screenOf(page) });

try {
    const autoBoard = disk.make('auto_board', SAMPLE_VIEWS, 'preset = "auto"\nsquare_length = 20\n');
    const noBoard = disk.make('no_board', SAMPLE_VIEWS);

    // The sample session's own calibration, and what a page shows that only opened or loaded the other session.
    const first = await openApp(browser, base);
    await openSample(first);
    await detect(first); await intrinsics(first); await extrinsics(first);
    const other = otherCalibration(await sessionJson(first));
    await quiet(first);
    await first.close();
    const alone = {};
    for (const [how, get] of [['loaded', async (p) => { await openSample(p); await pickSessionFile(p, other); await waitLog(p, 'Restored session'); }],
        ['opened (Auto)', async (p) => { await pickFolder(p, autoBoard); await opened(p); }], ['opened (no board.toml)', async (p) => { await pickFolder(p, noBoard); await opened(p); }]]) {
        const page = await openApp(browser, base);
        await get(page); await quiet(page);
        alone[how] = await look(page);
        await page.close();
    }

    for (const [name, button, answer, before] of WAITS) {
        // Auto and the pattern write into the form: the session opened meanwhile has the same select on Auto, for the late answer to change.
        for (const how of ['loaded', answer === 'markers' ? 'opened (Auto)' : 'opened (no board.toml)']) {
            const what = `${name}, waiting for "${answer}", when another session is ${how}`;
            await t.scenario(what, async () => {
                const page = await openApp(browser, base);
                await openSample(page);
                for (const set of before) await set(page);
                // A board the user set by hand stays when the next folder has none: that is then part of what it must show.
                await hold(page, 'pool', answer);
                await press(page, button);
                await asked(page);
                if (how === 'loaded') { await pickSessionFile(page, other, 'other.calibrat3.json'); await waitLog(page, 'Restored session'); }
                else { await pickFolder(page, how === 'opened (Auto)' ? autoBoard : noBoard); await opened(page, 2); }
                const then = await look(page);
                await release(page);
                const now = await look(page), want = before.length && how === 'opened (no board.toml)' ? then : alone[how];
                t.check(JSON.stringify(now.json) === JSON.stringify(want.json), `${what}: Save session writes that session`, `${now.json.detections?.frames.length ?? 0} frames, ${now.json.intrinsics.filter(Boolean).length} intrinsics, board ${now.json.board.boardX}x${now.json.board.boardY} ${now.json.board.squareLength} mm`);
                const differ = differences(now.screen, want.screen);
                t.check(!differ, `${what}: the screen is that session's`, differ);
                const rest = await extras(page);
                t.check(rest === NOTHING, `${what}: no corners, thumbnails or running detection of the old one`, rest);
                t.check((await logText(page)).includes(`${name} was still running when another session was opened or loaded: its result is dropped`), `${what}: the log says the result was dropped`);
                t.check(!page.errors.length && !await banner(page), `${what}: no error`, [...page.errors, await banner(page)]);
                if (answer === 'detect') {
                    if (how !== 'loaded') await choose('boardY', '11')(page);
                    await detect(page);
                    const frames = (await sessionJson(page)).detections.frames;
                    t.check(frames.length === 21 && frames.every(f => f.views.every(v => v)), `${what}: that session detects (${frames.length} frames)`);
                }
                await page.close();
            });
        }
    }
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
    disk.remove();
}
t.finish();
