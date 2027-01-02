/**
 * tests/e2e/open-gop-frames.mjs — every frame of a video with open GOPs is decoded, in batch and on
 * screen, and images that can't be are counted and named.
 *
 * In an open GOP, B-frames shown before a keyframe are stored after it and need the GOP before it
 * (HEVC: RASL pictures after a CRA; x264's open-gop: the same, and its keyframes are not IDR). The
 * decoder was flushed at the end of each GOP, so batch detection skipped those frames in HEVC and
 * stopped at the second keyframe in H.264, and said nothing on screen. A seek to one fed the
 * decoder the rest of the file before it gave up.
 *
 * Videos whose frames show their own number (tests/cli/barcode-video.mjs), with closed and open
 * GOPs, and one cut at an open keyframe, whose first frames nothing can decode:
 *   1. iterateFrames: every frame, in order, showing its number, each decoded once, by a decoder
 *      configured once; a few frames cost at most the GOP before their own; a consumer that stops
 *      taking frames stops the decoding.
 *   2. getFrame: straight to each frame around the keyframes with a new decoder, each frame in turn,
 *      then jumps back and forth with one decoder.
 *   3. getFrame during iterateFrames: both get their frames, and the seek doesn't wait for the end.
 *   4. The app on a session with the cut video: batch detection says in the log, in the stage's
 *      status and above the table how many images were not read, and of which camera; the frame that
 *      can't be decoded is blank on screen. With only whole videos it says none of that.
 *
 * Playwright's Chromium decodes H.264 only. HEVC needs Google Chrome on a computer that decodes it
 * (any Mac): CHANNEL=chrome. Where it can't be decoded the HEVC videos are skipped, and it says so.
 *
 * Run: node tests/e2e/open-gop-frames.mjs   (env: BASE, CHANNEL=chrome, HEADFUL=1, VERBOSE=1). Needs ffmpeg with libx264 and libx265.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { serve, reporter, openApp, opened, detect, pickFolder, folders, banner, logText } from './session-helpers.mjs';
import { makeBarcodeVideo, cutBarcodeVideo, readBarcode, W, H } from '../cli/barcode-video.mjs';

const N = 120, GOP = 24, SCALE = 4;
const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL, ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}) });
const t = reporter();
const disk = folders();
const dir = disk.make('videos', []);

/** In the page: window.probe, to open a video and run the decoder on it. Pictures come back W x H, gray, as base64. */
const installProbe = (page) => page.evaluate(async ({ W, H }) => {
    const { OnDemandVideoDecoder } = await import('./loading/video.js');
    const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d', { willReadFrequently: true });
    const picture = (img) => {
        ctx.clearRect(0, 0, W, H); ctx.drawImage(img, 0, 0, W, H);
        const rgba = ctx.getImageData(0, 0, W, H).data, g = new Uint8Array(W * H);
        for (let i = 0; i < g.length; i++) g[i] = rgba[4 * i + 1];
        return btoa(String.fromCharCode.apply(null, g));
    };
    let configured = 0;
    const configure = VideoDecoder.prototype.configure;
    VideoDecoder.prototype.configure = function (...a) { configured++; return configure.apply(this, a); };
    const open = async () => { const d = new OnDemandVideoDecoder({ name: 'probe', cacheSize: 24, lookahead: 8 }); await d.init(window.clip); return d; };
    const seek = async (d, frame) => {
        const t0 = performance.now();
        const r = await d.getFrame(frame).catch(() => null);
        return { frame, b64: r && picture(r.bitmap), ms: performance.now() - t0 };
    };
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    window.probe = {
        /** Open the video for what follows: its frame count, or null if this browser can't decode it. */
        async load(b64) {
            window.clip = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'clip.mp4');
            try { const d = await open(); const n = d.totalFrames; d.close(); return n; } catch (e) { if (/not supported/.test(e.message)) return null; throw e; }
        },
        /** iterateFrames(frames). pauseAt: stop taking frames there for a moment. seekAt: {at, to}: getFrame(to) when frame `at` comes. */
        async batch(frames, { pauseAt = -1, seekAt = null } = {}) {
            const d = await open();
            const out = { got: [], error: null, ahead: null, seek: null };
            configured = 0;
            let seeking = null;
            try {
                for await (const { frame, videoFrame } of d.iterateFrames(frames, { maxPending: 2 })) {
                    out.got.push({ frame, b64: picture(videoFrame) });
                    videoFrame.close();
                    if (frame === pauseAt) { await sleep(400); out.ahead = d.stats.decoded - out.got.length; }
                    if (seekAt && frame === seekAt.at) seeking = seek(d, seekAt.to).then((r) => { out.seek = { ...r, after: out.got.length }; });
                }
            } catch (e) { out.error = e.message; }
            await seeking;
            Object.assign(out, { decoded: d.stats.decoded, configured });
            d.close();
            return out;
        },
        /** getFrame of each frame in turn, with one decoder or with a new one for each. */
        async seeks(frames, { fresh = false } = {}) {
            const out = [];
            let d = null;
            for (const f of frames) {
                if (fresh || !d) { if (d) d.close(); d = await open(); }
                out.push(await seek(d, f));
            }
            d.close();
            return out;
        },
    };
}, { W, H });

