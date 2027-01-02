import { test, run, assert } from './harness.mjs';
import { SessionClaims, SessionReplaced } from '../ui/session-claims.js';

/** A promise settled by hand: when each part ends is the test's choice, never a clock's. */
function deferred() {
    const d = {};
    d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
    return d;
}
/** Let everything that can go on now do so. */
const settle = async () => { for (let i = 0; i < 20; i++) await null; };

/** A session being opened as the app does it: find the files, take the state, open the videos. */
function open(claims, held, name) {
    const o = { find: deferred(), videos: deferred(), claim: claims.request(), result: null };
    o.run = (async () => {
        try {
            if (!await o.find.promise) { o.result = 'nothing found'; return; }
            if (!o.claim.take()) { o.result = 'overtaken'; return; }
            held.session = null;
            await o.videos.promise;
            if (o.claim.lost) { o.result = 'overtaken'; return; }
            held.session = name;
            o.result = 'open';
        } finally { o.claim.end(); }
    })();
    return o;
}
/** A saved file, as the app loads it: wait for what was asked for before it, then replace the results. */
function load(claims, held, name) {
    const f = { claim: claims.request(), result: 'waiting' };
    f.run = (async () => {
        try {
            await f.claim.afterEarlier();
            if (f.claim.lost) { f.result = 'overtaken'; return; }
            held.session = `${held.session} + ${name}`;
            f.claim.take();
            f.result = 'loaded';
        } finally { f.claim.end(); }
    })();
    return f;
}

test('work loses its claim when another session takes the state, and is told once', () => {
    const claims = new SessionClaims();
    let told = 0;
    const work = claims.work(() => { told++; });
    work.check();
    const other = claims.request();
    assert.equal(work.lost, false, 'asking for a session takes nothing yet:');
    assert.equal(other.take(), true);
    assert.equal(work.lost, true);
    assert.equal(told, 1);
    let thrown = null;
    try { work.check(); } catch (e) { thrown = e; }
    assert.ok(thrown instanceof SessionReplaced, 'check() throws SessionReplaced:');
    claims.request().take();
    assert.equal(told, 1, 'told once:');
});

test('work that has ended is not told, and work on the new session keeps its claim', () => {
    const claims = new SessionClaims();
    let told = 0;
    const before = claims.work(() => { told++; });
    before.end();
    const request = claims.request();
    request.take();
    assert.equal(told, 0);
    const after = claims.work();
    request.end();
    assert.equal(after.lost, false);
    after.check();
    assert.equal(claims.live.size, 1, 'claims still held:');
});

test('work that replaces the results ends the other work, and no request', async () => {
    const claims = new SessionClaims();
    const why = [];
    const step = claims.work((w) => why.push(w));
    const waiting = claims.request((w) => why.push(w));
    const detection = claims.work((w) => why.push(w));
    assert.equal(detection.take('detection was run again'), true);
    assert.deepEqual([step.lost, waiting.lost, detection.lost], [true, false, false]);
    assert.deepEqual(why, ['detection was run again']);
    assert.equal(waiting.take(), true, 'the request still replaces the session:');
    assert.equal(detection.lost, true);
    assert.equal(why[1], 'another session was opened or loaded');
    assert.equal(detection.take(), false, 'lost work replaces nothing:');
});

test('the session asked for last is the one open, whichever is ready first', async () => {
    for (const order of ['first is ready first', 'second is ready first', 'second overtakes the first while its videos open']) {
        const claims = new SessionClaims(), held = { session: 'old' };
        const a = open(claims, held, 'a'), b = open(claims, held, 'b');
        if (order === 'first is ready first') {
            a.find.resolve(true); a.videos.resolve(); await settle();
            assert.equal(held.session, 'a', order);
            b.find.resolve(true); b.videos.resolve();
        } else if (order === 'second is ready first') {
            b.find.resolve(true); b.videos.resolve(); await settle();
            a.find.resolve(true); a.videos.resolve();
        } else {
            a.find.resolve(true); await settle();
            b.find.resolve(true); await settle();
            a.videos.resolve(); await settle();
            assert.equal(held.session, null, order);
            b.videos.resolve();
        }
        await Promise.all([a.run, b.run]);
        assert.equal(held.session, 'b', order);
        assert.equal(b.result, 'open', order);
        assert.equal(claims.live.size, 0, order);
    }
});

test('a request that finds nothing leaves the open session, its work and an earlier open alone', async () => {
    const claims = new SessionClaims(), held = { session: 'old' };
    const work = claims.work();
    const empty = open(claims, held, 'empty');
    empty.find.resolve(false);
    await empty.run;
    assert.equal(work.lost, false);
    assert.equal(held.session, 'old');
    const a = open(claims, held, 'a'), empty2 = open(claims, held, 'empty');
    a.find.resolve(true); await settle();
    empty2.find.resolve(false); await settle();
    a.videos.resolve(); await a.run;
    assert.equal(held.session, 'a');
});

test('a saved file waits for the session asked for before it, from the moment that was asked for', async () => {
    const claims = new SessionClaims(), held = { session: 'old' };
    const a = open(claims, held, 'a'), f = load(claims, held, 'file');
    await settle();
    assert.equal(f.result, 'waiting', 'while the files are being found:');
    a.find.resolve(true); await settle();
    assert.equal(f.result, 'waiting', 'while the videos are being opened:');
    a.videos.resolve(); await f.run;
    assert.equal(held.session, 'a + file');
});

test('a saved file waits for no open that a later one has overtaken', async () => {
    const claims = new SessionClaims(), held = { session: 'old' };
    const hung = open(claims, held, 'hung share'), b = open(claims, held, 'b');
    const f = load(claims, held, 'file');
    b.find.resolve(true); await settle();
    assert.equal(f.result, 'waiting');
    b.videos.resolve(); await f.run;
    assert.equal(held.session, 'b + file');
    assert.equal(hung.result, null, 'the hung open never ended:');
});

test('a session asked for after a saved file is not given that file', async () => {
    const claims = new SessionClaims(), held = { session: 'old' };
    const a = open(claims, held, 'a'), f = load(claims, held, 'file of a'), b = open(claims, held, 'b');
    b.find.resolve(true); await settle();
    a.find.resolve(true); a.videos.resolve(); b.videos.resolve();
    await Promise.all([a.run, f.run, b.run]);
    assert.equal(f.result, 'overtaken');
    assert.equal(held.session, 'b');
});

test('a saved file goes on after an earlier open that failed', async () => {
    const claims = new SessionClaims(), held = { session: 'old' };
    const a = open(claims, held, 'a'), f = load(claims, held, 'file');
    a.run.catch(() => {});
    a.find.resolve(true); await settle();
    a.videos.reject(new Error('no video could be opened')); await f.run;
    assert.equal(f.result, 'loaded');
});

test('work the user cancelled: its late answers go nowhere, and other work goes on', () => {
    const claims = new SessionClaims(), why = [];
    const detection = claims.work((w) => why.push(w)), calibration = claims.work(() => why.push('calibration lost'));
    detection.drop('it was cancelled');
    detection.drop('twice');
    assert.throws(() => detection.check(), 'the cancelled work');
    calibration.check();
    assert.deepEqual(why, ['it was cancelled'], 'what each was told');
    detection.end();
});

await run('session-claims');
