/**
 * loading/video.js — frame-accurate MP4 decoding with WebCodecs + mp4box.js.
 *
 * Two consumers:
 *   - Interactive display: `getFrame(i)` returns an ImageBitmap from an LRU
 *     cache, decoding from the preceding keyframe on a miss (only the frames
 *     in [i, i+lookahead] are bitmapped; every other VideoFrame is closed).
 *   - Batch detection: `iterateFrames(frames)` walks the wanted frames in ONE
 *     sequential pass over the file, GOP by GOP, with a single VideoDecoder
 *     that is never reconfigured, yielding raw VideoFrames for wanted frames
 *     and closing the rest immediately. Feeding is back-pressured on the
 *     consumer so memory stays bounded no matter how many frames are wanted.
 *
 * Frame indices are PRESENTATION order (cts-sorted). mp4box hands us samples
 * in decode order; for B-frame streams the two differ and we map between them.
 *
 * Open GOPs: a file can store frames after a keyframe that are shown before it. These LEADING
 * frames are predicted from the GOP before as well, so they decode only when that GOP went through
 * the decoder just before, with no flush or restart in between. Both paths keep to two rules: to
 * get a leading frame, start at the keyframe before its own; after a start, don't feed the leading
 * frames of the first GOP (given one without its references, a decoder drops it or fails for good:
 * "Decoding error."). And a start in such a file needs an empty decoder (_cleanStart): its
 * keyframes, unlike others, don't make the decoder forget what it had before.
 *
 * Globals: MP4Box, DataStream (lib/mp4box/mp4box.all.min.js).
 */

import { readSampleTable, completeSamples, trackDurationSec, CHUNK_SIZE } from './sample-table.js';
import { readFromServer } from './server-read.js';

const MAX_STREAM_GAP = 64;      // continue an open stream if the target is at most this many chunks ahead
const STREAM_WAIT_MS = 250;     // how long to wait for a target frame before feeding more / flushing
const REORDER_FEED = 6;         // chunks fed past the target so B-frame decoders emit it without a flush
const MAX_EXTRA_FEED = 16;      // chunks fed beyond that while the target stays away (no codec reorders deeper), before a flush settles it
const GOP_CACHE_MAX_BYTES = 96 * 1024 * 1024;   // per decoder: bytes of the current GOP kept in memory

export class OnDemandVideoDecoder {
    constructor(options = {}) {
        this.name = options.name || 'video';
        this.cacheSize = options.cacheSize || 30;
        this.lookahead = options.lookahead || 5;
        this.log = options.log || (() => {});
        this.cache = new Map();          // frameIdx -> ImageBitmap (LRU: insertion order)
        this.samples = [];               // decode order
        this.presentation = null;        // Int32Array frameIdx -> decodeIdx
        this.frameOfDecode = null;       // Int32Array decodeIdx -> frameIdx
        this.keyframes = [];             // decode indices of sync samples (ascending)
        this.hasBFrames = false;
        this.hasOpenGops = false;
        this.leading = null;             // Uint8Array decodeIdx -> 1 if it needs the GOP before its own (open GOP)
        this.tsToFrame = new Map();      // rounded cts(us) -> frameIdx
        this.decoder = null;
        this._fed = false;               // the decoder was given samples since it was last empty (new, flushed or reset)
        this.config = null;
        this.info = null;
        this._queue = Promise.resolve(); // serializes decode operations
        this._stream = null;             // open display stream: {nextDecode: next chunk to feed, nextOut: next presentation frame the decoder will emit}
        this._seeksWaiting = 0;          // getFrame() calls waiting for their turn in _queue
        this._waiters = new Map();       // frameIdx -> resolve(bool) for display requests
        this._keepLo = -1; this._keepHi = -1;   // presentation frames to bitmap when their output arrives
        this.bitmapScale = options.bitmapScale || 1;   // <1: cache display bitmaps at reduced resolution (many-camera sessions)
        this._closed = false;
        this.stats = { decoded: 0, bitmapped: 0, gops: 0, bytesRead: 0, restarts: 0, timeouts: 0, waitMs: 0, readMs: 0, bitmapMs: 0 };
    }

    // ------------------------------------------------------------------ init

