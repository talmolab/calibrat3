/**
 * tests/cli/test-worker-steps.mjs — what the real workers say while they start, on worker_threads
 * as the command line runs them (cli/web-worker.mjs). The silence limit of a start
 * (loading/worker-start.js) goes by these messages.
 *
 * Node only.
 */
import { test, run, assert } from '../harness.mjs';
import { NodeWebWorker } from '../../cli/web-worker.mjs';

for (const [script, steps] of [['detect-worker.js', []], ['calib-worker.js', ['loading the calibration modules']]]) {
    test(`${script}: its steps, then ready`, async () => {
        const w = new NodeWebWorker(new URL(`../../loading/${script}`, import.meta.url));
        const said = [];
        try {
            await new Promise((resolve, reject) => {
                w.addEventListener('message', ({ data }) => { said.push(data.type === 'starting' ? data.step : data.type); if (data.type !== 'starting') resolve(); });
                w.addEventListener('error', (e) => reject(new Error(e.message)));
            });
        } finally { w.terminate(); }
        assert.deepEqual(said, [...steps, 'ready'], 'messages');
    });
}

await run();
