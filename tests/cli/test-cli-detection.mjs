/**
 * tests/cli/test-cli-detection.mjs — the detector settings flags (--min-markers,
 * --marker-recovery, --min-marker-size, --marker-refinement, --max-threshold-window) reach
 * the detect workers: their defaults change nothing, a setting that cannot find a marker
 * finds none, the report and the session record what was used, and bad values are usage
 * errors (exit 2).
 *
 * Node only (spawns the CLI, which needs ffmpeg; skipped without it).
 */
import { test, run, assert } from '../harness.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegVersion } from '../../cli/ffmpeg-video.mjs';

let haveFfmpeg = true;
try { ffmpegVersion(); } catch (_) { haveFfmpeg = false; }
const dir = mkdtempSync(path.join(tmpdir(), 'calibrat3-cli-detection-'));
const SAMPLE = path.resolve('sample_session');

function cli(args, tag) {
    const out = path.join(dir, `${tag}.toml`), report = path.join(dir, `${tag}.json`), session = path.join(dir, `${tag}.session.json`);
    const p = spawnSync(process.execPath, ['cli/calibrate.mjs', SAMPLE, '--target', '7', ...args, '--out', out, '--report', report,
        '--session-out', session, '--workers', '2', '--calib-workers', '2', '-q'], { encoding: 'utf8' });
    const json = (f) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null);
    return { code: p.status, stderr: p.stderr, toml: existsSync(out) ? readFileSync(out, 'utf8') : null, report: json(report), session: json(session) };
}
/** The TOML without its comment lines (they carry the creation time). */
const body = (t) => t.split('\n').filter(l => !l.startsWith('#')).join('\n');
/** A session's detections without the per-detection timings (`ms`, which differ run to run). */
const detections = (session) => JSON.stringify(session.detections.frames.map(f => [f.frame, f.views.map(v => v && { ...v, ms: undefined })]));
const corners = (r) => r.report.detection.cornersPerView.reduce((a, b) => a + b, 0);

let plain = null;
const plainRun = () => (plain = plain || cli([], 'plain'));

test('the defaults given explicitly = no flags (same detections, same calibration.toml)', () => {
    if (!haveFfmpeg) return;
    const p = plainRun();
    const explicit = cli(['--min-markers', '2', '--min-marker-size', '0.03', '--marker-refinement', 'subpixel', '--max-threshold-window', '23',
        '--cell-margin', '0.13', '--highlight-gamma', '1', '--glare', 'off'], 'explicit');
    assert.equal(p.code, 0, p.stderr);
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.equal(body(explicit.toml), body(p.toml));
    assert.equal(detections(explicit.session), detections(p.session));
    assert.deepEqual(p.report.options.detection, {
        fastMarkers: false, minMarkers: 2, recoverMarkers: false, minMarkerPerimeterRate: 0.03, markerRefinement: 'subpixel', adaptiveThreshWinSizeMax: 23,
        cellMargin: 0.13, highlightGamma: 1,
    });
    assert.deepEqual(p.session.detectionOptions, p.report.options.detection);
});

test('--glare sets its four settings; an explicit flag wins over the level', () => {
    if (!haveFfmpeg) return;
    const r = cli(['--glare', 'max', '--min-markers', '2'], 'glare-max');
    assert.equal(r.code, 0, r.stderr);
    const d = r.report.options.detection;
    assert.deepEqual([d.cellMargin, d.recoverMarkers, d.highlightGamma, d.minMarkers], [0.3, true, 2, 2]);
    assert.deepEqual(r.session.detectionOptions, d);
});

test('--min-marker-size 4 (the largest marker OpenCV looks for) finds no corners: the setting reaches the workers', () => {
    if (!haveFfmpeg) return;
    const r = cli(['--min-marker-size', '4'], 'size4');
    assert.ok(r.code !== 0, 'calibrating with no detections must fail');
    assert.equal(r.report.options.detection.minMarkerPerimeterRate, 4);
    assert.equal(corners(r), 0);
    assert.ok(corners(plainRun()) > 0);
});

test('--min-markers 1 and --marker-recovery keep at least the default corners, and are recorded', () => {
    if (!haveFfmpeg) return;
    const r = cli(['--min-markers', '1', '--marker-recovery'], 'mm1-recover');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report.options.detection.minMarkers, 1);
    assert.equal(r.report.options.detection.recoverMarkers, true);
    assert.equal(r.session.detectionOptions.minMarkers, 1);
    assert.ok(corners(r) >= corners(plainRun()), `${corners(r)} vs ${corners(plainRun())}`);
});

test('bad detector settings: exit 2 naming the flag', () => {
    for (const [args, re] of [
        [['--min-markers', '3'], /--min-markers/],
        [['--min-marker-size', '0'], /--min-marker-size/],
        [['--marker-refinement', 'contour'], /--marker-refinement/],
        [['--max-threshold-window', '2'], /--max-threshold-window/],
        [['--cell-margin', '0.6'], /--cell-margin/],
        [['--highlight-gamma', '9'], /--highlight-gamma/],
        [['--glare', 'blinding'], /--glare/],
        [['--max-threshold-window', '3000000000'], /--max-threshold-window/],   // past OpenCV's int: was exit 1, an embind message
    ]) {
        const r = cli(args, `bad-${args[0].slice(2)}`);
        assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
        assert.ok(re.test(r.stderr), r.stderr);
    }
});

await run();