    /** @param {string|File|Blob} source URL or File/Blob */
    async init(source) {
        if (typeof source === 'string') {
            this.url = source;
            const { response: head } = await readFromServer(source, { method: 'HEAD' });
            if (!head.ok) throw new Error(`HTTP ${head.status} for ${source}`);
            this.fileSize = parseInt(head.headers.get('Content-Length')) || 0;
            this.supportsRange = head.headers.get('Accept-Ranges') === 'bytes' && this.fileSize > 0;
            if (!this.supportsRange) {
                this.file = (await readFromServer(source)).body;
                this.fileSize = this.file.size;
                this.url = null;
            }
        } else {
            this.file = source;
            this.fileSize = source.size;
        }

        // Every sample, also from each fragment of a fragmented MP4 (sample-table.js)
        const { mp4, info, fragmented } = await readSampleTable(MP4Box,
            (offset, size) => this.readBytes(offset, size), this.fileSize, { chunkSize: CHUNK_SIZE });
        if (!info.videoTracks || info.videoTracks.length === 0) throw new Error('No video track');
        const track = info.videoTracks[0];
        const trak = mp4.getTrackById(track.id);
        const description = getCodecDescription(trak);
        const codec = track.codec.startsWith('vp08') ? 'vp8' : track.codec;
        this.config = { codec, codedWidth: track.video.width, codedHeight: track.video.height };
        if (description) this.config.description = description;
        // Prefer hardware but don't require it.
        this.config.hardwareAcceleration = 'no-preference';
        const support = await VideoDecoder.isConfigSupported(this.config);
        if (!support.supported) throw new Error(`Codec ${codec} not supported by this browser`);

        this._extractSamples(mp4, track);
        // A fragmented MP4's header gives no duration: the samples' durations do
        const duration = trackDurationSec(track, completeSamples(mp4.getTrackSamplesInfo(track.id), this.fileSize));
        const fps = duration > 0 ? this.samples.length / duration : 30;
        this.info = {
            codec, width: track.video.width, height: track.video.height,
            totalFrames: this.samples.length, keyframes: this.keyframes.length,
            duration, fps, hasBFrames: this.hasBFrames, fragmented,
            avgGop: this.samples.length / Math.max(1, this.keyframes.length),
        };
        mp4.flush();
        return this.info;
    }

    _extractSamples(mp4, track) {
        const infos = completeSamples(mp4.getTrackSamplesInfo(track.id), this.fileSize);   // not frames cut off at the end
        if (!infos || infos.length === 0) throw new Error('No samples in video track');
        const ts = track.timescale;
        this.samples = new Array(infos.length);
        for (let i = 0; i < infos.length; i++) {
            const s = infos[i];
            this.samples[i] = {
                offset: s.offset, size: s.size,
                cts: s.cts * 1e6 / ts, dts: s.dts * 1e6 / ts,
                duration: s.duration * 1e6 / ts,
                isKeyframe: !!s.is_sync,
            };
            if (s.is_sync) this.keyframes.push(i);
        }
        if (this.keyframes.length === 0 || this.keyframes[0] !== 0) {
            // Treat the first sample as a keyframe anyway; decoding will surface errors if not.
            this.keyframes.unshift(0);
            this.samples[0].isKeyframe = true;
        }
        const order = this.samples.map((_, i) => i).sort((a, b) => this.samples[a].cts - this.samples[b].cts || a - b);
        this.presentation = Int32Array.from(order);
        this.frameOfDecode = new Int32Array(order.length);
        for (let f = 0; f < order.length; f++) {
            this.frameOfDecode[order[f]] = f;
            if (order[f] !== f) this.hasBFrames = true;
            this.tsToFrame.set(Math.round(this.samples[order[f]].cts), f);
        }
        // In the first GOP there is none before: HEVC can have leading frames there that need only
        // their keyframe (the decoder drops the others), H.264 can't.
        this.leading = new Uint8Array(order.length);
        for (let g = this.config.codec.startsWith('avc') ? 0 : 1; g < this.keyframes.length; g++) {
            const [start, end] = this._gopRange(g);
            for (let d = start + 1; d <= end; d++) if (this.frameOfDecode[d] < this.frameOfDecode[start]) this.leading[d] = 1;
        }
        this.hasOpenGops = this.leading.includes(1);
    }

    get totalFrames() { return this.samples.length; }

    // -------------------------------------------------------------- byte I/O

    /** `signal`: ends the wait at once, with its reason as the error. */
    async readBytes(offset, size, signal) {
        const end = Math.min(offset + size, this.fileSize);
        this.stats.bytesRead += end - offset;
        if (this.url) {
            const { response, body } = await readFromServer(this.url, { headers: { Range: `bytes=${offset}-${end - 1}` }, signal });
            if (!response.ok) throw new Error(`Range request failed: HTTP ${response.status}`);
            return await body.arrayBuffer();
        }
        return await unlessAborted(this.file.slice(offset, end).arrayBuffer(), signal);   // a network drive can stall too
    }

