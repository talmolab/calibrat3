/**
 * import-export/session-save.js — save / restore a calibrat3 session as JSON
 * so a long detection run never has to be repeated.
 *
 * Contents: board, detector settings (calib/detection-options.js), view list (names + sizes, for validation), sampled frames,
 * detections (typed arrays as base64), exclusions, intrinsics (incl. per-frame
 * arrays), extrinsics, SBA metadata. Thumbnails and the cross-view
 * reprojection are NOT saved (cheap to recompute).
 *
 * Videos are not embedded: on load the user re-opens the same folder and the
 * session is applied if the view names match.
 */

import { DetectionStore, b64FromTyped, typedFromB64, frameNumber } from '../calib/detection-store.js';
import { normalizeBoard } from '../calib/board.js';
import { normalizeDetectionOptions } from '../calib/detection-options.js';
import { shortenNames } from '../loading/folder-loader.js';

export const SESSION_FORMAT_VERSION = 1;

export function serializeSession(state) {
    const typed = (a) => a ? { t: a.constructor.name, b64: b64FromTyped(a) } : null;
    return {
        app: 'calibrat3', version: SESSION_FORMAT_VERSION, created: new Date().toISOString(),
        session: {
            name: state.sessionName, layout: state.sessionLayout, totalFrames: state.totalFrames, fps: state.fps,
            views: state.views.map(v => ({ name: v.name, path: v.path || null, width: v.info.width, height: v.info.height, totalFrames: v.info.totalFrames })),
        },
        board: state.board,
        detectionOptions: state.detectionOptions || null,
        sampledFrames: state.sampledFrames,
        detections: state.detections ? state.detections.toJSON() : null,
        exclusions: { intrinsics: Array.from(state.exclusions.intrinsics), extrinsics: Array.from(state.exclusions.extrinsics) },
        referenceView: state.referenceView,
        intrinsics: state.intrinsics.map(r => r ? {
            ...r,
            perFrame: r.perFrame ? { frames: typed(r.perFrame.frames), errors: typed(r.perFrame.errors), rvecs: typed(r.perFrame.rvecs), tvecs: typed(r.perFrame.tvecs), used: typed(r.perFrame.used), counts: typed(r.perFrame.counts) } : null,
        } : null),
        extrinsics: state.extrinsics.map(e => e || null),
        extrinsicsMeta: state.extrinsicsMeta ? { pairCounts: state.extrinsicsMeta.pairCounts, chain: state.extrinsicsMeta.chain, refIdx: state.extrinsicsMeta.refIdx, relativePoses: Array.from(state.extrinsicsMeta.relativePoses.entries()).map(([k, v]) => [k, { ...v, residuals: undefined }]) } : null,
        sba: state.sbaResult ? { config: state.sbaResult.config, meta: state.sbaResult.meta, result: { ...state.sbaResult.result, points: undefined, cameras: undefined } } : null,
    };
}

/**
 * Validate a saved session against the currently open views.
 * @returns {{ok:boolean, problems:string[]}}
 */
export function validateSession(saved, state) {
    const problems = [];
    if (saved.app !== 'calibrat3') problems.push('Not a calibrat3 session file');
    if (saved.version !== SESSION_FORMAT_VERSION) problems.push(`Unsupported session version ${saved.version}`);
    const savedViews = saved.session?.views;
    const viewsOk = Array.isArray(savedViews) && savedViews.every(v => v && typeof v === 'object' && typeof v.name === 'string');
    if (!viewsOk) problems.push('session.views: not a list of named views');
    const savedNames = (viewsOk ? savedViews : []).map(v => v.name);
    const names = state.views.map(v => v.name);
    // Accept sessions saved before/after view-name shortening (file stems vs short names).
    const same = savedNames.join('|') === names.join('|') || shortenNames(savedNames).join('|') === shortenNames(names).join('|');
    if (!same) problems.push(`View names differ: saved [${savedNames.join(', ')}] vs open [${names.join(', ')}]`);
    (viewsOk ? savedViews : []).forEach((sv, i) => {
        const v = state.views[i];
        if (v && (v.info.width !== sv.width || v.info.height !== sv.height)) problems.push(`${sv.name}: size ${sv.width}x${sv.height} saved vs ${v.info.width}x${v.info.height} open`);
    });
    // Checked here, before restoreSession replaces anything: a setting this version refuses
    // (a newer version's, a hand edit) must refuse the whole file, not stop it half applied.
    if (saved.detectionOptions) {
        try { normalizeDetectionOptions(saved.detectionOptions); }
        catch (e) { problems.push(`Detection settings: ${e.message}`); }
    }
    return { ok: problems.length === 0, problems };
}

/**
 * Apply a saved session to state (views must already be open and validated).
 * Every part of the file is decoded and checked before `state` is touched: a part that cannot be
 * decoded or is not the shape serializeSession writes (damaged base64, a list that is not one, a
 * camera without its matrix) throws an Error naming the part, with nothing changed, never half
 * applied. A part that passes can be drawn, saved and exported. Frame numbers (detections, sampled
 * frames, exclusions) come out as numbers: "12" is read as 12, "12.5" refuses the file. A part
 * the file leaves out restores empty, except the board, which stays as it is (as the Detection
 * settings panel does for a file without settings).
 */
