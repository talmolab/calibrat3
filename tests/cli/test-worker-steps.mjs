/**
 * tests/cli/test-worker-steps.mjs — what the real workers say while they start, and while the
 * calibration worker loads the bundle adjustment solver, on worker_threads
 * as the command line runs them (cli/web-worker.mjs). The silence limit of a start
 * (loading/worker-start.js) goes by these messages.
 *
 * Node only.
 */
import { test, run, assert } from '../harness.mjs';
import { NodeWebWorker } from '../../cli/web-worker.mjs';
import { DetectionStore } from '../../calib/detection-store.js';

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

test('calib-worker.js: cross-view reprojection loads nothing; the 9-parameter solver is loaded once, step by step', async () => {
    const w = new NodeWebWorker(new URL('../../loading/calib-worker.js', import.meta.url));
    const said = [];
    let answered;
    w.addEventListener('message', ({ data }) => { if (data.requestId) { said.push(data); if (data.type === 'result' || data.type === 'error') answered(data); } });
    const ask = (m) => new Promise((resolve) => { answered = resolve; w.postMessage(m); });
    try {
        // Two cameras 200 mm apart that see 24 points 1 m away; the second one's start is 5 mm off.
        const camera = (x) => ({ rotation: [1, 0, 0, 0], translation: [x, 0, 0], focal: [1000, 1000], principal: [640, 512], distortion: [0, 0, 0, 0, 0] });
        const points = Array.from({ length: 24 }, (_, i) => [(i % 6) * 40 - 100, Math.floor(i / 6) * 40 - 60, 1000 + (i % 5) * 20]);
        const observations = points.flatMap(([x, y, z], i) => [0, -200].map((t, c) => ({ camera_idx: c, point_idx: i, x: 1000 * (x + t) / z + 640, y: 1000 * y / z + 512 })));
        const sba = (requestId) => ask({ type: 'sba', requestId, input: { cameras: [camera(0), camera(-195)], points, observations }, config: { engine: 'wasm', max_iterations: 20, robust_loss: 'none' } });

        const store = new DetectionStore(['a', 'b']);
        store.set(0, 0, { ids: Int32Array.from(points.keys()), corners: Float32Array.from(observations.filter(o => o.camera_idx === 0).flatMap(o => [o.x, o.y])), numMarkers: 12, ms: 0 });
        store.set(0, 1, { ids: Int32Array.from(points.keys()), corners: Float32Array.from(observations.filter(o => o.camera_idx === 1).flatMap(o => [o.x, o.y])), numMarkers: 12, ms: 0 });
        const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]], I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        const reproj = await ask({ type: 'reprojection', requestId: 1, store: store.toPlain(), intrinsics: [0, 1].map(() => ({ K, dist: [0, 0, 0, 0, 0], fx: 1000, fy: 1000, cx: 640, cy: 512 })), extrinsics: [0, -200].map(x => ({ R: I, rvec: [0, 0, 0], tvec: [x, 0, 0] })), opts: {} });
        assert.ok(reproj.type === 'result' && reproj.result.summary.overall.median < 0.01, `the reprojection: ${reproj.error || reproj.result?.summary?.overall?.median}`);
        assert.ok(!said.some(m => m.type === 'loading'), 'the reprojection loaded the solver');

        const first = await sba(2);
        assert.ok(first.type === 'result' && first.result.final_cost < first.result.initial_cost, `the first fit: ${first.error || ''} ${first.result?.initial_cost} -> ${first.result?.final_cost}`);
        const steps = said.filter(m => m.requestId === 2 && (m.type === 'loading' || m.type === 'loaded')).map(m => (m.step || m.type).replace(/, .*/, ''));
        assert.deepEqual(steps.filter((s, i) => s !== steps[i - 1]), ['waiting for wrapper.js', 'waiting for sba_solver_wasm.js', 'waiting for sba_solver_wasm_bg.wasm', 'loading sba_solver_wasm_bg.wasm', 'starting the solver', 'loaded'], 'steps');

        const second = await sba(3);
        assert.equal(second.type, 'result', 'the second fit');
        assert.ok(!said.some(m => m.requestId === 3 && m.type === 'loading'), 'the second fit loaded the solver again');
    } finally { w.terminate(); }
});

await run();
