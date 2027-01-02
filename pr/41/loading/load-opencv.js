/**
 * loading/load-opencv.js — how a worker loads OpenCV.js, telling the page that it is under way.
 *
 * Classic script: both workers importScripts() it. Until a worker is ready it sends
 *   <- {type:'starting', step}   what it is waiting for, in words
 * at each step and, while the 11 MB of opencv.js come in, several times a second: that is how
 * loading/worker-start.js tells a slow load from a server that stopped answering.
 */

/* global importScripts */

self.startStep = (step) => postMessage({ type: 'starting', step });

/**
 * Fetch a file, calling tell("loading <name>, 3.1 MB so far") several times a second as it comes in.
 * @returns {Promise<Uint8Array[]>} its pieces
 */
self.fetchInPieces = async (url, name, tell, signal) => {
    tell(`waiting for ${name}`);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
    const reader = response.body.getReader(), pieces = [];
    for (let bytes = 0, told = -Infinity; ;) {
        const { done, value } = await reader.read();
        if (done) return pieces;
        pieces.push(value);
        bytes += value.length;
        if (performance.now() - told < 250) continue;
        told = performance.now();
        tell(`loading ${name}, ${(bytes / 1e6).toFixed(1)} MB so far`);
    }
};

/** Load opencv.js, which sets the global `cv`; its WASM runtime is not initialized yet. */
self.loadOpenCV = async () => {
    const url = '../lib/opencv/opencv.js';
    // The command line (cli/worker-host.mjs) reads it from disk, at once.
    if (location.protocol === 'file:') { importScripts(url); return; }
    // importScripts(url) would block this worker, silent, until the last byte.
    const pieces = await self.fetchInPieces(url, 'opencv.js', self.startStep);
    self.startStep('starting OpenCV');
    const blob = URL.createObjectURL(new Blob(pieces, { type: 'text/javascript' }));
    try { importScripts(blob); } finally { URL.revokeObjectURL(blob); }
};
