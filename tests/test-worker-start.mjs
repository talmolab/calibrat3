/**
 * tests/test-worker-start.mjs — a start of the workers that nobody answers fails after a while, a
 * slow one that still moves does not, and the next action starts the workers again
 * (loading/worker-start.js, in DetectorPool and CalibWorker). The same for the bundle adjustment
 * solver that a calibration worker loads on first use.
 *
 * `Worker` and setInterval/setTimeout are replaced: the tests say what each worker sends and when,
 * and no time passes. What the real workers send is covered by tests/e2e/workers-server-stalls.mjs
 * and tests/cli/test-worker-steps.mjs.
 */
import { test, run, assert } from './harness.mjs';
import { simulated, watch } from './simulated-clock.mjs';
import { DetectorPool } from '../loading/detect-pool.js';
import { CalibWorker } from '../loading/calib-client.js';

const MIN = 60000;

class FakeWorker extends EventTarget {
    static all = [];
    constructor() { super(); this.terminated = false; FakeWorker.all.push(this); }
    says(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
    breaks(message) { this.dispatchEvent(Object.assign(new Event('error'), { message })); }
    /** Answers what the tests below ask of a worker that is ready; 'sba' and 'intrinsics' wait for the test to answer. */
    postMessage(m) {
        this.asked = m;
        if (!['sba', 'intrinsics', 'giveUp'].includes(m.type)) this.says(m.type === 'configure' ? { type: 'configured' } : { type: 'result', requestId: m.requestId, result: 'pong' });
    }
    terminate() { this.terminated = true; }
}

/** simulated(), with the fake workers. */
const withWorkers = (fn) => simulated((clock) => { FakeWorker.all = []; return fn(clock); }, { Worker: FakeWorker });

const POOLS = [
    ['detection', (opts) => new DetectorPool(opts), (pool) => pool.configure({ boardX: 8, boardY: 11, squareLength: 24, markerLength: 18, dictName: 'DICT_4X4_50' })],
    ['calibration', (opts) => new CalibWorker(opts), (pool) => pool.request('ping', {})],
];
for (const [name, create, use] of POOLS) {
    test(`${name}: a start nobody answers fails, and the next use starts the workers again`, () => withWorkers(async (clock) => {
        const starts = [];
        const pool = create({ size: 2, onReady: (ok, e) => starts.push(ok ? 'ready' : `failed: ${e?.message}`) });
        const start = watch(pool.init());
        await clock.pass(MIN / 2);
        assert.equal(start.state, 'waiting', 'after half a minute: still waiting');
        await clock.pass(10 * MIN);
        assert.equal(start.state, 'failed', 'after ten minutes without a word:');
        assert.ok(start.error.quiet, 'the error says that it was silence');
        assert.ok(/no answer for 60 s \(2 workers waiting for (detect|calib)-worker\.js\)/.test(start.error.message), `what happened: ${start.error.message}`);
        assert.equal(pool.workers.length, 0, 'workers left in the pool');
        assert.ok(FakeWorker.all.every(w => w.terminated), 'the workers that never answered are stopped');
        assert.equal(clock.timers.size, 0, 'timers left running');

        const again = watch(use(pool));
        await clock.settle();
        assert.equal(FakeWorker.all.length, 4, 'the next use starts two new workers; workers made so far');
        for (const w of FakeWorker.all.slice(2)) w.says({ type: 'ready' });
        await clock.settle();
        assert.equal(again.state, 'done', 'the next use, once they are ready:');
        await clock.pass(10 * MIN);
        assert.deepEqual(starts, [`failed: ${start.error.message}`, 'ready'], 'what the top bar was told');
        assert.equal(clock.timers.size, 0, 'timers left running after a start that succeeded');
    }));

    test(`${name}: a new count waits for a stalled start no longer than that`, () => withWorkers(async (clock) => {
        const pool = create({ size: 1 });
        watch(pool.init());
        const resize = watch(pool.resize(3));
        await clock.pass(1.5 * MIN);
        assert.equal(FakeWorker.all.length, 4, 'the one that never answered, then three; workers made');
        for (const w of FakeWorker.all.slice(1)) w.says({ type: 'ready' });
        await clock.settle();
        assert.equal(resize.state, 'done', 'the new count:');
        assert.equal(pool.workers.length, 3, 'workers');
    }));

    test(`${name}: a slow load that still moves is not cut off, and one that stops later is`, () => withWorkers(async (clock) => {
        const pool = create({ size: 3 });
        const start = watch(pool.init());
        const [first, second] = FakeWorker.all;   // the third waits in line for a connection, silent
        for (let i = 1; i <= 20; i++) { await clock.pass(50000); first.says({ type: 'starting', step: `loading opencv.js, ${i}.0 MB so far` }); }
        assert.equal(start.state, 'waiting', 'a word every 50 s for 17 minutes:');
        first.says({ type: 'ready' });
        second.says({ type: 'starting', step: 'starting OpenCV' });
        await clock.pass(50000);
        assert.equal(start.state, 'waiting', '50 s after the last word:');
        await clock.pass(20000);
        assert.equal(start.state, 'failed', '70 s after the last word:');
        assert.ok(/\(1 worker starting OpenCV, 1 waiting for .*-worker\.js\)/.test(start.error.message), `names only the workers that are not ready: ${start.error.message}`);
    }));

    test(`${name}: an hour asleep is not an hour of silence`, () => withWorkers(async (clock) => {
        const pool = create({ size: 1 });
        const start = watch(pool.init());
        await clock.pass(20000);
        await clock.sleep(60 * MIN);
        assert.equal(start.state, 'waiting', 'just awake:');
        FakeWorker.all[0].says({ type: 'ready' });
        await clock.settle();
        assert.equal(start.state, 'done', 'and then it answers:');
    }));

    test(`${name}: a worker that breaks fails the start at once, as before`, () => withWorkers(async (clock) => {
        const pool = create({ size: 2 });
        const start = watch(pool.init());
        FakeWorker.all[1].breaks('load error');
        await clock.settle();
        assert.equal(start.state, 'failed', 'at once:');
        assert.ok(!start.error.quiet, 'not silence');
        assert.equal(clock.timers.size, 0, 'timers left running');
    }));

    test(`${name}: startQuietMs 0 (the command line) never gives up`, () => withWorkers(async (clock) => {
        const pool = create({ size: 1, startQuietMs: 0 });
        const start = watch(pool.init());
        await clock.pass(600 * MIN);
        assert.equal(start.state, 'waiting', 'after ten hours:');
        FakeWorker.all[0].says({ type: 'ready' });
        await clock.settle();
        assert.equal(start.state, 'done', 'once it answers:');
    }));
}

/** A calibration pool of one ready worker, and a bundle adjustment asked of it. */
async function adjusting(clock) {
    const pool = new CalibWorker({ size: 1 }), start = pool.init(), [worker] = FakeWorker.all;
    worker.says({ type: 'ready' });
    await start;
    const ask = async (type = 'sba') => {
        const outcome = watch(pool.request(type, {}));
        await clock.settle();
        const { requestId } = worker.asked;
        return { outcome, requestId, says: (type, more) => worker.says({ type, requestId, ...more }) };
    };
    return { pool, worker, ask };
}

test('bundle adjustment: a solver that never comes fails it, and the next one loads it again', () => withWorkers(async (clock) => {
    const { pool, worker, ask } = await adjusting(clock);
    const first = await ask();
    first.says('loading', { step: 'waiting for sba_solver_wasm_bg.wasm' });
    await clock.pass(MIN / 2);
    assert.equal(first.outcome.state, 'waiting', 'after half a minute:');
    await clock.pass(MIN);
    assert.equal(first.outcome.state, 'failed', 'after a minute and a half:');
    assert.equal(first.outcome.error.message, 'the solver did not load: no answer for 60 s (waiting for sba_solver_wasm_bg.wasm)', 'why');
    assert.deepEqual(worker.asked, { type: 'giveUp', requestId: first.requestId }, 'the worker was told');
    assert.ok(!worker.terminated && pool.pending.size === 0 && pool.inFlight[0] === 0, 'the worker stays, and is free');

    const second = await ask();
    second.says('loading', { step: 'waiting for wrapper.js' });
    second.says('loaded');
    second.says('result', { result: {} });
    await clock.settle();
    assert.equal(second.outcome.state, 'done', 'the next one, answered:');
    assert.equal(clock.timers.size, 0, 'timers left running');
}));

test('bundle adjustment: a solver that comes slowly is not cut off, nor is a long fit after it', () => withWorkers(async (clock) => {
    const { ask } = await adjusting(clock);
    const { outcome, says } = await ask();
    for (let i = 1; i <= 10; i++) { says('loading', { step: `loading sba_solver_wasm_bg.wasm, 0.${i} MB so far` }); await clock.pass(50000); }
    assert.equal(outcome.state, 'waiting', 'a word every 50 s:');
    says('loaded');
    await clock.pass(60 * MIN);
    assert.equal(outcome.state, 'waiting', 'an hour of fitting, silent:');
    says('result', { result: {} });
    await clock.settle();
    assert.equal(outcome.state, 'done', 'its result:');
}));

test('bundle adjustment: the silence of a worker busy with another request is not a solver that never comes', () => withWorkers(async (clock) => {
    const { ask } = await adjusting(clock);
    const first = await ask(), second = await ask(), intrinsics = await ask('intrinsics');
    first.says('loading', { step: 'waiting for wrapper.js' });
    second.says('loading', { step: 'waiting for wrapper.js' });
    await clock.pass(5 * MIN);
    assert.deepEqual([first.outcome.state, second.outcome.state], ['waiting', 'waiting'], 'while intrinsics are computed in that worker, 5 minutes:');
    intrinsics.says('result', { result: {} });
    await clock.pass(MIN / 2);
    assert.equal(first.outcome.state, 'waiting', 'half a minute after that:');
    await clock.pass(MIN);
    assert.deepEqual([first.outcome.state, second.outcome.state], ['failed', 'failed'], 'a minute and a half after that:');
    assert.equal(clock.timers.size, 0, 'timers left running');
}));

test('bundle adjustment: stopping or breaking the worker while the solver loads leaves no timer', () => withWorkers(async (clock) => {
    for (const end of [({ pool }) => pool.terminate(), ({ worker }) => worker.breaks('gone')]) {
        FakeWorker.all = [];
        const it = await adjusting(clock), { outcome, says } = await it.ask();
        says('loading', { step: 'waiting for wrapper.js' });
        end(it);
        await clock.settle();
        assert.equal(outcome.state, 'failed', 'the request:');
        assert.equal(clock.timers.size, 0, 'timers left running');
    }
}));

test('a pool waiting in line behind the other one\'s downloads is not cut off', () => withWorkers(async (clock) => {
    const detection = watch(new DetectorPool({ size: 1 }).init());
    const calibration = watch(new CalibWorker({ size: 1 }).init());
    const [detect] = FakeWorker.all;
    for (let i = 0; i < 10; i++) { await clock.pass(50000); detect.says({ type: 'starting', step: 'loading opencv.js' }); }
    assert.equal(calibration.state, 'waiting', 'calibration, silent for 8 minutes while detection loads:');
    await clock.pass(2 * MIN);
    assert.deepEqual([detection.state, calibration.state], ['failed', 'failed'], 'once both are silent:');
}));

await run();
