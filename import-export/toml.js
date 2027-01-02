/**
 * import-export/toml.js — sleap-anipose calibration.toml writer and a tiny
 * TOML reader for board.toml. Pure JS.
 *
 * calibration.toml (field names and order are read by sleap-anipose — keep):
 *
 *   [cam_0]
 *   name = "back"
 *   size = [1280, 1024]
 *   matrix = [[fx, 0, cx], [0, fy, cy], [0, 0, 1]]
 *   distortions = [k1, k2, p1, p2, k3]
 *   rotation = [rx, ry, rz]        # Rodrigues, world(=reference camera)->camera
 *   translation = [tx, ty, tz]     # board units (mm)
 */

import { dictNameFromToml, tomlFromDictName } from '../calib/board.js';
import { presetById, presetForBoard, CALIBIO_PRESETS } from '../calib/board-presets.js';

const f6 = v => Number(v).toFixed(6);
const f10 = v => Number(v).toFixed(10);

/**
 * @param {Array<{name:string, size:[number,number], K:number[][], dist:number[], rvec:number[], tvec:number[]}>} cameras
 * @param {{referenceName?:string, generated?:Date, generator?:string}} [meta]
 */
export function generateCalibrationToml(cameras, meta = {}) {
    const lines = [];
    lines.push('# Multi-camera calibration (calibrat3)');
    lines.push(`# Generated: ${(meta.generated || new Date()).toISOString()}`);
    if (meta.referenceName) lines.push(`# Reference camera: ${meta.referenceName}`);
    lines.push('');
    cameras.forEach((cam, i) => {
        const K = cam.K;
        lines.push(`[cam_${i}]`);
        lines.push(`name = "${escapeTomlString(cam.name)}"`);
        lines.push(`size = [${Math.round(cam.size[0])}, ${Math.round(cam.size[1])}]`);
        lines.push(`matrix = [[${f6(K[0][0])}, ${f6(K[0][1])}, ${f6(K[0][2])}], ` +
            `[${f6(K[1][0])}, ${f6(K[1][1])}, ${f6(K[1][2])}], ` +
            `[${f6(K[2][0])}, ${f6(K[2][1])}, ${f6(K[2][2])}]]`);
        lines.push(`distortions = [${cam.dist.map(f10).join(', ')}]`);
        lines.push(`rotation = [${cam.rvec.map(f10).join(', ')}]`);
        lines.push(`translation = [${cam.tvec.map(f6).join(', ')}]`);
        lines.push('');
    });
    if (meta.metadata) {
        lines.push('[metadata]');
        for (const [k, v] of Object.entries(meta.metadata)) {
            lines.push(`${k} = ${formatTomlValue(v)}`);
        }
        lines.push('');
    }
    return lines.join('\n');
}

/**
 * The app's calibration.toml (Export stage) from pipeline results: every view with both
 * intrinsics and extrinsics, in view order, plus a [metadata] table. Shared by
 * ui/stage-export.js and cli/calibrate.mjs so both write the same file.
 * @param {{viewNames:string[], intrinsics:object[], extrinsics:object[], referenceView:number, board:object,
 *          sessionName?:string, sampledFrames:number, refinedBySba:boolean, reproj?:object, generated?:Date,
 *          extraMetadata?:object}} r
 * @returns {string|null} null when no camera is complete
 */
export function calibrationTomlFromResults(r) {
    const cams = [];
    r.viewNames.forEach((name, i) => {
        const intr = r.intrinsics[i], extr = r.extrinsics[i];
        if (!intr || !extr || extr.error) return;
        cams.push({ name, size: [intr.imageSize.width, intr.imageSize.height], K: intr.K, dist: intr.dist, rvec: extr.rvec, tvec: extr.tvec });
    });
    if (cams.length === 0) return null;
    return generateCalibrationToml(cams, {
        referenceName: r.viewNames[r.referenceView],
        generated: r.generated,
        metadata: {
            generator: 'calibrat3', session: r.sessionName, board: `${r.board.boardX}x${r.board.boardY} ${r.board.dictName}`,
            sampled_frames: r.sampledFrames, refined_by_sba: !!r.refinedBySba,
            ...(r.reproj ? { mean_reprojection_error_px: Number(r.reproj.summary.overall.mean.toFixed(4)) } : {}),
            ...(r.extraMetadata || {}),
        },
    });
}