    /**
     * Read sample payloads for decode indices [start, end]. Ranges inside one GOP are
     * served from a per-decoder byte cache of the whole GOP (one file read per GOP
     * instead of one per step — File.slice() round-trips cost tens of ms each when
     * 18 views step together).
     */
    async readSampleRange(start, end, signal) {
        const g = this._gopIndexOfDecode(start);
        const [gs, ge] = this._gopRange(g);
        if (end <= ge) {
            const first = this.samples[gs], lastS = this.samples[ge];
            const spanStart = Math.min(first.offset, lastS.offset);
            let spanEnd = 0;
            for (let i = gs; i <= ge; i++) spanEnd = Math.max(spanEnd, this.samples[i].offset + this.samples[i].size);
            if (spanEnd - spanStart <= GOP_CACHE_MAX_BYTES) {
                if (!this._gopBuf || this._gopBuf.gop !== g) {
                    this._gopBuf = { gop: g, base: spanStart, bytes: new Uint8Array(await this.readBytes(spanStart, spanEnd - spanStart, signal)) };
                }
                const out = new Array(end - start + 1);
                for (let i = start; i <= end; i++) {
                    const smp = this.samples[i];
                    const o = smp.offset - this._gopBuf.base;
                    out[i - start] = this._gopBuf.bytes.subarray(o, o + smp.size);
                }
                return out;
            }
        }
        return this._readSampleRangeDirect(start, end, signal);
    }

    async _readSampleRangeDirect(start, end, signal) {
        const out = new Array(end - start + 1);
        let regionStart = start;
        while (regionStart <= end) {
            let regionEnd = regionStart;
            let bytes = this.samples[regionStart].size;
            while (regionEnd < end) {
                const cur = this.samples[regionEnd], nxt = this.samples[regionEnd + 1];
                if (nxt.offset === cur.offset + cur.size) { regionEnd++; bytes += nxt.size; }
                else break;
            }
            const buf = new Uint8Array(await this.readBytes(this.samples[regionStart].offset, bytes, signal));
            let p = 0;
            for (let i = regionStart; i <= regionEnd; i++) {
                out[i - start] = buf.subarray(p, p + this.samples[i].size);
                p += this.samples[i].size;
            }
            regionStart = regionEnd + 1;
        }
        return out;
    }

    // ----------------------------------------------------------- GOP helpers

    /** Index into this.keyframes of the GOP containing decode index d. */
    _gopIndexOfDecode(d) {
        let lo = 0, hi = this.keyframes.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.keyframes[mid] <= d) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    _gopRange(gopIdx) {
        const start = this.keyframes[gopIdx];
        const end = gopIdx + 1 < this.keyframes.length ? this.keyframes[gopIdx + 1] - 1 : this.samples.length - 1;
        return [start, end];
    }

    /** The GOP to start at to decode the sample at decode index d. */
    _startGop(d) {
        const g = this._gopIndexOfDecode(d);
        return this.leading[d] && g > 0 ? g - 1 : g;
    }

    _frameOfTimestamp(ts) {
        const f = this.tsToFrame.get(Math.round(ts));
        if (f !== undefined) return f;
        // Fallback: nearest cts (should be rare — timestamps round-trip exactly in practice).
        let best = -1, bestDiff = Infinity;
        for (const [k, v] of this.tsToFrame) {
            const d = Math.abs(k - ts);
            if (d < bestDiff) { bestDiff = d; best = v; }
        }
        return best;
    }

    _ensureDecoder(onOutput, onError) {
        if (this.decoder && this.decoder.state !== 'closed') {
            this._onOutput = onOutput; this._onError = onError;
            return;
        }
        this._onOutput = onOutput; this._onError = onError;
        this.decoder = new VideoDecoder({
            output: (frame) => { this.stats.decoded++; this._onOutput && this._onOutput(frame); },
            error: (e) => { this._onError && this._onError(e); },
        });
        this.decoder.configure(this.config);
    }

    /** Give the decoder one sample, unless it is a leading frame of the GOP decoding started at (which ends at firstGopEnd). */
    _decodeSample(i, data, firstGopEnd) {
        if (this.leading[i] && i <= firstGopEnd) return;
        const s = this.samples[i];
        this._fed = true;
        this.decoder.decode(new EncodedVideoChunk({ type: s.isKeyframe ? 'key' : 'delta', timestamp: s.cts, duration: s.duration, data }));
    }

    /** Before feeding from a keyframe on: empty the decoder if the file has open GOPs and samples from elsewhere are in it. */
    _cleanStart() {
        if (!this.hasOpenGops || !this._fed) return;
        this.decoder.reset();
        this.decoder.configure(this.config);
        this._fed = false;
    }

    _resetDecoder() {
        this._fed = false;
        if (this.decoder) { try { this.decoder.close(); } catch (e) { /* ignore */ } }
        this.decoder = null;
        this._stream = null;
    }

    _run(fn) {
        const p = this._queue.then(fn, fn);
        this._queue = p.catch(() => {});
        return p;
    }

