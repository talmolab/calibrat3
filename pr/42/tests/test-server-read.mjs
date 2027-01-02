/**
 * tests/test-server-read.mjs — reading the sample session from a server that stops answering fails
 * after a while, a slow answer that still moves does not (loading/server-read.js, and
 * loadSampleSession with it).
 *
 * `fetch` and the timers are replaced: no server, and no time passes. The app in front of a real
 * connection that stalls is tests/e2e/sample-session-stalls.mjs.
 */
import { test, run, assert } from './harness.mjs';
import { simulated, watch } from './simulated-clock.mjs';
import { loadSampleSession } from '../loading/folder-loader.js';
import { CalibWorker } from '../loading/calib-client.js';

const MIN = 60000;
// Not imported by name: on code without it the other tests here still run, and say what is wrong.
const { readFromServer } = await import('../loading/server-read.js').catch(() => ({ readFromServer: (url, o) => fetch(url, o).then(async (response) => ({ response, body: await response.blob() })) }));

/** A server whose answers the test gives: asked[i].answer(status), .sends(text), .ends(). */
function server() {
    const asked = [];
    const fetch = (url, { method = 'GET', signal } = {}) => new Promise((resolve, reject) => {
        let out;
        const q = {
            url, method, signal,
            answer(status = 200) { resolve(new Response(method === 'HEAD' ? null : new ReadableStream({ start(c) { out = c; } }), { status })); },
            sends(text) { out.enqueue(new TextEncoder().encode(text)); },
            ends() { out.close(); },
        };
        signal?.addEventListener('abort', () => { reject(signal.reason); out?.error(signal.reason); });
        asked.push(q);
    });
    return { asked, fetch };
}
/** The streams' own steps take turns that settle() alone does not wait for. */
const settled = async (clock) => { for (let i = 0; i < 20; i++) await clock.settle(); };

test('a file the server never sends: an error after a minute, and the connection is closed', () => {
    const s = server();
    return simulated(async (clock) => {
        const read = watch(readFromServer('top.mp4', { method: 'HEAD' }));
        await clock.pass(MIN / 2);
        assert.equal(read.state, 'waiting', 'after half a minute:');
        await clock.pass(MIN);
        assert.equal(read.state, 'failed', 'after a minute and a half:');
        assert.equal(read.error.message, 'the server sent nothing for 60 s', 'why');
        assert.ok(s.asked[0].signal.aborted, 'the request is given up');
        assert.equal(clock.timers.size, 0, 'timers left running');
    }, { fetch: s.fetch });
});

test('a read that is cancelled ends at once, before its answer and in the middle of it', () => {
    const s = server();
    return simulated(async (clock) => {
        for (const begun of [false, true]) {
            const cancel = new AbortController(), read = watch(readFromServer('top.mp4', { signal: cancel.signal }));
            const q = s.asked.at(-1);
            if (begun) { q.answer(206); await settled(clock); q.sends('a'); }
            await settled(clock);
            assert.equal(read.state, 'waiting', 'before the cancel:');
            cancel.abort(new Error('cancelled'));
            await settled(clock);
            assert.deepEqual([read.state, read.error?.message, read.error?.quiet], ['failed', 'cancelled', undefined], 'at once');
            assert.ok(q.signal.aborted, 'the request is given up');
            assert.equal(clock.timers.size, 0, 'timers left running');
        }
    }, { fetch: s.fetch });
});

test('a slow file is read to its end; one that stops on the way is not waited for', () => {
    const s = server();
    return simulated(async (clock) => {
        const slow = readFromServer('slow.mp4'), outcome = watch(slow);
        s.asked[0].answer(206);
        for (const part of ['a', 'b', 'c', 'd', 'e']) { await settled(clock); await clock.pass(50000); s.asked[0].sends(part); }
        await settled(clock);
        assert.equal(outcome.state, 'waiting', 'a byte every 50 s for 4 minutes:');
        s.asked[0].ends();
        const { response, body } = await slow;
        assert.deepEqual([response.status, await body.text()], [206, 'abcde'], 'status and text');

        const stops = watch(readFromServer('stops.mp4'));
        s.asked[1].answer();
        await settled(clock);
        s.asked[1].sends('a');
        await settled(clock);
        await clock.pass(1.5 * MIN);
        assert.equal(stops.state, 'failed', 'a minute and a half after its first byte:');
        assert.equal(clock.timers.size, 0, 'timers left running');
    }, { fetch: s.fetch });
});

test('a file that waits in line behind the workers\' files is not given up, nor they behind it', () => {
    const s = server(), workers = [];
    class Worker extends EventTarget { constructor() { super(); workers.push(this); } terminate() {} }
    return simulated(async (clock) => {
        const start = watch(new CalibWorker({ size: 1 }).init()), read = watch(readFromServer('top.mp4'));
        const says = () => workers[0].dispatchEvent(new MessageEvent('message', { data: { type: 'starting', step: 'loading opencv.js' } }));
        for (let i = 0; i < 5; i++) { await clock.pass(50000); says(); }
        assert.equal(read.state, 'waiting', 'the file, while the workers\' files come in:');
        s.asked[0].answer();
        for (let i = 0; i < 5; i++) { await settled(clock); await clock.pass(50000); s.asked[0].sends('a'); }
        await settled(clock);
        assert.equal(start.state, 'waiting', 'the workers, while the file comes in:');
        await clock.pass(2 * MIN);
        assert.deepEqual([start.state, read.state], ['failed', 'failed'], 'once nothing comes:');
    }, { fetch: s.fetch, Worker });
});

test('the sample session: no answer for its board.toml ends the open; a missing one does not', () => {
    const s = server();
    return simulated(async (clock) => {
        const stalled = watch(loadSampleSession());
        await clock.pass(1.5 * MIN);
        assert.equal(stalled.state, 'failed', 'after a minute and a half:');
        assert.equal(stalled.error.message, 'sample_session/board.toml: the server sent nothing for 60 s', 'why');

        const missing = loadSampleSession();
        s.asked[1].answer(404);
        await settled(clock);
        s.asked[1].ends();
        const session = await missing;
        assert.deepEqual([session.views.length, session.boardError], [4, 'sample_session/board.toml: HTTP 404'], 'views, and what is said of the board');
    }, { fetch: s.fetch });
});

await run();