/** board.toml writer (sleap-anipose keys). */
export function generateBoardToml(board) {
    const d = tomlFromDictName(board.dictName) || { markerBits: 4, dictSize: 1000 };
    return [
        `board_x = ${board.boardX}`,
        `board_y = ${board.boardY}`,
        `square_length = ${formatNumber(board.squareLength)}`,
        `marker_length = ${formatNumber(board.markerLength)}`,
        `marker_bits = ${d.markerBits}`,
        `dict_size = ${d.dictSize}`,
        ...(board.legacyPattern ? ['legacy_pattern = true   # OpenCV < 4.6 layout (even-row board starting with a white marker square)'] : []),
        ...(presetForBoard(board) ? [`preset = "${presetForBoard(board).id}"   # ${presetForBoard(board).sku}, the values above`] : []),
        '',
    ].join('\n');
}

/**
 * Parse board.toml into a board config. Accepts the sleap-anipose keys, case-insensitively
 * (board_x, board_y, square_length, marker_length, marker_bits, dict_size, plus legacy_pattern);
 * unknown keys are kept in `extra`.
 *
 * `preset = "<id or SKU>"` (calib/board-presets.js, e.g. "calibio-300x200-coarse" or
 * "CCT300200C") fills every value the file leaves out from that calib.io board; values the
 * file does give win (a square measured with calipers). `preset = "auto"` asks the app to
 * identify the calib.io board from the video; the values the file gives are then only a hint
 * (square_length picks the size). Either way `board.preset` is set ('auto' or the preset id).
 * An unknown preset name throws.
 * @returns {{board: object, extra: object}}
 */
export function parseBoardToml(text) {
    const raw = parseSimpleToml(text);
    const board = {};
    const extra = {};
    const lower = {};
    for (const [k, v] of Object.entries(raw)) {
        switch (k.toLowerCase()) {       // accept board_X / Board_Y etc.
            case 'board_x': board.boardX = Number(v); break;
            case 'board_y': board.boardY = Number(v); break;
            case 'square_length': board.squareLength = Number(v); break;
            case 'marker_length': board.markerLength = Number(v); break;
            case 'legacy_pattern': board.legacyPattern = v === true || v === 'true' || v === 1; break;
            case 'preset': lower.preset = String(v); break;
            case 'marker_bits': lower.marker_bits = v; break;
            case 'dict_size': lower.dict_size = v; break;
            default: extra[k] = v;
        }
    }
    if (lower.marker_bits !== undefined && lower.dict_size !== undefined) {
        const name = dictNameFromToml(Number(lower.marker_bits), Number(lower.dict_size));
        if (name) board.dictName = name;
    }
    if (lower.preset !== undefined && lower.preset.trim().toLowerCase() === 'auto') {
        board.preset = 'auto';
    } else if (lower.preset !== undefined) {
        const p = presetById(lower.preset);
        if (!p) throw new Error(`board.toml: unknown preset "${lower.preset}" (known: auto, ${CALIBIO_PRESETS.map(x => x.id).join(', ')})`);
        board.boardX ??= p.cols;
        board.boardY ??= p.rows;
        board.squareLength ??= p.squareLength;
        board.markerLength ??= p.markerLength;
        board.dictName ??= p.dictName;
        board.legacyPattern ??= p.legacyPattern;
        board.preset = p.id;
    }
    if (board.legacyPattern === undefined && Object.keys(board).length) board.legacyPattern = false;
    return { board, extra };
}

/** The five values that make a board: [its name in a board config, what board.toml calls it, the command line's flag]. */
export const BOARD_VALUES = [
    ['boardX', 'board_x', 'board-x'], ['boardY', 'board_y', 'board-y'],
    ['squareLength', 'square_length', 'square'], ['markerLength', 'marker_length', 'marker'],
    ['dictName', 'marker_bits with dict_size', 'dict'],
];

/**
 * The BOARD_VALUES a board.toml's board (parseBoardToml) does not give: left out, not a number
 * above 0, or bits and size that name no dictionary. Of a board with `preset = "auto"` only
 * square_length can be missing: Auto finds the rest in the video, where two sizes of the same grid
 * look alike.
 */