    // ------------------------------------------------------ interactive path

    /**
     * Get frame `frameIdx` as an ImageBitmap (cached). Returns null if out of range, or when the
     * decoder is closed meanwhile (another session was opened).
     * @returns {Promise<{bitmap: ImageBitmap, fromCache: boolean}|null>}
     */
    async getFrame(frameIdx) {
        if (this._closed || frameIdx < 0 || frameIdx >= this.samples.length) return null;
        this._pinned = frameIdx;   // never evict the frame the caller is about to draw
        const hit = this._cacheGet(frameIdx);
        if (hit) return { bitmap: hit, fromCache: true };
        this._seeksWaiting++;
        return this._run(async () => {
            this._seeksWaiting--;
            if (this._closed) return null;
            const again = this._cacheGet(frameIdx);
            if (again) return { bitmap: again, fromCache: true };
            try { await this._decodeForDisplay(frameIdx); }
            catch (e) { if (this._closed) return null; throw e; }
            const bmp = this._cacheGet(frameIdx);
            if (!bmp && !this._closed) this.log(`${this.name}: frame ${frameIdx} could not be decoded`, 'warn');
            return bmp ? { bitmap: bmp, fromCache: false } : null;
        });
    }

    /**
     * Streaming display decode. The decoder is kept OPEN between calls: when the
     * requested frame is ahead of the last chunk we fed (playback, stepping), only
     * the missing chunks are fed — one decode per frame instead of a decode from
     * the keyframe. A backward or far seek restarts at the preceding keyframe (a leading
     * frame of an open GOP: at the one before that).
     * We never flush() (that would force a keyframe restart) unless the target has not
     * arrived with MAX_EXTRA_FEED more chunks than it should take, or the file has ended:
     * then we flush once and restart next time.
     */
    async _decodeForDisplay(frameIdx) {
        const d = this.presentation[frameIdx];
        const [gopStart, gopEnd] = this._gopRange(this._startGop(d));
        const last = this.samples.length - 1;
        // Continue the open stream when the wanted PRESENTATION frame has not been emitted yet
        // (outputs arrive in presentation order regardless of B-frame decode order).
        const st = this._stream;
        const canContinue = st && this.decoder && this.decoder.state === 'configured' &&
            frameIdx >= st.nextOut && frameIdx - st.nextOut <= MAX_STREAM_GAP && st.nextDecode <= last;
        if (!canContinue) {
            if (this.leading[d] && d <= gopEnd) return;   // the file doesn't have the frames it needs
            this._stream = { nextDecode: gopStart, nextOut: this.frameOfDecode[gopStart], firstGopEnd: gopEnd };
            this.stats.restarts++;
        }
        if (this._reorderFeed === undefined) this._reorderFeed = this.hasBFrames ? REORDER_FEED : 1;
        const reorder = this._reorderFeed;   // learned: grows when the decoder holds frames longer than expected
        // Keep everything the decoder will emit from the target onwards (lookahead + reorder
        // depth): those are the frames playback asks for next, and discarding them would
        // force a restart from the keyframe.
        const keepLo = frameIdx, keepHi = Math.min(last, frameIdx + this.lookahead);
        this._keepLo = keepLo; this._keepHi = Math.min(last, keepHi + reorder + 2);
        this._installDisplayHandler();
        if (!canContinue) this._cleanStart();
        let waiter;
        const arrived = new Promise((resolve) => { waiter = resolve; });
        this._waiters.set(frameIdx, waiter);
        try {
            // Feed at least up to the target's chunk (+ reorder depth); if the decoder still holds
            // the frame, feed a few more chunks; only flush when the stream has no chunks left.
            let feedTo = Math.min(last, Math.max(this.presentation[frameIdx], this.presentation[keepHi]) + reorder);
            const feedLimit = Math.min(last, feedTo + MAX_EXTRA_FEED);
            let done = false;
            const tStart = performance.now();
            while (!done) {
                if (this._stream.nextDecode <= feedTo) {
                    const from = this._stream.nextDecode;
                    const tr = performance.now();
                    const data = await this.readSampleRange(from, feedTo);
                    this.stats.readMs += performance.now() - tr;
                    for (let i = from; i <= feedTo; i++) this._decodeSample(i, data[i - from], this._stream.firstGopEnd);
                    this._stream.nextDecode = feedTo + 1;
                }
                const tw = performance.now();
                const got = await Promise.race([arrived, new Promise(r => setTimeout(() => r('timeout'), STREAM_WAIT_MS))]);
                this.stats.waitMs += performance.now() - tw;
                if (got !== 'timeout') { done = true; break; }
                // Still chewing through queued chunks (big restart under load): keep waiting, don't feed more.
                if (this.decoder && this.decoder.decodeQueueSize > 0) { if (performance.now() - tStart > 60000) throw new Error('decoder stalled'); continue; }
                this.stats.timeouts++;
                if (this._stream.nextDecode <= feedLimit) {
                    // Decoder output delay is deeper than assumed: feed more now and remember for next time.
                    this._reorderFeed = Math.min(16, this._reorderFeed + 4);
                    this._keepHi = Math.min(last, keepHi + this._reorderFeed + 2);
                    feedTo = Math.min(feedLimit, this._stream.nextDecode + 4);
                } else {
                    try { await this.decoder.flush(); this._fed = false; } catch (_) { /* handled by error cb */ }
                    this._stream = null;
                    await Promise.race([arrived, new Promise(r => setTimeout(r, 200))]);
                    done = true;
                }
            }
        } catch (e) {
            this._waiters.delete(frameIdx);
            this._resetDecoder();
            throw e;
        }
        this._waiters.delete(frameIdx);
    }

