/**
 * tests/cli/test-detect-pool.mjs — loading/detect-pool.js DetectorPool with the app's own
 * detect worker and OpenCV.js, on worker_threads as the command line runs them
 * (cli/web-worker.mjs).
 *
 * Node only (a frame of sample_session decoded by ffmpeg; skipped without it).
 */
import { test, run, assert } from '../harness.mjs';
import path from 'node:path';
import { installWebWorker } from '../../cli/web-worker.mjs';
import { ffmpegVersion, probeVideo, grayFrameAt } from '../../cli/ffmpeg-video.mjs';
import { DetectorPool } from '../../loading/detect-pool.js';
import { normalizeBoard } from '../../calib/board.js';

let haveFfmpeg = true;
try { ffmpegVersion(); } catch (_) { haveFfmpeg = false; }

const BOARD = normalizeBoard({ boardX: 8, boardY: 11, squareLength: 24, markerLength: 18.75, dictName: 'DICT_4X4_1000' });   // sample_session/board.toml

test('after a board the workers cannot build, the previous board detects as before', async () => {
    if (!haveFfmpeg) return;
    installWebWorker();
    const file = path.resolve('sample_session', 'top.mp4');
    const info = await probeVideo(file);
    const gray = await grayFrameAt(file, 0, { width: info.width, height: info.height });
    assert.ok(gray, 'could not decode a frame of sample_session/top.mp4');
    const pool = new DetectorPool({ size: 2 });
    const detect = () => pool.detect({ frame: 0, view: 0, gray: gray.slice(), width: info.width, height: info.height });
    try {
        await pool.configure(BOARD, {});
        const before = await detect();
        assert.ok(before.ids.length > 0, 'the sample frame shows the board');

        // The 'auto' board pattern probe tries the legacy layout of an even-row board. For 10 x 10
        // on DICT_4X4_50 that layout needs 55 marker ids (the current one 50), so every worker
        // drops its detector and then fails to build the new one.
        let refused = null;
        try { await pool.configure(normalizeBoard({ boardX: 10, boardY: 10, squareLength: 24, markerLength: 18.75, dictName: 'DICT_4X4_50', legacyPattern: true }), {}); }
        catch (e) { refused = e.message; }
        assert.ok(refused, 'the workers refuse a legacy layout with more markers than its dictionary');

        // Straight away: no answer to the refused configure may still be on its way.
        await pool.configure(BOARD, {});
        let after;
        try { after = await detect(); }
        catch (e) { assert.fail(`after a refused configure (${refused}), the previous board detects nothing: ${e.message}`); }
        assert.deepEqual(after.ids, before.ids, 'same frame, same board: same corner ids');
        assert.deepEqual(after.corners, before.corners, 'same frame, same board: same corners');
    } finally {
        pool.terminate();
    }
});

test('two configures at once: each gets the answer about its own board', async () => {
    if (!haveFfmpeg) return;
    installWebWorker();
    const pool = new DetectorPool({ size: 2 });
    try {
        await pool.init();
        // As when another session is opened while a detection is configuring, and detects at once.
        const first = pool.configure(BOARD, {});
        const second = pool.configure(normalizeBoard({ boardX: 10, boardY: 10, squareLength: 24, markerLength: 18.75, dictName: 'DICT_4X4_50', legacyPattern: true }), {});
        await first;
        await assert.rejects(second, 'the second board is one the workers cannot build: that is its answer, not the first one\'s "configured"');

        // Workers stopped in the middle of a configure never answer it; the next one must not wait for them.
        pool.configure(normalizeBoard({ ...BOARD, squareLength: 30 }), {}).catch(() => {});
        await pool.resize(1);
        let timer;
        const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('still waiting after 20 s')), 20000); });
        try { await Promise.race([pool.configure(BOARD, {}), late]); } finally { clearTimeout(timer); }
        assert.ok(pool.boardKey, 'configured after the resize');
    } finally {
        pool.terminate();
    }
});

test('workers that could not load start again on the next resize or detection', async () => {
    if (!haveFfmpeg) return;
    installWebWorker();
    const file = path.resolve('sample_session', 'top.mp4');
    const info = await probeVideo(file);
    const gray = await grayFrameAt(file, 0, { width: info.width, height: info.height });
    assert.ok(gray, 'could not decode a frame of sample_session/top.mp4');
    const starts = [];   // what the pool reports to the app's top bar (onReady), start by start
    const pool = new DetectorPool({ size: 1, onReady: (ok) => starts.push(ok) });
    const detect = () => pool.detect({ frame: 0, view: 0, gray: gray.slice(), width: info.width, height: info.height });
    // The worker script is out of reach for a while, as when the app's server stops or the network drops.
    const script = pool.workerUrl;
    const gone = new URL('./no-such-detect-worker.js', script);
    try {
        await pool.configure(BOARD, {});
        const before = await detect();
        assert.ok(before.ids.length > 0, 'the sample frame shows the board');

        pool.workerUrl = gone;
        await assert.rejects(pool.resize(2), 'workers whose script does not load');
        pool.workerUrl = script;
        try { await pool.resize(3); }
        catch (e) { assert.fail(`with the script back, a new worker count still fails: ${e.message}`); }
        assert.equal(pool.workers.length, 3, 'the count asked for once the script is back');
        await pool.configure(BOARD, {});
        assert.deepEqual((await detect()).ids, before.ids, 'after the resize: same corner ids');

        // Detection itself (configure starts the pool) retries the count that failed.
        pool.workerUrl = gone;
        await assert.rejects(pool.resize(1), 'workers whose script does not load');
        pool.workerUrl = script;
        try { await pool.configure(BOARD, {}); }
        catch (e) { assert.fail(`with the script back, detection still fails: ${e.message}`); }
        assert.equal(pool.workers.length, 1, 'the count that failed to start');
        assert.deepEqual((await detect()).ids, before.ids, 'after the retry: same corner ids');
        // The top bar shows "Workers: failed" until a start reports ready, also one a detection made.
        assert.deepEqual(starts, [true, false, true, false, true], 'each start reported: ready, failed (2), ready (3), failed (1), ready (the detection\'s retry)');
    } finally {
        pool.terminate();
    }
});

await run();