export function missingBoardValues(board) {
    return BOARD_VALUES.filter(([name]) => (board.preset !== 'auto' || name === 'squareLength')
        && (name === 'dictName' ? !board[name] : !(board[name] > 0)));
}

/**
 * Parse a calibration.toml (sleap-anipose / anipose format) back into camera
 * records. Used by session load and by tests.
 */
export function parseCalibrationToml(text) {
    const tables = parseTomlTables(text);
    const cameras = [];
    for (const [name, kv] of Object.entries(tables)) {
        if (!/^cam_\d+$/.test(name)) continue;
        cameras.push({
            index: parseInt(name.slice(4), 10),
            name: kv.name,
            size: kv.size,
            K: kv.matrix,
            dist: kv.distortions,
            rvec: kv.rotation,
            tvec: kv.translation,
        });
    }
    cameras.sort((a, b) => a.index - b.index);
    return { cameras, metadata: tables.metadata || {} };
}

// --- minimal TOML reader ---------------------------------------------------
// Handles: comments, `key = value` with numbers / booleans / strings /
// (nested) arrays, and `[table]` headers. Enough for board.toml and
// calibration.toml; not a general TOML parser.

export function parseSimpleToml(text) {
    return parseTomlTables(text).__root__ || {};
}

export function parseTomlTables(text) {
    const out = { __root__: {} };
    let cur = out.__root__;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = stripComment(rawLine).trim();
        if (!line) continue;
        const th = /^\[([^\]]+)\]$/.exec(line);
        if (th) {
            const name = th[1].trim();
            out[name] = out[name] || {};
            cur = out[name];
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const key = line.slice(0, eq).trim().replace(/^"(.*)"$/, '$1');
        const value = line.slice(eq + 1).trim();
        cur[key] = parseTomlValue(value);
    }
    return out;
}

function stripComment(line) {
    let inStr = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"' && line[i - 1] !== '\\') inStr = !inStr;
        if (c === '#' && !inStr) return line.slice(0, i);
    }
    return line;
}

function parseTomlValue(v) {
    if (v.startsWith('[')) return parseTomlArray(v);
    if (v.startsWith('"')) return v.slice(1, v.lastIndexOf('"')).replace(/\\"/g, '"');
    if (v.startsWith("'")) return v.slice(1, v.lastIndexOf("'"));
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^[+-]?(inf|nan)$/.test(v)) return v.includes('nan') ? NaN : (v.startsWith('-') ? -Infinity : Infinity);
    if (/^[+-]?(\d[\d_]*)(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return parseFloat(v.replace(/_/g, ''));
    return v;
}

function parseTomlArray(s) {
    // Recursive descent over a single-line (or joined) array literal.
    let i = 0;
    function parseAny() {
        skipWs();
        if (s[i] === '[') {
            i++;
            const arr = [];
            skipWs();
            while (s[i] !== ']') {
                arr.push(parseAny());
                skipWs();
                if (s[i] === ',') { i++; skipWs(); }
            }
            i++;
            return arr;
        }
        if (s[i] === '"') {
            let j = i + 1;
            while (j < s.length && !(s[j] === '"' && s[j - 1] !== '\\')) j++;
            const str = s.slice(i + 1, j);
            i = j + 1;
            return str.replace(/\\"/g, '"');
        }
        let j = i;
        while (j < s.length && s[j] !== ',' && s[j] !== ']') j++;
        const tok = s.slice(i, j).trim();
        i = j;
        return parseTomlValue(tok);
    }
    function skipWs() { while (i < s.length && /\s/.test(s[i])) i++; }
    return parseAny();
}

function formatTomlValue(v) {
    if (Array.isArray(v)) return `[${v.map(formatTomlValue).join(', ')}]`;
    if (typeof v === 'string') return `"${escapeTomlString(v)}"`;
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'number') return formatNumber(v);
    return `"${escapeTomlString(String(v))}"`;
}

function formatNumber(v) {
    if (Number.isInteger(v)) return `${v}.0`;
    return String(v);
}

function escapeTomlString(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