    /** Route decoder outputs for the display path: bitmap wanted frames, close the rest. */
    _installDisplayHandler() {
        this._ensureDecoder((frame) => {
            const f = this._frameOfTimestamp(frame.timestamp);
            if (this._stream) this._stream.nextOut = f + 1;
            const w = this._waiters.get(f);
            if (f >= this._keepLo && f <= this._keepHi && !this.cache.has(f)) {
                const opts = this.bitmapScale < 1
                    ? { resizeWidth: Math.round(frame.displayWidth * this.bitmapScale), resizeHeight: Math.round(frame.displayHeight * this.bitmapScale), resizeQuality: 'low' }
                    : undefined;
                const tb = performance.now();
                createImageBitmap(frame, opts).then((bmp) => {
                    this.stats.bitmapMs += performance.now() - tb;
                    this._cachePut(f, bmp);
                    this.stats.bitmapped++;
                    if (w) w(true);
                }).catch(() => { if (w) w(false); }).finally(() => frame.close());
            } else {
                frame.close();
                if (w) w(false);
            }
        }, (e) => {
            this.log(`${this.name}: decoder error: ${e.message || e}`, 'warn');
            this._resetDecoder();
            for (const w of this._waiters.values()) w(false);
            this._waiters.clear();
        });
    }

    /** Invalidate the open display stream (batch decode or errors). */
    _closeStream() {
        this._stream = null;
        this._keepLo = -1; this._keepHi = -1;
        for (const w of this._waiters.values()) w(false);
        this._waiters.clear();
    }

    _cacheGet(f) {
        const b = this.cache.get(f);
        if (!b) return null;
        this.cache.delete(f); this.cache.set(f, b);   // refresh LRU position
        return b;
    }

    _cachePut(f, bmp) {
        if (this.cache.has(f)) { this.cache.get(f).close(); this.cache.delete(f); }
        while (this.cache.size >= this.cacheSize) {
            let victim = null;
            for (const k of this.cache.keys()) { if (k !== this._pinned) { victim = k; break; } }
            if (victim === null) break;
            this.cache.get(victim).close();
            this.cache.delete(victim);
        }
        this.cache.set(f, bmp);
    }

    // ------------------------------------------------------------ batch path

    /**
     * Sequentially decode exactly the frames in `frames` (any order; deduped)
     * in one pass. Yields {frame, videoFrame} in ascending frame order; the
     * CONSUMER MUST call videoFrame.close(). Feeding is paused while more than
     * `maxPending` wanted frames are waiting to be consumed.
     *
     * @param {Iterable<number>} frames
     * @param {{maxPending?:number, signal?:AbortSignal}} [opts] signal: stop, at once also while
     *   a read of the video or a seek before this one is stuck
     */
    async *iterateFrames(frames, opts = {}) {
        const maxPending = opts.maxPending ?? 3;
        const signal = opts.signal;
        const wanted = Array.from(new Set(frames)).filter(f => f >= 0 && f < this.samples.length).sort((a, b) => a - b);
        if (wanted.length === 0) return;

        // Group wanted frames by GOP (in decode order of their keyframes).
        const byGop = new Map();
        for (const f of wanted) {
            const d = this.presentation[f];
            const g = this._gopIndexOfDecode(d);
            let entry = byGop.get(g);
            if (!entry) { entry = { maxDecode: d, frames: [], leading: false }; byGop.set(g, entry); }
            entry.frames.push(f);
            if (d > entry.maxDecode) entry.maxDecode = d;
            if (this.leading[d]) entry.leading = true;
        }
        const gops = Array.from(byGop.keys()).sort((a, b) => a - b);

        for (let k = 0; k < gops.length;) {
            if (signal?.aborted) return;
            // Serialize with interactive decodes: hold the queue until the decoder is flushed.
            let release;
            const held = new Promise(r => { release = r; });
            const acquired = new Promise(r => { this._queue = this._queue.then(() => { r(); return held; }, () => { r(); return held; }); });
            try {
                await unlessAborted(acquired, signal);
                k = yield* this._iterateRun(gops, k, byGop, maxPending, signal);
            } catch (e) {
                if (signal?.aborted) return;
                throw e;
            } finally {
                release();
            }
        }
    }

