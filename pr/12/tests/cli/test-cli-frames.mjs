/**
 * tests/cli/test-cli-frames.mjs — --frames: the command line detects on exactly the
 * listed frames, so a listed set gives the same calibration as the same set chosen by
 * --target or --all-frames; bad lists are usage errors (exit 2).
 *
 * Node only (spawns the CLI, which needs ffmpeg; skipped without it).
 */
import { test, run, assert } from '../harness.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegVersion } from '../../cli/ffmpeg-video.mjs';
import { stridedFrames } from '../../calib/frame-selection.js';

let haveFfmpeg = true;
try { ffmpegVersion(); } catch (_) { haveFfmpeg = false; }
const dir = mkdtempSync(path.join(tmpdir(), 'calibrat3-cli-frames-'));
const SAMPLE = path.resolve('sample_session');
const SAMPLE_FRAMES = 21;

function cli(args, tag) {
    const out = path.join(dir, `${tag}.toml`), report = path.join(dir, `${tag}.json`);
    const p = spawnSync(process.execPath, ['cli/calibrate.mjs', SAMPLE, ...args, '--out', out, '--report', report, '--workers', '2', '--calib-workers', '2', '-q'], { encoding: 'utf8' });
    return {
        code: p.status, stderr: p.stderr,
        toml: existsSync(out) ? readFileSync(out, 'utf8') : null,
        report: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null,
    };
}
/** The TOML without its comment lines (they carry the creation time). */
const body = (t) => t.split('\n').filter(l => !l.startsWith('#')).join('\n');

test('--frames listing every frame = --all-frames (same calibration.toml)', () => {
    if (!haveFfmpeg) return;
    const all = cli(['--all-frames'], 'all');
    const listed = cli(['--frames', `0-${SAMPLE_FRAMES - 1}`], 'listed-all');
    assert.equal(all.code, 0, all.stderr);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(body(listed.toml), body(all.toml));
    assert.equal(listed.report.detection.frames, SAMPLE_FRAMES);
    assert.equal(listed.report.detection.stride, null);
});

test('--frames @FILE listing --target\'s frames = --target (same calibration.toml)', () => {
    if (!haveFfmpeg) return;
    const { frames } = stridedFrames(SAMPLE_FRAMES, 7);
    const file = path.join(dir, 'frames.txt');
    writeFileSync(file, frames.join('\n') + '\n');
    const target = cli(['--target', '7'], 'target');
    const listed = cli(['--frames', `@${file}`], 'listed-target');
    assert.equal(target.code, 0, target.stderr);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(body(listed.toml), body(target.toml));
    assert.equal(listed.report.detection.frames, frames.length);
});

test('bad --frames: exit 2 with the reason', () => {
    let r = cli(['--frames', '5-2'], 'backwards');
    assert.equal(r.code, 2); assert.ok(/runs backwards/.test(r.stderr), r.stderr);
    r = cli(['--frames', '0-9', '--target', '5'], 'both');
    assert.equal(r.code, 2); assert.ok(/replaces --target/.test(r.stderr), r.stderr);
    r = cli(['--frames', `@${path.join(dir, 'missing.txt')}`], 'nofile');
    assert.equal(r.code, 2); assert.ok(/cannot read the file/.test(r.stderr), r.stderr);
    if (!haveFfmpeg) return;
    r = cli(['--frames', `0-${SAMPLE_FRAMES}`], 'past-end');
    assert.equal(r.code, 2); assert.ok(/past the end/.test(r.stderr), r.stderr);
});

await run();