export function restoreSession(saved, state) {
    const n = state.views.length, names = state.views.map(v => v.name);
    const has = (key) => saved[key] !== undefined && saved[key] !== null;
    const board = has('board') ? part('board', () => normalizeBoard(object(saved.board))) : state.board;
    const detectionOptions = has('detectionOptions') ? part('detectionOptions', () => normalizeDetectionOptions(object(saved.detectionOptions))) : null;
    const sampledFrames = has('sampledFrames') ? part('sampledFrames', () => list(saved.sampledFrames).map(frameNumber)) : [];
    const detections = has('detections') ? part('detections', () => {
        const store = DetectionStore.fromJSON(object(saved.detections));
        if (store.numViews !== n) throw new Error(`${store.numViews} cameras, the session has ${n}`);
        return store;
    }) : null;
    const [exclIntrinsics, exclExtrinsics] = part('exclusions', () => {
        const e = has('exclusions') ? object(saved.exclusions) : {};
        return ['intrinsics', 'extrinsics'].map(k => new Set(e[k] == null ? [] : part(k, () => list(e[k]).map(frameNumber))));
    });
    const referenceView = has('referenceView') ? part('referenceView', () => viewIndex(saved.referenceView, null, n)) : 0;
    const intrinsics = has('intrinsics') ? part('intrinsics', () => perView(saved.intrinsics, n).map((r, i) => (r === null ? null : intrinsicsRecord(r, names[i])))) : [];
    const extrinsics = has('extrinsics') ? part('extrinsics', () => perView(saved.extrinsics, n).map((e, i) => (e === null ? null : extrinsicsRecord(e, names[i], n)))) : [];
    const extrinsicsMeta = has('extrinsicsMeta') ? part('extrinsicsMeta', () => {
        const m = object(saved.extrinsicsMeta);
        const poses = m.relativePoses == null ? [] : list(m.relativePoses, 'relativePoses');
        poses.forEach((p, i) => {
            if (typeof list(p, `relativePoses[${i}]`, 2)[0] !== 'string') throw new Error(`relativePoses[${i}]: not a [camera pair, pose] pair`);
            object(p[1], `relativePoses[${i}][1]`);
        });
        return { ...m, relativePoses: new Map(poses) };
    }) : null;
    const sbaResult = has('sba') ? part('sba', () => {
        const s = object(saved.sba);
        return { config: object(s.config, 'config'), meta: object(s.meta, 'meta'), result: object(s.result, 'result') };
    }) : null;
    // Everything decoded and checked: only plain assignments from here on.
    state.board = board;
    state.detectionOptions = detectionOptions;   // sessions saved before the settings existed: null = defaults
    state.sampledFrames = sampledFrames;
    state.detections = detections;
    state.exclusions.intrinsics = exclIntrinsics;
    state.exclusions.extrinsics = exclExtrinsics;
    state.referenceView = referenceView;
    state.intrinsics = intrinsics;
    state.extrinsics = extrinsics;
    state.extrinsicsMeta = extrinsicsMeta;
    state.sbaResult = sbaResult;
    state.reproj = null;
    state.reprojByFrame = new Map();
    state.thumbnails = new Map();
}

// ---- checking a session file's parts (restoreSession) -------------------------------------

/** Decode one part of a session file; any error, a decoder's own included, names the part. */
function part(name, decode) {
    try { return decode(); }
    catch (e) { throw new Error(`${name}: ${e.message}`); }
}

const at = (what, text) => (what ? `${what}: ${text}` : text);

function kind(v) {
    if (v === undefined) return 'missing';
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'a list';
    if (typeof v === 'object') return 'an object';
    return JSON.stringify(v).slice(0, 40);
}

function object(v, what) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(at(what, `not an object (${kind(v)})`));
    return v;
}

function list(v, what, length) {
    if (!Array.isArray(v)) throw new Error(at(what, `not a list (${kind(v)})`));
    if (length !== undefined && v.length !== length) throw new Error(at(what, `${v.length} entries, not ${length}`));
    return v;
}

function number(v, what) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(at(what, `not a number (${kind(v)})`));
    return v;
}

function numbers(v, what, length) {
    list(v, what, length).forEach((x, i) => number(x, `${what}[${i}]`));
    return v;
}

function matrix3(v, what) {
    list(v, what, 3).forEach((row, i) => numbers(row, `${what}[${i}]`, 3));
    return v;
}

function viewIndex(v, what, nViews) {
    if (!Number.isInteger(v) || v < 0 || v >= nViews) throw new Error(at(what, `not a camera index from 0 to ${nViews - 1} (${kind(v)})`));
    return v;
}

/** A per-camera list: at most one entry per open view. */
function perView(v, nViews) {
    if (list(v).length > nViews) throw new Error(`${v.length} cameras, the session has ${nViews}`);
    return v;
}

const TYPES = { Int32Array, Float32Array, Float64Array, Uint8Array, Uint16Array };