    /**
     * Decode the wanted frames of GOP gops[k] and flush. When leading frames of the next GOP are
     * wanted it goes on into that one without the flush, as they need this one in the decoder, and
     * so on; but not while a seek is waiting, which then costs decoding one GOP again.
     * @returns {number} index into gops of the first GOP not decoded
     */
    async *_iterateRun(gops, k, byGop, maxPending, signal) {
        this._closeStream();
        const wantedSet = new Set();   // of the GOPs opened so far
        const pending = [];     // {frame, videoFrame} awaiting yield
        let flushDone = false, error = null, notify = null;
        const wake = () => { if (notify) { const n = notify; notify = null; n(); } };
        const waitEvent = () => new Promise(r => { notify = r; });

        this._ensureDecoder((frame) => {
            const f = this._frameOfTimestamp(frame.timestamp);
            if (wantedSet.has(f)) {
                wantedSet.delete(f);
                pending.push({ frame: f, videoFrame: frame });
            } else {
                frame.close();
            }
            wake();
        }, (e) => { error = e; this._resetDecoder(); wake(); });
        this.decoder.ondequeue = wake;
        this._cleanStart();

        let g, start, end, i, data;   // the GOP being fed, its samples [start, end], the next one to feed, their bytes
        const openGop = async (gop) => {
            g = gop;
            [start, end] = this._gopRange(g);
            if (g === gops[k]) {
                const entry = byGop.get(g);
                for (const f of entry.frames) wantedSet.add(f);
                if (!this.hasBFrames) end = Math.min(end, entry.maxDecode);
            }
            i = start;
            data = await this.readSampleRange(start, end, signal);
        };
        const nextNeedsThis = () => gops[k + 1] === g + 1 && byGop.get(g + 1).leading;
        let flushStarted = false;
        try {
            await openGop(byGop.get(gops[k]).leading && gops[k] > 0 ? gops[k] - 1 : gops[k]);
            const firstGopEnd = end;
            while (true) {
                if (error) throw error;
                if (signal?.aborted) break;
                if (pending.length) {
                    // Yield in ascending presentation order for what we have.
                    pending.sort((a, b) => a.frame - b.frame);
                    const item = pending.shift();
                    yield item;
                    continue;
                }
                if (i <= end) {
                    if (this.decoder.decodeQueueSize < 6 && pending.length < maxPending) {
                        this._decodeSample(i, data[i - start], firstGopEnd);
                        i++;
                        continue;
                    }
                    await waitEvent();
                    continue;
                }
                if (g < gops[k]) { await openGop(gops[k]); continue; }
                if (!flushStarted && !this._seeksWaiting && nextNeedsThis()) {
                    this.stats.gops++;
                    k++;
                    await openGop(gops[k]);
                    continue;
                }
                if (!flushStarted) {
                    flushStarted = true;
                    this.decoder.flush().then(() => { this._fed = false; flushDone = true; wake(); }, (e) => { error = e; wake(); });
                }
                if (flushDone) break;
                await waitEvent();
            }
        } finally {
            for (const p of pending) p.videoFrame.close();
            if (this.decoder) this.decoder.ondequeue = null;
            if (signal?.aborted) this._resetDecoder();
        }
        this.stats.gops++;
        return k + 1;
    }

    // ----------------------------------------------------------------- misc

    close() {
        this._closed = true;
        this._gopBuf = null;
        this._resetDecoder();
        for (const b of this.cache.values()) b.close();
        this.cache.clear();
    }
}

/** `promise`, or the signal's reason as an error as soon as it is aborted. */
function unlessAborted(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        signal.addEventListener('abort', stop, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}

function getCodecDescription(trak) {
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box) {
            const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
            box.write(stream);
            return new Uint8Array(stream.buffer, 8);
        }
    }
    return null;
}

// ==========================================================================
// VideoController — synchronized multi-view display, playback, zoom/pan.
// ==========================================================================

export class VideoController {
    /**
     * @param {object} state app state: views[], currentFrame, totalFrames, fps, isPlaying
     * @param {object} callbacks {onFrameRendered(frame, seekMs), onFrameUnread(frame, [{name, error}]), drawOverlays(frame), onPlaybackStateChange(bool), onKey(e)->bool, log}
     */
    constructor(state, callbacks = {}) {
        this.state = state;
        this.callbacks = callbacks;
        this.zoomState = {};
        this._seekChain = Promise.resolve();
        this._pendingSeek = null;
        this._seeking = false;
        this._playTimer = null;
        this._seekSeq = 0;
    }

