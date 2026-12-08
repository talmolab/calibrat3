#!/usr/bin/env node
/**
 * compare-detections.mjs — does a change to the detector change what it detects?
 *
 * Runs the command line (cli/calibrate.mjs) on each session twice: once from a git ref
 * (default `origin/main` when it exists, else `main`; fetch first, a local `main` is often
 * stale; exported with `git archive`, so the checkout is not touched) and once from
 * this working tree, uncommitted changes included. Then compares the two runs' detections
 * (corner ids and positions; the per-detection run time `ms` is ignored) and their
 * calibration.toml (comment lines ignored).
 *
 *   node scripts/compare-detections.mjs [--ref REF] [--keep DIR] <session>... [-- <calibrate.mjs options>]
 *
 * Options after `--` go to both runs (for example `--target 300`, or a detector flag both
 * versions know). The CLI's defaults otherwise, so a run samples ~600 frames per session.
 * Exit 0: identical on every session; 1: something differs; 2: a run failed or bad usage.
 * Both runs need a working calibration: the CLI writes the session (and with it the
 * detections) only after the calibration succeeds.
 *
 * Heavy (two full CLI runs per session, every core): on a shared machine take the test lock.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: node scripts/compare-detections.mjs [--ref REF] [--keep DIR] <session>... [-- <calibrate.mjs options>]';

function parseArgs(argv) {
    const dash = argv.indexOf('--');
    const own = dash < 0 ? argv : argv.slice(0, dash);
    const cliArgs = dash < 0 ? [] : argv.slice(dash + 1);
    let ref = null, keep = null;
    const sessions = [];
    for (let i = 0; i < own.length; i++) {
        const x = own[i];
        if (x === '-h' || x === '--help') { console.log(USAGE); process.exit(0); }
        else if (x === '--ref') ref = own[++i];
        else if (x === '--keep') keep = own[++i];
        else if (x.startsWith('-')) usage(`unknown option ${x} (calibrate.mjs options go after --)`);
        else sessions.push(resolve(x));
    }
    if (ref === undefined || keep === undefined) usage('--ref and --keep take a value');
    if (!sessions.length) usage('give at least one session folder');
    for (const s of sessions) if (!existsSync(s)) usage(`no such session folder: ${s}`);
    return { ref, keep, sessions, cliArgs };
}

function usage(msg) { console.error(`${msg}\n${USAGE}`); process.exit(2); }

function git(...args) {
    const r = spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || '').trim()}`);
    return r.stdout.trim();
}

/** Export `ref` into `dir` (git archive | tar), so the checkout stays as it is. */
function exportRef(ref, dir) {
    mkdirSync(dir, { recursive: true });
    const r = spawnSync('sh', ['-c', 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', 'sh', ROOT, ref, dir], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (r.status !== 0) throw new Error(`could not export ${ref}`);
    if (!existsSync(join(dir, 'cli', 'calibrate.mjs'))) throw new Error(`${ref} has no cli/calibrate.mjs`);
}

/** One CLI run; returns {ok, toml, detections} (detections: the session's DetectionStore JSON). */
function runCli(codeDir, session, outDir, cliArgs) {
    mkdirSync(outDir, { recursive: true });
    const toml = join(outDir, 'calibration.toml'), sess = join(outDir, 'session.calibrat3.json');
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [join(codeDir, 'cli', 'calibrate.mjs'), session, '--out', toml, '--session-out', sess, '-q', ...cliArgs],
        { stdio: ['ignore', 'inherit', 'inherit'] });
    const s = ((Date.now() - t0) / 1000).toFixed(0);
    if (r.status !== 0 || !existsSync(sess)) return { ok: false, status: r.status, s };
    return { ok: true, s, toml: readFileSync(toml, 'utf8'), detections: JSON.parse(readFileSync(sess, 'utf8')).detections };
}

const typed = (b64, T) => { const b = Buffer.from(b64 || '', 'base64'); return new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT); };

/** id -> [x, y] for one view's detection (null: nothing detected). */
function cornerMap(d) {
    const m = new Map();
    if (!d) return m;
    const ids = typed(d.ids, Int32Array), xy = typed(d.corners, Float32Array);
    for (let k = 0; k < ids.length; k++) m.set(ids[k], [xy[2 * k], xy[2 * k + 1]]);
    return m;
}

