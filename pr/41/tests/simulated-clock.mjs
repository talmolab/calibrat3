/**
 * tests/simulated-clock.mjs — setTimeout and setInterval on a clock the test moves, for tests about
 * waiting in which no time passes. Not a test itself.
 */

/** Run `fn` with a clock that only pass() moves (`settle` lets the promises it woke run), and with `globals` replaced. */
export async function simulated(fn, globals = {}) {
    let now = 0, nextId = 1;
    const timers = new Map();   // id -> {at, every, call}
    const add = (call, ms, every) => { timers.set(nextId, { at: now + ms, every, call }); return nextId++; };
    const settle = async () => { for (let i = 0; i < 20; i++) await null; };
    const clock = {
        timers, settle,
        async pass(ms) {
            const end = now + ms;
            for (;;) {
                const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                const [id, t] = due;
                now = Math.max(now, t.at);
                if (t.every) t.at = now + t.every; else timers.delete(id);
                t.call();
                await settle();
            }
            now = end;
            await settle();
        },
        /** The computer sleeps: the time is gone, and each timer that was due runs once. */
        async sleep(ms) {
            now += ms;
            for (const [id, t] of [...timers]) if (t.at <= now) { if (t.every) t.at = now + t.every; else timers.delete(id); t.call(); }
            await settle();
        },
    };
    const replaced = { ...globals, setInterval: null, setTimeout: null, clearInterval: null, clearTimeout: null };
    const real = Object.fromEntries(Object.keys(replaced).map(k => [k, globalThis[k]]));
    Object.assign(globalThis, globals);
    globalThis.setInterval = (call, ms) => add(call, ms, ms);
    globalThis.setTimeout = (call, ms = 0) => add(call, ms, 0);
    globalThis.clearInterval = globalThis.clearTimeout = (id) => { timers.delete(id); };
    try { await fn(clock); } finally { Object.assign(globalThis, real); }
}
/** What became of a promise so far, without waiting for it. */
export function watch(promise) {
    const w = { state: 'waiting', error: null };
    promise.then(() => { w.state = 'done'; }, (e) => { w.state = 'failed'; w.error = e; });
    return w;
}
