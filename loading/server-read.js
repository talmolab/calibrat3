/**
 * loading/server-read.js — a file, or part of one, from the app's server (the sample session's
 * board.toml and videos), or an error once the server has sent nothing for START_QUIET_MS.
 *
 * The silence is the one worker-start.js counts for the workers, and what arrives here counts for
 * them too: over a slow link these reads wait in line for a connection behind the workers' files,
 * and the workers' files behind these.
 */

import { START_QUIET_MS, workerSpoke, unlessQuiet } from './worker-start.js';

/**
 * fetch() and read the whole answer, whatever its status.
 * @param {string} url
 * @param {RequestInit} [options] its `signal` ends the read at once, with the signal's reason as the error
 * @returns {Promise<{response: Response, body: Blob}>} rejects with `quiet: true` when the server
 *   stopped answering, with the same message for every file, so that the views can be named together
 */
export async function readFromServer(url, options = {}) {
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    const read = async () => {
        const response = await fetch(url, { ...options, signal });
        workerSpoke();
        const pieces = [], reader = response.body?.getReader();   // none: the answer to a HEAD
        for (let r; reader && !(r = await reader.read()).done;) { pieces.push(r.value); workerSpoke(); }
        return { response, body: new Blob(pieces) };
    };
    try { return await unlessQuiet(read(), START_QUIET_MS, () => url); }
    catch (e) {
        if (!e.quiet) throw e;
        stop.abort();   // the connection is free for the next try
        throw Object.assign(new Error(`the server sent nothing for ${START_QUIET_MS / 1000} s`), { quiet: true });
    }
}
