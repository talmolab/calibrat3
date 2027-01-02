/**
 * tests/cli/test-cli-detector-flag-empty.mjs — a value flag given no value is a bad argument:
 * exit 2 naming the flag, never the default and never 0 (which means "all" or "off" for some).
 *
 * A lab script that builds `--min-markers "$MIN_MARKERS"` from metadata where the value is
 * missing gives an empty string. normalizeDetectionOptions reads '' as "not given" (meant for
 * the app's empty form fields) and Number('') is 0, so the CLI used to calibrate with the
 * default, or with every frame (--max-calib-frames), and exit 0.
 *
 * Node only (spawns the CLI on sample_session). Refusing needs no ffmpeg; the runs that
 * calibrate do, and are skipped without it.
 */
import { test, run, assert } from '../harness.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegVersion } from '../../cli/ffmpeg-video.mjs';

let haveFfmpeg = true;
try { ffmpegVersion(); } catch (_) { haveFfmpeg = false; }
const dir = mkdtempSync(path.join(tmpdir(), 'calibrat3-cli-empty-'));
const SAMPLE = path.resolve('sample_session');
const node = (args) => spawnSync(process.execPath, ['cli/calibrate.mjs', ...args], { encoding: 'utf8', timeout: 300000 });

/** A run with `args` last, so that they win over the flags every run gets. */
function cli(args, tag) {
    const out = path.join(dir, `${tag}.toml`), report = path.join(dir, `${tag}.json`);
    const p = node([SAMPLE, '--out', out, '--report', report, '--workers', '2', '--calib-workers', '2', '-q', ...args]);
    return { code: p.status, stderr: p.stderr, out, report: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null };
}

/** Every flag --help shows with a value (`--target N`), so that a new one is tested too. */
const help = node(['--help']).stdout;
const VALUE_FLAGS = [...new Set(help.split('\n').filter(l => /^ {2}(-\w, |--)/.test(l))
    .flatMap(l => [...l.slice(0, 30).matchAll(/(--[a-z-]+) [A-Z]/g)].map(m => m[1])))];

test('--help lists the value flags this file tests', () => {
    for (const f of ['--out', '--report', '--min-markers', '--min-marker-size', '--max-threshold-window', '--max-calib-frames', '--board-x', '--board-y', '--ffmpeg-threads']) {
        assert.ok(VALUE_FLAGS.includes(f), `${f} not among ${VALUE_FLAGS.join(' ')}`);
    }
});

for (const flag of VALUE_FLAGS) {
    test(`${flag} "": exit 2 naming the flag`, () => {
        const r = cli([flag, ''], `empty${flag}`);
        assert.equal(r.code, 2, `${flag} with an empty value must stop the CLI with exit 2 (bad arguments); it exited ${r.code} ${r.stderr}`);
        assert.ok(r.stderr.includes(`${flag}: no value given`), `the message must name ${flag}: ${r.stderr}`);
        assert.ok(!existsSync(r.out) && !r.report, 'nothing written');
    });
}

test('blank counts as empty, and every empty flag is named, of whatever kind', () => {
    const r = cli(['--min-markers', '', '--max-calib-frames', ' ', '--dict', '\t', '--target', '7'], 'several');
    assert.equal(r.code, 2, r.stderr);
    const named = r.stderr.split(': no value given')[0].match(/--[a-z-]+/g) || [];
    assert.deepEqual(named.sort(), ['--dict', '--max-calib-frames', '--min-markers'], r.stderr);
});

test('--max-calib-frames 0 still means every frame, and the other zeros --help documents are still taken', () => {
    if (!haveFfmpeg) return;
    const capped = cli(['--all-frames', '--max-calib-frames', '8', '--no-sba'], 'capped');
    assert.equal(capped.code, 0, capped.stderr);
    for (const c of capped.report.intrinsics) assert.ok(c.framesUsed <= 8 && c.framesValid > 8, `the cap is at work: ${c.framesUsed}/${c.framesValid}`);
    const all = cli(['--all-frames', '--max-calib-frames', '0', '--max-pair-frames', '0', '--max-motion', '0', '--sba-threshold', '0',
        '--sba-start', '0', '--sba-max-points', '0', '--ffmpeg-threads', '0'], 'zeros');
    assert.equal(all.code, 0, all.stderr);
    assert.equal(all.report.options.maxCalibFrames, 0);
    for (const c of all.report.intrinsics) assert.equal(c.framesUsed, c.framesValid, c.name);
});

await run();
