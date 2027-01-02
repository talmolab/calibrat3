/**
 * loading/detect-pool.js — pool of detect-worker.js workers.
 *
 * `detect()` returns a Promise for the worker's result. Requests go to the
 * worker with the fewest in-flight jobs. Each worker owns its own OpenCV
 * runtime (~10 MB of JS + WASM each), so keep the pool small.
 */

import { normalizeDetectionOptions, detectorKey } from '../calib/detection-options.js';
import { START_QUIET_MS, workerSpoke, unlessQuiet, describeSteps } from './worker-start.js';

export class DetectorPool {
    /**
     * @param {{size?:number, workerUrl?:string|URL, log?:Function, onReady?:(ok:boolean, error?:Error)=>void, startQuietMs?:number}} [opts]
     *   onReady: called each time a start of the workers settles (true: ready, false: failed, and why),
     *   whoever started it: a resize, a configure or a detection.
     *   startQuietMs: a start fails after this long without a word from a worker (worker-start.js); 0: never.
     */
    constructor(opts = {}) {
        const hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
        // One OpenCV runtime per worker (~60-100 MB). Detection is the throughput bottleneck, so use most cores.
        this.autoSize = Math.min(12, Math.max(1, hw - 2));
        this.size = Math.max(1, opts.size ?? this.autoSize);
        this.workerUrl = opts.workerUrl || new URL('./detect-worker.js', import.meta.url);
        this.log = opts.log || (() => {});
        this.onReady = opts.onReady || (() => {});
        this.startQuietMs = opts.startQuietMs ?? START_QUIET_MS;
        this.workers = [];
        this.pending = new Map();   // requestId -> {resolve, reject, workerIdx}
        this.inFlight = [];
        this.nextId = 1;
        this.boardKey = null;
        this.stats = { detections: 0, totalMs: 0 };
        this._readyPromise = null;
        this._configuring = Promise.resolve();
    }

    /**
     * Spawn workers and wait for their OpenCV runtimes. Idempotent. A pool that fails to start
     * (a worker script that did not load, or never answered) is dropped, so the next call starts it again.
     */
    init() {
        if (this._readyPromise) return this._readyPromise;
        const ready = (async () => {
            const t0 = performance.now();
            const readies = [], steps = [];
            for (let i = 0; i < this.size; i++) {
                const w = new Worker(this.workerUrl);
                this.workers.push(w);
                this.inFlight.push(0);
                steps.push('waiting for detect-worker.js');
                readies.push(new Promise((resolve, reject) => {
                    const onMsg = (e) => {
                        if (e.data.type === 'starting') { steps[i] = e.data.step; workerSpoke(); }
                        else if (e.data.type === 'ready') { w.removeEventListener('message', onMsg); steps[i] = null; workerSpoke(); resolve(); }
                        else if (e.data.type === 'error' && !e.data.requestId) { w.removeEventListener('message', onMsg); reject(new Error(e.data.error)); }
                    };
                    w.addEventListener('message', onMsg);
                    w.addEventListener('error', (ev) => reject(new Error(`detect worker ${i}: ${ev.message || 'failed to load'}`)), { once: true });
                }));
                w.addEventListener('message', (e) => this._onMessage(i, e.data));
                w.addEventListener('error', (ev) => this._failAll(i, new Error(ev.message || 'worker error')));
            }
            await unlessQuiet(Promise.all(readies), this.startQuietMs, () => describeSteps(steps));
            this.log(`Detection pool ready: ${this.size} worker(s), OpenCV initialized in ${(performance.now() - t0).toFixed(0)} ms`, 'success');
        })();
        this._readyPromise = ready;
        // Runs before any caller sees the outcome: a cached rejection would fail every later
        // resize, configure and detection for good. A start that a resize replaced says nothing.
        ready.then(() => { if (this._readyPromise === ready) this.onReady(true); },
            (e) => { if (this._readyPromise === ready) { this.terminate(); this.onReady(false, e); } });
        return ready;
    }

    get totalInFlight() { return this.inFlight.reduce((a, b) => a + b, 0); }

    /** Change worker count while idle; 0 restores automatic sizing. */
    async resize(size) {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('Worker count must be a nonnegative integer');
        const nextSize = size || this.autoSize;
        // Let a pool that is starting finish; one that failed is gone and starts at the new size.
        await this._readyPromise?.catch(() => {});
        if (this._readyPromise && nextSize === this.size) return;
        if (this.pending.size) throw new Error('Cannot resize workers during detection');
        this.terminate();
        this.size = nextSize;
        await this.init();
    }

    /**
     * Build detectors for `board` in every worker (cached by config key). `options`: the
     * detector settings of calib/detection-options.js (checked here; missing ones take the defaults).
     */
    configure(board, options = {}) {
        // One at a time: a run whose session was replaced may still be configuring when the next
        // one starts, and a worker's answer does not say which board it is about.
        const turn = this._configuring.then(() => this._configure(board, options));
        this._configuring = turn.catch(() => {});
        return turn;
    }

