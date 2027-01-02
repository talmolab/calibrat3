/**
 * tests/cli/test-compare-detections-cleanup.mjs — scripts/compare-detections.mjs removes its
 * temp folder unless --keep, also when exporting the ref fails (exit 2), and --keep's folder
 * stays.
 *
 * Two ways `git archive | tar -x` fails after the temp folder exists: `tar` is not on PATH (a
 * minimal container or module environment), or the ref is older than the command line (the
 * script refuses a ref without cli/calibrate.mjs). Each run gets its own TMPDIR, so a leftover
 * `compare-detections-*` folder is the script's.
 *
 * Node only; quick (no calibration runs: the script stops at the export). Needs git history
 * (the old-ref cases skip in a shallow clone without the commit before the CLI).
 */
import { test, run, assert } from '../harness.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
const SCRIPT = path.join(ROOT, 'scripts', 'compare-detections.mjs');
const SAMPLE = path.join(ROOT, 'sample_session');

function which(cmd) {
    const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
}

/** Run compare-detections with its own TMPDIR; returns {code, out, left: what it left in TMPDIR}. */
function compare(args, env = {}) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'calibrat3-cmp-cleanup-'));
    try {
        const p = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, ...env } });
        const left = readdirSync(tmp).map(x => ({ name: x, holds: readdirSync(path.join(tmp, x)) }));
        return { code: p.status, out: `${p.stdout}${p.stderr}`.trim(), left };
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}
const leftText = (left) => left.map(x => `${x.name}/ holding [${x.holds.join(', ')}]`).join(', ');

/** The commit just before cli/calibrate.mjs was added (null in a shallow clone without it). */
function refBeforeCli() {
    const added = spawnSync('git', ['-C', ROOT, 'log', '--diff-filter=A', '--format=%H', '--', 'cli/calibrate.mjs'], { encoding: 'utf8' });
    const first = (added.stdout || '').trim().split('\n').filter(Boolean).pop();
    const parent = first && spawnSync('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', `${first}^{commit}^`], { encoding: 'utf8' });
    return parent && parent.status === 0 ? parent.stdout.trim() : null;
}

test('tar missing: the export fails (exit 2) and the temp folder is removed', () => {
    const git = which('git'), sh = which('sh');
    if (!git || !sh) { console.log('  (skipped: no git or sh)'); return; }
    // A PATH with git and sh only: no tar.
    const bin = mkdtempSync(path.join(tmpdir(), 'calibrat3-cmp-bin-'));
    symlinkSync(git, path.join(bin, 'git'));
    symlinkSync(sh, path.join(bin, 'sh'));
    let r;
    try { r = compare(['--ref', 'HEAD', SAMPLE], { PATH: bin }); } finally { rmSync(bin, { recursive: true, force: true }); }
    assert.equal(r.code, 2, `exit status (output: ${r.out})`);
    assert.ok(r.left.length === 0, `temp folder left behind after a failed export: ${leftText(r.left)} (output: ${r.out})`);
});

test('a ref older than the command line: refused (exit 2) and the temp folder is removed', () => {
    const old = refBeforeCli();
    if (!old) { console.log('  (skipped: no commit before cli/calibrate.mjs in this clone)'); return; }
    const r = compare(['--ref', old, SAMPLE]);
    assert.equal(r.code, 2, `exit status (output: ${r.out})`);
    assert.ok(/has no cli\/calibrate\.mjs/.test(r.out), `the reason is given (output: ${r.out})`);
    assert.ok(r.left.length === 0, `temp folder left behind after a refused ref: ${leftText(r.left)} (output: ${r.out})`);
});

test('--keep DIR: a failed export leaves DIR as it is', () => {
    const old = refBeforeCli();
    if (!old) { console.log('  (skipped: no commit before cli/calibrate.mjs in this clone)'); return; }
    const keep = mkdtempSync(path.join(tmpdir(), 'calibrat3-cmp-keep-'));
    try {
        const r = compare(['--ref', old, '--keep', keep, SAMPLE]);
        assert.equal(r.code, 2, `exit status (output: ${r.out})`);
        assert.ok(existsSync(keep), `--keep's folder was removed (output: ${r.out})`);
        assert.ok(readdirSync(keep).some(x => x.startsWith('code-')), `--keep's folder lost the export (holds [${readdirSync(keep).join(', ')}])`);
    } finally {
        rmSync(keep, { recursive: true, force: true });
    }
});

await run();