function typedArray(t, what) {
    if (t === undefined || t === null) return null;
    if (typeof object(t, what).b64 !== 'string') throw new Error(`${what}: no data`);
    return typedFromB64(t.b64, TYPES[t.t] || Float64Array);
}

// What the intrinsics table, the overlays and the exports read from a camera's intrinsics.
const INTRINSICS_NUMBERS = ['fx', 'fy', 'cx', 'cy', 'k1', 'k2', 'p1', 'p2', 'k3', 'rmsError', 'coverage', 'framesUsed', 'framesValid'];
const PER_FRAME = [['frames', 1], ['errors', 1], ['rvecs', 3], ['tvecs', 3], ['used', 1], ['counts', 1]];   // values per frame

/** One camera's intrinsics, with its per-frame arrays decoded. */
function intrinsicsRecord(r, view) {
    object(r, view);
    object(r.imageSize, `${view}: imageSize`);
    number(r.imageSize.width, `${view}: imageSize.width`);
    number(r.imageSize.height, `${view}: imageSize.height`);
    matrix3(r.K, `${view}: K`);
    numbers(r.dist, `${view}: dist`);
    for (const k of INTRINSICS_NUMBERS) number(r[k], `${view}: ${k}`);
    const pf = object(r.perFrame, `${view}: perFrame`);
    const perFrame = {};
    for (const [k] of PER_FRAME) perFrame[k] = typedArray(pf[k], `${view}: perFrame.${k}`);
    const frames = perFrame.frames;
    if (!frames) throw new Error(`${view}: perFrame.frames: missing`);
    for (const [k, per] of PER_FRAME.slice(1)) {
        const a = perFrame[k];
        if (a === null ? k !== 'counts' : a.length !== per * frames.length) throw new Error(`${view}: perFrame.${k}: ${a ? a.length : 'no'} values for ${frames.length} frames`);
    }
    for (let i = 1; i < frames.length; i++) if (!(frames[i] > frames[i - 1])) throw new Error(`${view}: perFrame.frames: not in increasing order`);
    return { ...r, perFrame };
}

/** One camera's extrinsics: a pose, or the error that left the camera without one. */
function extrinsicsRecord(e, view, nViews) {
    object(e, view);
    if (e.error) {
        if (typeof e.error !== 'string') throw new Error(`${view}: error: not a text (${kind(e.error)})`);
        return e;
    }
    matrix3(e.R, `${view}: R`);
    numbers(e.rvec, `${view}: rvec`, 3);
    numbers(e.tvec, `${view}: tvec`, 3);
    if (e.chain !== undefined && e.chain !== null) list(e.chain, `${view}: chain`).forEach((v, i) => viewIndex(v, `${view}: chain[${i}]`, nViews));
    if (e.pairStd !== undefined && e.pairStd !== null) number(e.pairStd, `${view}: pairStd`);
    return e;
}

/**
 * Save text to a file. With the File System Access API (Chrome, Edge) and a folder
 * handle in `startIn`, a save dialog opens IN that folder (the session folder), so
 * calibration.toml lands next to the videos instead of in Downloads; the user can
 * still rename it or pick another place. Without either it is a plain download, which
 * the browser puts in its downloads folder.
 *
 * `content` may be a function returning the text: it then runs only once the user has
 * picked the file, so a slow serialization cannot use up the click's user activation
 * (the dialog needs one) before the dialog opens.
 *
 * @returns {Promise<null | {how:'picker', handle:FileSystemFileHandle, text:string}
 *                        | {how:'download', text:string, reason:'no-folder'|'unsupported'|'error', error?:Error}>}
 *          null if the user cancelled the dialog. reason: no folder handle; the browser
 *          has no save dialog API (Firefox, Safari, Brave unless its flag is on); or the
 *          dialog failed to open (the file is downloaded instead).
 */
export async function saveText(filename, content, { type = 'application/octet-stream', startIn = null } = {}) {
    const getText = () => (typeof content === 'function' ? content() : content);
    const supported = typeof window.showSaveFilePicker === 'function';
    if (!startIn || !supported) {
        const text = getText();
        downloadText(filename, text, type);
        return { how: 'download', text, reason: supported ? 'no-folder' : 'unsupported' };
    }
    const ext = /\.[^.]+$/.exec(filename)?.[0];
    let handle;
    try {
        handle = await window.showSaveFilePicker({
            suggestedName: filename, startIn,
            ...(ext ? { types: [{ description: `${ext.slice(1).toUpperCase()} file`, accept: { [type]: [ext] } }] } : {}),
        });
    } catch (e) {
        if (e.name === 'AbortError') return null;
        const text = getText();
        downloadText(filename, text, type);
        return { how: 'download', text, reason: 'error', error: e };
    }
    const text = getText();
    const writable = await handle.createWritable();
    try { await writable.write(text); await writable.close(); }
    catch (e) { await writable.abort().catch(() => {}); throw e; }
    return { how: 'picker', handle, text };
}

/** Trigger a browser download of text/JSON. */
export function downloadText(filename, text, type = 'application/octet-stream') {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
