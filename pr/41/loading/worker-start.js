/**
 * loading/worker-start.js — how long a start of the workers may hear nothing before it counts as
 * failed. Used by both pools (detect-pool.js, calib-client.js), and for the sample session's files
 * (server-read.js).
 *
 * A server that accepts the connection and then sends nothing (a stalled VPN, a sleeping laptop)
 * gives a worker neither `ready` nor an `error` event. So a start fails once no starting worker
 * has said anything for START_QUIET_MS. Silence, not the time the start takes, because that
 * depends on the link: up to 16 workers load 11 MB each from the development server, which at
 * 1 MB/s takes 3 minutes. They report every step and every bit of opencv.js that arrives
 * (load-opencv.js).
 *
 * What one worker says counts for all of them, in both pools: a browser opens about six
 * connections to a server at a time, so most workers wait in line for the others' downloads.
 */

export const START_QUIET_MS = 60000;
/** The silence is counted in steps, so that an hour with the laptop's lid closed counts as one. */
const STEPS = 12;

const waiting = new Set();   // the starts under way: {quiet: steps since a worker last said something}

/** A starting worker said something, or the server did: every start and read under way has its whole time again. */
export function workerSpoke() {
    for (const start of waiting) start.quiet = 0;
}

/**
 * @param {Promise} ready settles when all workers of a pool have answered
 * @param {number} limitMs silence after which the start has failed; 0: never
 * @param {() => string} where what the workers were doing when last heard of, for the error
 * @param {() => boolean} [busy] the worker is computing and can't speak, so its silence says nothing
 * @returns {Promise} `ready`, or an error with `quiet: true` after limitMs of silence
 */
export function unlessQuiet(ready, limitMs, where, busy = () => false) {
    if (!limitMs) return ready;
    return new Promise((resolve, reject) => {
        const start = { quiet: 0 };
        waiting.add(start);
        const timer = setInterval(() => {
            if (busy()) { start.quiet = 0; return; }
            if (++start.quiet < STEPS) return;
            over();
            reject(Object.assign(new Error(`no answer for ${Math.round(limitMs / 1000)} s (${where()})`), { quiet: true }));
        }, limitMs / STEPS);
        const over = () => { clearInterval(timer); waiting.delete(start); };
        ready.then((v) => { over(); resolve(v); }, (e) => { over(); reject(e); });
    });
}

/** "2 workers waiting for detect-worker.js, 1 starting OpenCV": the workers not ready yet, by step. */
export function describeSteps(steps) {
    const count = new Map();
    for (const s of steps) if (s) count.set(s, (count.get(s) || 0) + 1);
    return Array.from(count, ([s, n], i) => `${n}${i ? '' : ` worker${n > 1 ? 's' : ''}`} ${s}`).join(', ');
}
