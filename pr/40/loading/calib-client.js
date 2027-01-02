/**
 * loading/calib-client.js — main-thread client for calib-worker.js.
 *
 * A small pool: intrinsics for N cameras run in parallel (one request per
 * camera, dispatched to the least-loaded worker); everything else is a single
 * request and lands on whichever worker is idle. Every worker has OpenCV +
 * the calib modules + the sba wrapper, so any request can go anywhere.
 *
 *   const cw = new CalibWorker({log, size: 3});
 *   const res = await cw.request('intrinsics', payload, {onProgress: (f, msg) => ...});
 */

import { START_QUIET_MS, workerSpoke, unlessQuiet, describeSteps } from './worker-start.js';

export class CalibWorker {
    constructor(opts = {}) {
        this.log = opts.log || (() => {});
        this.workerUrl = opts.workerUrl || new URL('./calib-worker.js', import.meta.url);
        const hw = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
        this.autoSize = Math.min(4, Math.max(1, hw - 2));
        this.size = Math.max(1, opts.size ?? this.autoSize);
        this.onBusyChange = opts.onBusyChange || (() => {});
        // Called each time a start of the workers settles (true: ready, false: failed, and why),
        // whoever started it: a resize or a calibration request.
        this.onReady = opts.onReady || (() => {});
        // A start, or the solver's first load, fails after this long without a word from a worker
        // (worker-start.js); 0: never.
        this.startQuietMs = opts.startQuietMs ?? START_QUIET_MS;
        this.workers = [];
        this.inFlight = [];
        this.pending = new Map();   // requestId -> {resolve, reject, onProgress, workerIdx, step?, loaded?} (step: what its solver load waits for)
        this.nextId = 1;
        this._ready = null;
    }

    /** Spawn the workers. Idempotent; a pool that fails to start is dropped, so the next call starts it again. */
    init() {
        if (this._ready) return this._ready;
        const t0 = performance.now();
        const steps = [];
        const readies = Promise.all(Array.from({ length: this.size }, (_, i) => this._spawn(i, steps)));
        const ready = unlessQuiet(readies, this.startQuietMs, () => describeSteps(steps)).then(() => {
            this.log(`Calibration worker pool ready (${this.size} worker${this.size > 1 ? 's' : ''}: OpenCV + calib modules) in ${(performance.now() - t0).toFixed(0)} ms`, 'success');
        });
        this._ready = ready;
        // Runs before any caller sees the outcome: a cached rejection would fail every later
        // resize and calibration request for good. A start that a resize replaced says nothing.
        ready.then(() => { if (this._ready === ready) this.onReady(true); },
            (e) => { if (this._ready === ready) { this.terminate(); this.onReady(false, e); } });
        return ready;
    }

    /** Change worker count while idle; 0 restores automatic sizing. */
    async resize(size) {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('Worker count must be a nonnegative integer');
        const nextSize = size || this.autoSize;
        // Let a pool that is starting finish; one that failed is gone and starts at the new size.
        await this._ready?.catch(() => {});
        if (this._ready && nextSize === this.size) return;
        if (this.pending.size) throw new Error('Cannot resize workers during calibration');
        this.terminate();
        this.size = nextSize;
        await this.init();
    }

    /** `steps[idx]`: what the worker is waiting for until it is ready, then null. */
    _spawn(idx, steps) {
        steps[idx] = 'waiting for calib-worker.js';
        return new Promise((resolve, reject) => {
            const w = new Worker(this.workerUrl);
            this.workers[idx] = w;
            this.inFlight[idx] = 0;
            w.addEventListener('message', (e) => {
                const m = e.data;
                if (m.type === 'starting') { steps[idx] = m.step; workerSpoke(); return; }
                if (m.type === 'ready') { steps[idx] = null; workerSpoke(); resolve(); return; }
                if (m.type === 'log') { this.log(`[calib${this.size > 1 ? ' ' + idx : ''}] ${m.msg}`, m.level || 'info'); return; }
                const p = m.requestId ? this.pending.get(m.requestId) : null;
                if (m.type === 'loading') { if (p) this._loading(m.requestId, p, m.step); return; }
                if (m.type === 'loaded') { if (p) { p.step = null; p.loaded?.(); } return; }
                if (m.type === 'progress') { p && p.onProgress && p.onProgress(m.fraction, m.msg, m.detail); return; }
                if (m.type === 'result') { if (p) { this._finish(m.requestId, p); p.resolve(m.result); } return; }
                if (m.type === 'error') {
                    if (p) { this._finish(m.requestId, p); p.reject(Object.assign(new Error(m.error), { stack: m.stack })); }
                    else { this.log(`calib worker ${idx}: ${m.error}`, 'error'); reject(new Error(m.error)); }
                }
            });
            w.addEventListener('error', (ev) => {
                const err = new Error(`calib worker ${idx} failed: ${ev.message || 'load error'}`);
                for (const [id, p] of this.pending) if (p.workerIdx === idx) { this.pending.delete(id); p.loaded?.(); p.reject(err); }
                this.inFlight[idx] = 0;
                this.onBusyChange(this.pending.size > 0);
                reject(err);
            });
        });
    }

    /**
     * A request waits for its worker to load the solver (sba-solver-wasm, on first use): it fails
     * once the load hears nothing for startQuietMs. The worker is told, and stays usable.
     */
    _loading(requestId, p, step) {
        p.step = step;
        workerSpoke();
        if (p.loaded) return;
        const loaded = new Promise((resolve) => { p.loaded = resolve; });
        // Another request (intrinsics beside a bundle adjustment) keeps the worker's thread, and the load's news waits.
        const busy = () => [...this.pending.values()].some(q => q.workerIdx === p.workerIdx && !q.step);
        unlessQuiet(loaded, this.startQuietMs, () => p.step, busy).catch((e) => {
            if (this.pending.get(requestId) !== p) return;
            this.workers[p.workerIdx].postMessage({ type: 'giveUp', requestId });
            this._finish(requestId, p);
            p.reject(new Error(`the solver did not load: ${e.message}`));
        });
    }

    _finish(requestId, p) {
        p.loaded?.();
        this.pending.delete(requestId);
        this.inFlight[p.workerIdx] = Math.max(0, this.inFlight[p.workerIdx] - 1);
        this.onBusyChange(this.pending.size > 0);
    }

    /**
     * @param {string} type  intrinsics | extrinsics | reprojection | sba | ping
     * @param {object} payload
     * @param {{onProgress?:Function}} [opts]
     */
    async request(type, payload, opts = {}) {
        await this.init();
        let idx = 0;
        for (let i = 1; i < this.workers.length; i++) if (this.inFlight[i] < this.inFlight[idx]) idx = i;
        const requestId = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(requestId, { resolve, reject, onProgress: opts.onProgress, workerIdx: idx });
            this.inFlight[idx]++;
            this.onBusyChange(true);
            try { this.workers[idx].postMessage({ type, requestId, ...payload }); }
            catch (e) { this._finish(requestId, this.pending.get(requestId)); reject(e); }
        });
    }

    terminate() {
        for (const w of this.workers) w.terminate();
        this.workers = [];
        this.inFlight = [];
        this._ready = null;
        for (const [, p] of this.pending) { p.loaded?.(); p.reject(new Error('calib worker terminated')); }
        this.pending.clear();
        this.onBusyChange(false);
    }
}