/** Corner-level comparison of two DetectionStore JSONs. */
export function compareDetections(a, b) {
    const out = { sameViews: JSON.stringify(a.viewNames) === JSON.stringify(b.viewNames), framesA: a.frames.length, framesB: b.frames.length,
        cornersA: 0, cornersB: 0, onlyA: 0, onlyB: 0, moved: 0, maxShift: 0, viewsDiffering: 0, firstDiff: null };
    const byFrame = (s) => new Map(s.frames.map(f => [f.frame, f.views]));
    const fa = byFrame(a), fb = byFrame(b);
    const frames = [...new Set([...fa.keys(), ...fb.keys()])].sort((x, y) => x - y);
    const nViews = Math.max(a.viewNames.length, b.viewNames.length);
    for (const f of frames) {
        for (let v = 0; v < nViews; v++) {
            const ca = cornerMap(fa.get(f)?.[v]), cb = cornerMap(fb.get(f)?.[v]);
            out.cornersA += ca.size; out.cornersB += cb.size;
            let differs = false;
            for (const [id, p] of ca) {
                const q = cb.get(id);
                if (!q) { out.onlyA++; differs = true; continue; }
                const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
                if (d > 0) { out.moved++; differs = true; out.maxShift = Math.max(out.maxShift, d); }
            }
            for (const id of cb.keys()) if (!ca.has(id)) { out.onlyB++; differs = true; }
            if (differs) { out.viewsDiffering++; if (!out.firstDiff) out.firstDiff = `frame ${f}, ${a.viewNames[v] ?? b.viewNames[v]}`; }
        }
    }
    out.identical = out.sameViews && out.framesA === out.framesB && out.viewsDiffering === 0;
    return out;
}

const tomlBody = (t) => t.split('\n').filter(l => !l.startsWith('#')).join('\n');

function main() {
    const args = parseArgs(process.argv.slice(2));
    const { keep, sessions, cliArgs } = args;
    // A local main is often behind the remote's: compare with what main is now.
    const ref = args.ref ?? (spawnSync('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}']).status === 0 ? 'origin/main' : 'main');
    const refId = git('rev-parse', '--short', `${ref}^{commit}`);
    const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
    const head = `working tree (${git('rev-parse', '--short', 'HEAD')}${dirty ? ' + uncommitted changes' : ''})`;
    const work = keep ? resolve(keep) : mkdtempSync(join(tmpdir(), 'compare-detections-'));
    let verdict = 0;
    try {
        const refCode = join(work, `code-${refId}`);
        console.log(`${ref} (${refId}) vs ${head}${cliArgs.length ? `, options: ${cliArgs.join(' ')}` : ''}`);
        exportRef(ref, refCode);

        sessions.forEach((session, i) => {
            const name = basename(session);
            const out = join(work, `${i}-${name}`);
            console.log(`\n## ${name}`);
            const A = runCli(refCode, session, join(out, 'ref'), cliArgs);
            const B = runCli(ROOT, session, join(out, 'head'), cliArgs);
            if (!A.ok || !B.ok) {
                for (const [label, r] of [[ref, A], ['working tree', B]]) if (!r.ok) console.log(`${label}: the run failed (exit ${r.status}), nothing to compare`);
                verdict = 2;
                return;
            }
            const c = compareDetections(A.detections, B.detections);
            const sameToml = tomlBody(A.toml) === tomlBody(B.toml);
            console.log(`runs: ${ref} ${A.s} s, working tree ${B.s} s (timings only; not comparable on a busy machine)`);
            console.log(`detections: ${c.identical ? 'identical' : 'DIFFER'} — ${c.framesA} / ${c.framesB} frames, ${c.cornersA} / ${c.cornersB} corners (${ref} / working tree)`);
            if (!c.identical) {
                if (!c.sameViews) console.log('  the camera names or order differ');
                console.log(`  ${c.viewsDiffering} frame-views differ (first: ${c.firstDiff}); corners only in ${ref}: ${c.onlyA}, only in the working tree: ${c.onlyB}, moved: ${c.moved} (max ${c.maxShift.toFixed(3)} px)`);
            }
            console.log(`calibration.toml: ${sameToml ? 'identical' : 'DIFFERS'} (comment lines ignored)`);
            if (!c.identical || !sameToml) verdict = Math.max(verdict, 1);
        });
    } finally {
        // Also when a step throws (a ref that cannot be exported, a run's output unreadable).
        if (!keep) rmSync(work, { recursive: true, force: true });
    }

    if (keep) console.log(`\nkept: ${work}`);
    console.log(verdict === 0 ? '\nidentical on every session' : verdict === 1 ? '\nsomething differs' : '\na run failed');
    process.exit(verdict);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { main(); } catch (e) { console.error(e.message); process.exit(2); }
}
