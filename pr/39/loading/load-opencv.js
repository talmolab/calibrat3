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

/** Load opencv.js, which sets the global `cv`; its WASM runtime is not initialized yet. */
self.loadOpenCV = async () => {
    const url = '../lib/opencv/opencv.js';
    // The command line (cli/worker-host.mjs) reads it from disk, at once.
    if (location.protocol === 'file:') { importScripts(url); return; }
    self.startStep('waiting for opencv.js');
    const response = await fetch(url);
    if (!response.ok) throw new Error(`opencv.js: HTTP ${response.status}`);
    // importScripts(url) would block this worker, silent, until the last byte.
    const reader = response.body.getReader(), chunks = [];
    for (let bytes = 0, told = -Infinity; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        bytes += value.length;
        if (performance.now() - told < 250) continue;
        told = performance.now();
        self.startStep(`loading opencv.js, ${(bytes / 1e6).toFixed(1)} MB so far`);
    }
    self.startStep('starting OpenCV');
    const blob = URL.createObjectURL(new Blob(chunks, { type: 'text/javascript' }));
    try { importScripts(blob); } finally { URL.revokeObjectURL(blob); }
};
