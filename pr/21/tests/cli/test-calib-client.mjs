/**
 * tests/cli/test-calib-client.mjs — loading/calib-client.js CalibWorker with the app's own
 * calib worker and OpenCV.js, on worker_threads as the command line runs them
 * (cli/web-worker.mjs).
 *
 * Node only.
 */
import { test, run, assert } from '../harness.mjs';
import { installWebWorker } from '../../cli/web-worker.mjs';
import { CalibWorker } from '../../loading/calib-client.js';

test('calibration workers that could not load start again on the next resize or request', async () => {
    installWebWorker();
    const starts = [];   // what the pool reports to the app's top bar (onReady), start by start
    const calib = new CalibWorker({ size: 1, onReady: (ok) => starts.push(ok) });
    const ping = async () => (await calib.request('ping', {})).ok;
    // The worker script is out of reach for a while, as when the app's server stops or the network drops.
    const script = calib.workerUrl;
    const gone = new URL('./no-such-calib-worker.js', script);
    try {
        assert.equal(await ping(), true, 'a request before the fault');

        calib.workerUrl = gone;
        await assert.rejects(calib.resize(2), 'workers whose script does not load');
        calib.workerUrl = script;
        try { await calib.resize(3); }
        catch (e) { assert.fail(`with the script back, a new worker count still fails: ${e.message}`); }
        assert.equal(calib.workers.length, 3, 'the count asked for once the script is back');
        assert.equal(await ping(), true, 'a request after the resize');

        // A calibration request itself retries the count that failed.
        calib.workerUrl = gone;
        await assert.rejects(calib.resize(1), 'workers whose script does not load');
        calib.workerUrl = script;
        let ok;
        try { ok = await ping(); }
        catch (e) { assert.fail(`with the script back, a request still fails: ${e.message}`); }
        assert.equal(ok, true, 'a request after the retry');
        assert.equal(calib.workers.length, 1, 'the count that failed to start');
        // The top bar shows "Workers: failed" until a start reports ready, also one a request made.
        assert.deepEqual(starts, [true, false, true, false, true], 'each start reported: ready, failed (2), ready (3), failed (1), ready (the request\'s retry)');
    } finally {
        calib.terminate();
    }
});

await run();