const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
const shown = (b64) => (b64 ? readBarcode(Uint8Array.from(Buffer.from(b64, 'base64'))) : null);
/** What is wrong with these pictures: [{frame, b64}] must be `frames`, each showing its own number (+ offset). '' if nothing. */
function wrong(got, frames, offset = 0) {
    const have = new Set(got.filter(g => g.b64).map(g => g.frame));
    const missing = frames.filter(f => !have.has(f)), other = got.filter(g => g.b64 && shown(g.b64) !== g.frame + offset);
    const parts = [];
    if (missing.length) parts.push(`${missing.length} missing: ${missing.slice(0, 14).join(' ')}${missing.length > 14 ? ' …' : ''}`);
    if (other.length) parts.push(`another picture: ${other.slice(0, 8).map(g => `${g.frame} shows ${shown(g.b64)}`).join(', ')}`);
    if (got.some((g, i) => i && g.frame <= got[i - 1].frame)) parts.push('not in order');
    return parts.join('; ');
}

try {
    const page = await openApp(browser, base);
    await installProbe(page);
    console.log(`${process.env.CHANNEL || 'chromium'} ${browser.version()}`);

    for (const codec of ['h264', 'hevc']) for (const kind of ['closed', 'open', 'cut']) {
        const name = `${codec}, ${kind === 'cut' ? 'cut at an open keyframe' : `${kind} GOPs`}`;
        await t.scenario(name, async () => {
            const file = path.join(dir, `${codec}-${kind}.mp4`);
            if (kind === 'cut') cutBarcodeVideo(path.join(dir, `${codec}-open.mp4`), file, (GOP + 0.5) / 30 - 0.1);
            else await makeBarcodeVideo(file, { n: N, codec, openGop: kind === 'open', scale: SCALE });
            const n = await page.evaluate((b64) => window.probe.load(b64), fs.readFileSync(file).toString('base64'));
            if (n === null) {
                if (codec === 'h264' || (process.env.CHANNEL === 'chrome' && process.platform === 'darwin')) throw new Error('this browser should decode it, but says it does not');
                console.log(`      SKIPPED ${name}: this browser does not decode it (HEVC: CHANNEL=chrome on a Mac)`);
                return;
            }
            const offset = N - n;   // the cut one starts later
            t.check(kind === 'cut' ? offset > 0 && offset < GOP : offset === 0, `${name}: ${n} frames`);
            const bad = kind === 'cut' ? range(0, GOP - offset) : [];   // shown before the first keyframe
            const good = range(bad.length, n);
            const batch = (frames, o) => page.evaluate(([frames, o]) => window.probe.batch(frames, o), [frames, o]);
            const seeks = (frames, o) => page.evaluate(([frames, o]) => window.probe.seeks(frames, o), [frames, o]);

            const all = await batch(range(0, n), { pauseAt: 60 });
            t.check(!all.error && !wrong(all.got, good, offset), `${name}: batch gets every frame${bad.length ? ` but the first ${bad.length}` : ''}, in order, with its own number`, all.error || wrong(all.got, good, offset));
            t.check(all.decoded <= n && all.configured === 1, `${name}: ... in one pass, each decoded once, the decoder configured once`, { decoded: all.decoded, configured: all.configured });
            t.check(all.ahead !== null && all.ahead <= 24, `${name}: ... and the decoder waits for a consumer that stops (${all.ahead} frames ahead)`);

            const last = GOP * 3 - offset;   // a keyframe; the frame before it is a leading one in an open GOP
            for (const frames of [[last - 1], [last], range(0, n).filter(f => f % 10 === 3)]) {
                const some = await batch(frames), gops = frames.length > 1 ? N / GOP : 2;
                t.check(!some.error && !wrong(some.got, frames, offset) && some.decoded <= gops * GOP, `${name}: batch of ${frames.length > 1 ? 'every tenth frame' : `frame ${frames[0]} alone`} gets ${frames.length > 1 ? 'them' : 'it'} (${some.decoded} decoded)`, some.error || wrong(some.got, frames, offset) || some.decoded);
            }

            const near = good.filter(f => (f + offset + 4) % GOP < 6);   // from 4 before a keyframe to 1 after
            const direct = await seeks(near, { fresh: true });
            const slow = direct.filter(r => r.ms > 2000);
            t.check(!wrong(direct, near, offset) && !slow.length, `${name}: on screen, straight to each of ${near.length} frames around the keyframes`, wrong(direct, near, offset) || slow.map(r => `${r.frame}: ${Math.round(r.ms)} ms`));
            const steps = await seeks(good);
            t.check(!wrong(steps, good, offset), `${name}: on screen, one frame after the other`, wrong(steps, good, offset));
            let x = 7;
            const jumps = Array.from({ length: 80 }, () => good[(x = (x * 73 + 41) % 1009) % good.length]);
            const jumped = await seeks(jumps);
            const lost = jumped.filter(r => shown(r.b64) !== r.frame + offset);
            t.check(!lost.length, `${name}: on screen, ${jumps.length} jumps back and forth`, lost.map(r => `${r.frame} shows ${shown(r.b64)}`).join(', '));
            if (bad.length) {
                const none = await seeks(bad, { fresh: true });
                t.check(none.every(r => !r.b64 && r.ms < 5000), `${name}: on screen, the first ${bad.length} frames come to nothing, and soon`, none.map(r => `${r.frame}: ${r.b64 ? `shows ${shown(r.b64)}` : 'nothing'} after ${Math.round(r.ms)} ms`));
            }

            for (const to of [last - 1, n - 2]) {
                const both = await batch(range(0, n), { seekAt: { at: 30, to } });
                t.check(!both.error && !wrong(both.got, good, offset) && shown(both.seek?.b64) === to + offset, `${name}: a seek to ${to} during the batch: both get their frames`, both.error || wrong(both.got, good, offset) || { seek: shown(both.seek?.b64) });
                t.check(both.seek?.after <= 30 + 2 * GOP, `${name}: ... the seek after ${both.seek?.after} of ${good.length} batch frames`);
            }
        });
    }
    t.check(!page.errors.length, 'no page error', page.errors);
    await page.close();

    // ---- the app
    const session = (name, cams) => { const d = disk.make(name, []); for (const [cam, file] of Object.entries(cams)) fs.copyFileSync(path.join(dir, file), path.join(d, `${cam}.mp4`)); return d; };
    const look = (page) => page.evaluate(() => {
        const { views, detections } = window.__calibrat3.state;
        const blank = (c) => !c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some(v => v);
        return { status: document.getElementById('stage2Status').textContent, summary: document.getElementById('detectionSummary').textContent, title: document.getElementById('detectionSummary').title,
            blank: views.map(v => blank(v.canvas)), unread: views.map((_, v) => detections.frames().filter(f => detections.get(f, v) === null)) };
    });
    const run = async (folder) => {
        const page = await openApp(browser, base);
        await pickFolder(page, folder); await opened(page);
        await page.check('#allFramesCheck');
        await detect(page);
        return page;
    };
    await t.scenario('the app, with a camera whose first frames cannot be decoded', async () => {
        const page = await run(session('cut_session', { camA: 'h264-closed.mp4', camB: 'h264-cut.mp4' }));
        const s = await look(page), log = await logText(page);
        t.check(JSON.stringify(s.unread) === '[[],[0,1,2]]', 'the app: batch detection reads every other image', s.unread?.map(u => u.length));
        t.check(s.status.includes('3 images not read (camB 3)') && s.summary.includes('3 images not read (camB 3)') && /camB 0-2/.test(s.title), 'the app: the stage and the results say how many images were not read, and where', s);
        t.check(/3 images not read \(camB 3\) of 198.*camB 0-2/.test(log), 'the app: so does the log', log.split('\n').slice(-5).join('\n'));
        for (const [frame, want] of [[5, [false, false]], [1, [false, true]], [6, [false, false]]]) {
            await page.evaluate((f) => window.__calibrat3.controllers.video.seekToFrame(f), frame);
            const { blank } = await look(page);
            t.check(JSON.stringify(blank) === JSON.stringify(want), `the app: frame ${frame} on screen: ${want[1] ? 'camB is blank, not another frame' : 'both cameras have a picture'}`, blank);
        }
        t.check(!page.errors.length && !await banner(page), 'the app: no error', [...page.errors, await banner(page)]);
        await page.close();
    });
    await t.scenario('the app, with open and closed GOPs', async () => {
        const page = await run(session('whole_session', { camA: 'h264-closed.mp4', camB: 'h264-open.mp4' }));
        const s = await look(page), log = await logText(page);
        t.check(JSON.stringify(s.unread) === '[[],[]]', 'whole videos: batch detection reads every image', s.unread?.map(u => u.length));
        t.check(![s.status, s.summary, s.title, log].some(x => /not read/i.test(x)), 'whole videos: nothing is said to be missing', s);
        await page.close();
    });
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
    disk.remove();
}
t.finish();