    /** Seek all views to `frameIdx`, render, draw overlays. Coalesces rapid calls. */
    seekToFrame(frameIdx) {
        if (!this.state.views.length) return Promise.resolve();
        frameIdx = Math.max(0, Math.min(frameIdx | 0, this.state.totalFrames - 1));
        this.state.currentFrame = frameIdx;
        this._pendingSeek = frameIdx;
        if (this._seeking) return this._seekChain;
        this._seekChain = this._drain();
        return this._seekChain;
    }

    /** The session was closed: forget the seek in progress. Its frames are not drawn, and the next session's seeks don't wait for it. */
    abandonSeek() {
        this._seekSeq++;
        this._seeking = false;
        this._pendingSeek = null;
    }

    async _drain() {
        const seq = ++this._seekSeq;
        this._seeking = true;
        try {
            while (this._pendingSeek !== null) {
                const target = this._pendingSeek;
                this._pendingSeek = null;
                const t0 = performance.now();
                const unread = [];   // views whose video could not be read there: left blank, and the next seek tries again
                const results = await Promise.all(this.state.views.map(v => v.decoder.getFrame(target).catch((error) => { unread.push({ name: v.name, error }); return null; })));
                if (this._seekSeq !== seq) return;   // abandoned: another session was opened
                if (unread.length) {
                    if (this.state.isPlaying) this.stopPlayback();
                    this.callbacks.onFrameUnread && this.callbacks.onFrameUnread(target, unread);
                }
                // If a newer seek arrived, skip rendering this one.
                if (this._pendingSeek !== null && this._pendingSeek !== target) continue;
                for (let i = 0; i < this.state.views.length; i++) {
                    const view = this.state.views[i];
                    const r = results[i];
                    if (r && r.bitmap) {
                        try {
                            view.ctx.clearRect(0, 0, view.canvas.width, view.canvas.height);
                            view.ctx.drawImage(r.bitmap, 0, 0, view.canvas.width, view.canvas.height);
                            view.lastBitmap = r.bitmap;
                        } catch (e) { /* bitmap evicted between fetch and draw: keep the previous image */ }
                    } else {
                        // Not the picture of another frame under this one's number
                        view.ctx.clearRect(0, 0, view.canvas.width, view.canvas.height);
                        view.lastBitmap = null;
                    }
                }
                this.state.currentFrame = target;
                this.callbacks.drawOverlays && this.callbacks.drawOverlays(target);
                this.callbacks.onFrameRendered && this.callbacks.onFrameRendered(target, performance.now() - t0);
            }
        } finally {
            if (this._seekSeq === seq) this._seeking = false;
        }
    }

    /** Redraw the current frame's cached bitmaps + overlays without decoding (e.g. overlay toggles). */
    redraw() {
        for (const view of this.state.views) {
            if (view.lastBitmap) {
                view.ctx.clearRect(0, 0, view.canvas.width, view.canvas.height);
                try { view.ctx.drawImage(view.lastBitmap, 0, 0, view.canvas.width, view.canvas.height); } catch (e) { /* bitmap may be closed */ }
            }
        }
        this.callbacks.drawOverlays && this.callbacks.drawOverlays(this.state.currentFrame);
    }

    // ---- playback
    togglePlayback() { this.state.isPlaying ? this.stopPlayback() : this.startPlayback(); }

    startPlayback() {
        if (!this.state.views.length || this.state.isPlaying) return;
        this.state.isPlaying = true;
        this.callbacks.onPlaybackStateChange && this.callbacks.onPlaybackStateChange(true);
        const interval = 1000 / (this.state.fps || 30);
        let busy = false;
        this._playTimer = setInterval(async () => {
            if (busy) return;
            busy = true;
            let next = this.state.currentFrame + 1;
            if (next >= this.state.totalFrames) next = 0;
            await this.seekToFrame(next);
            busy = false;
        }, interval);
    }

    stopPlayback() {
        this.state.isPlaying = false;
        if (this._playTimer) { clearInterval(this._playTimer); this._playTimer = null; }
        this.callbacks.onPlaybackStateChange && this.callbacks.onPlaybackStateChange(false);
    }