    async _configure(board, options) {
        options = normalizeDetectionOptions(options);
        await this.init();
        const key = `${board.boardX}x${board.boardY}|${board.squareLength}|${board.markerLength}|${board.dictName}|legacy=${!!board.legacyPattern}|fast=${options.fastMarkers}|${detectorKey(options)}`;
        if (key === this.boardKey) return;
        // A worker drops its detector before building the new one, so once the request is sent
        // the previous configuration is gone, whether the new one builds or not.
        this.boardKey = null;
        // Wait for every worker's answer, not just the first failure: an answer still on its way
        // would be taken for the answer to the next configure().
        const answers = await Promise.allSettled(this.workers.map((w) => new Promise((resolve, reject) => {
            const onMsg = (e) => {
                if (e.data.type === 'configured') { w.removeEventListener('message', onMsg); resolve(); }
                else if (e.data.type === 'error' && !e.data.requestId) { w.removeEventListener('message', onMsg); reject(new Error(e.data.error)); }
            };
            w.addEventListener('message', onMsg);
            w.postMessage({ type: 'configure', board, options });
        })));
        const failed = answers.find((a) => a.status === 'rejected');
        if (failed) throw failed.reason;
        this.boardKey = key;
    }

    /**
     * Detect on one image. `image` (VideoFrame or ImageBitmap) is TRANSFERRED
     * to the worker and closed there. Instead of `image`, `gray` (a Uint8Array of
     * width*height luma bytes, the command line's ffmpeg frames) is transferred.
     * @returns {Promise<{frame, view, ids:Int32Array, corners:Float32Array, numMarkers, ms, timings, thumb:Blob|null}>}
     */
    detect({ frame, view, image, gray, width, height, wantThumb = false, thumbWidth = 160 }) {
        if (!this.boardKey) return Promise.reject(new Error('DetectorPool: configure(board) first'));
        let idx = 0;
        for (let i = 1; i < this.workers.length; i++) if (this.inFlight[i] < this.inFlight[idx]) idx = i;
        const requestId = this.nextId++;
        const msg = gray
            ? { type: 'detect', requestId, frame, view, gray, width, height }
            : { type: 'detect', requestId, frame, view, image, width, height, wantThumb, thumbWidth };
        return new Promise((resolve, reject) => {
            this.pending.set(requestId, { resolve, reject, workerIdx: idx });
            this.inFlight[idx]++;
            try {
                this.workers[idx].postMessage(msg, [gray ? gray.buffer : image]);
            } catch (e) {
                // Some ImageBitmaps/VideoFrames may not be transferable in this context: fall back to clone.
                try { this.workers[idx].postMessage(msg); }
                catch (e2) { this.pending.delete(requestId); this.inFlight[idx]--; reject(e2); }
            }
        });
    }

    /**
     * ArUco markers of `image` (TRANSFERRED, closed in the worker) in each dictionary of
     * `dictNames` in turn, stopping after the first with `enough` markers. Needs no configure().
     * Instead of `image`, `gray` (width*height luma bytes, as in detect()) is transferred.
     * @returns {Promise<{frame, view, ms, results:Array<{dictName, ids:Int32Array, corners:Float32Array}>}>}
     */
    markers({ frame, view, image, gray, width, height, dictNames, enough = 0 }) {
        if (!this.workers.length) return Promise.reject(new Error('DetectorPool: init() first'));
        let idx = 0;
        for (let i = 1; i < this.workers.length; i++) if (this.inFlight[i] < this.inFlight[idx]) idx = i;
        const requestId = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(requestId, { resolve, reject, workerIdx: idx });
            this.inFlight[idx]++;
            const msg = gray
                ? { type: 'markers', requestId, frame, view, gray, width, height, dictNames, enough }
                : { type: 'markers', requestId, frame, view, image, width, height, dictNames, enough };
            try { this.workers[idx].postMessage(msg, [gray ? gray.buffer : image]); }
            catch (e) {
                try { this.workers[idx].postMessage(msg); }
                catch (e2) { this.pending.delete(requestId); this.inFlight[idx]--; reject(e2); }
            }
        });
    }

    _onMessage(workerIdx, msg) {
        if (msg.type === 'markers') {
            const p = this.pending.get(msg.requestId);
            if (!p) return;
            this.pending.delete(msg.requestId);
            this.inFlight[p.workerIdx]--;
            p.resolve(msg);
        } else if (msg.type === 'result') {
            const p = this.pending.get(msg.requestId);
            if (!p) return;
            this.pending.delete(msg.requestId);
            this.inFlight[p.workerIdx]--;
            this.stats.detections++;
            this.stats.totalMs += msg.ms;
            p.resolve(msg);
        } else if (msg.type === 'error') {
            if (msg.requestId) {
                const p = this.pending.get(msg.requestId);
                if (p) { this.pending.delete(msg.requestId); this.inFlight[p.workerIdx]--; p.reject(new Error(msg.error)); }
            } else {
                this.log(`detect worker ${workerIdx}: ${msg.error}`, 'error');
            }
        } else if (msg.type === 'log') {
            this.log(`[worker ${workerIdx}] ${msg.msg}`, msg.level || 'info');
        }
    }

    _failAll(workerIdx, err) {
        for (const [id, p] of this.pending) {
            if (p.workerIdx === workerIdx) { this.pending.delete(id); p.reject(err); }
        }
        this.inFlight[workerIdx] = 0;
    }

    terminate() {
        this._configuring = Promise.resolve();   // workers that are gone answer no configure: the next one must not wait for theirs
        for (const w of this.workers) w.terminate();
        this.workers = [];
        this.inFlight = [];
        this._readyPromise = null;
        this.boardKey = null;
        for (const [, p] of this.pending) p.reject(new Error('pool terminated'));
        this.pending.clear();
    }
}