    // ---- seekbar
    setupSeekbar(seekbar, updateVisual) {
        let scrubbing = false;
        const frameAt = (e) => {
            const rect = seekbar.getBoundingClientRect();
            const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
            return Math.round((x / rect.width) * Math.max(0, this.state.totalFrames - 1));
        };
        seekbar.addEventListener('mousedown', (e) => {
            e.preventDefault();
            scrubbing = true;
            document.body.style.userSelect = 'none';
            const f = frameAt(e);
            updateVisual && updateVisual(f);
            this.seekToFrame(f);
        });
        document.addEventListener('mousemove', (e) => {
            if (!scrubbing) return;
            const f = frameAt(e);
            updateVisual && updateVisual(f);
            this.seekToFrame(f);
        });
        document.addEventListener('mouseup', () => {
            if (scrubbing) document.body.style.userSelect = '';
            scrubbing = false;
        });
    }

    // ---- keyboard
    setupKeyboardHandlers() {
        document.addEventListener('keydown', (e) => {
            if (!this.state.views.length) return;
            const tag = e.target.tagName;
            if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
            if (this.callbacks.onKey && this.callbacks.onKey(e)) { e.preventDefault(); return; }
            let delta = 0;
            switch (e.key) {
                case 'ArrowLeft': delta = -1; break;
                case 'ArrowRight': delta = 1; break;
                case 'ArrowUp': delta = 10; break;
                case 'ArrowDown': delta = -10; break;
                case ' ': this.togglePlayback(); e.preventDefault(); return;
                case 'Home': this.seekToFrame(0); e.preventDefault(); return;
                case 'End': this.seekToFrame(this.state.totalFrames - 1); e.preventDefault(); return;
                case '+': case '=': this.zoomAll(1.2); e.preventDefault(); return;
                case '-': case '_': this.zoomAll(1 / 1.2); e.preventDefault(); return;
                case '0': this.resetAllZoom(); e.preventDefault(); return;
                default: break;
            }
            if (delta !== 0) { this.seekToFrame(this.state.currentFrame + delta); e.preventDefault(); }
        });
    }

    // ---- zoom / pan (CSS transform on the canvas)
    _zs(name) {
        if (!this.zoomState[name]) this.zoomState[name] = { scale: 1, panX: 0, panY: 0 };
        return this.zoomState[name];
    }

    applyZoom(name) {
        const view = this.state.views.find(v => v.name === name);
        if (!view) return;
        const zs = this._zs(name);
        const cell = view.canvas.closest('.video-cell');
        if (cell) cell.classList.toggle('zoomed', zs.scale > 1);
        view.canvas.style.transform = `scale(${zs.scale}) translate(${zs.panX}px, ${zs.panY}px)`;
    }

    zoomView(name, factor) {
        const zs = this._zs(name);
        zs.scale = Math.max(1, Math.min(10, zs.scale * factor));
        if (zs.scale === 1) { zs.panX = 0; zs.panY = 0; }
        this.applyZoom(name);
    }

    zoomAll(factor) { for (const v of this.state.views) this.zoomView(v.name, factor); }

    resetAllZoom() {
        for (const v of this.state.views) { this.zoomState[v.name] = { scale: 1, panX: 0, panY: 0 }; this.applyZoom(v.name); }
    }

    setupZoomHandlers(name, canvas) {
        const cell = canvas.closest('.video-cell');
        this._zs(name);
        cell.addEventListener('wheel', (e) => {
            e.preventDefault();
            this.zoomView(name, e.deltaY < 0 ? 1.15 : 1 / 1.15);
        }, { passive: false });
        let panning = false, sx = 0, sy = 0, px0 = 0, py0 = 0;
        cell.addEventListener('mousedown', (e) => {
            const zs = this._zs(name);
            if (zs.scale > 1) {
                panning = true; cell.classList.add('panning');
                sx = e.clientX; sy = e.clientY; px0 = zs.panX; py0 = zs.panY;
                e.preventDefault();
            }
        });
        document.addEventListener('mousemove', (e) => {
            if (!panning) return;
            const zs = this._zs(name);
            const view = this.state.views.find(v => v.name === name);
            const rect = canvas.getBoundingClientRect();
            const cssScale = rect.width / (view.canvas.width * zs.scale);
            const dx = (e.clientX - sx) / zs.scale / cssScale;
            const dy = (e.clientY - sy) / zs.scale / cssScale;
            const maxX = view.canvas.width * (1 - 1 / zs.scale) / 2;
            const maxY = view.canvas.height * (1 - 1 / zs.scale) / 2;
            zs.panX = Math.max(-maxX, Math.min(maxX, px0 + dx));
            zs.panY = Math.max(-maxY, Math.min(maxY, py0 + dy));
            this.applyZoom(name);
        });
        document.addEventListener('mouseup', () => { if (panning) { panning = false; cell.classList.remove('panning'); } });
        cell.addEventListener('dblclick', (e) => {
            this.zoomState[name] = { scale: 1, panX: 0, panY: 0 };
            this.applyZoom(name);
            e.preventDefault();
        });
    }
}
