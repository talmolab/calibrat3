/**
 * calib/glare.js — the "Glare handling" ladder: presets over four detector settings of
 * calib/detection-options.js, for overexposed boards.
 *
 * Pure JS, no DOM, no OpenCV.
 *
 * When a board is overexposed, the white bits inside each ArUco marker bleed ("bloom") into
 * their black neighbours, so OpenCV reads the wrong bit pattern and drops the marker; ChArUco
 * corners need detected markers around them, so whole regions of the board lose their
 * corners. The levels are cumulative, in the order the settings helped (measured on a
 * 3-camera session whose overexposed camera went from 32.9k to 70.6k corners at level 1,
 * frames with < 20 corners 243 -> 4, no frame losing a corner, corner positions unchanged
 * where both found them):
 *
 *  1. cellMargin 0.3: read only the centre of each marker cell. Free.
 *  2. + recoverMarkers: re-read rejected candidates where the board predicts a marker. ~1 ms.
 *  3. + highlightGamma 2: darken highlights on the marker-search image. ~2 ms. Can lose ~1 %
 *     of corners on a board that is not overexposed.
 *  4. + minMarkers 1: keep corners next to a single found marker (~0.1 % of the extra
 *     corners mislocated).
 *
 * Every other detection setting is left as the user set it.
 */

import { DETECTION_DEFAULTS, normalizeDetectionOptions } from './detection-options.js';

/** The detection settings a glare level sets. */
export const GLARE_KEYS = Object.freeze(['cellMargin', 'recoverMarkers', 'highlightGamma', 'minMarkers']);

const OFF = Object.freeze(Object.fromEntries(GLARE_KEYS.map((k) => [k, DETECTION_DEFAULTS[k]])));

/** The ladder offered in the UI. Level 0 is the default and changes nothing. */
export const GLARE_LEVELS = Object.freeze([
    Object.freeze({ id: 'off', label: 'Off — standard detection (default)', settings: OFF }),
    Object.freeze({ id: 'light', label: 'Level 1 — read marker cell centres', settings: Object.freeze({ ...OFF, cellMargin: 0.3 }) }),
    Object.freeze({ id: 'medium', label: 'Level 2 — + marker recovery', settings: Object.freeze({ ...OFF, cellMargin: 0.3, recoverMarkers: true }) }),
    Object.freeze({ id: 'strong', label: 'Level 3 — + darken highlights (gamma 2)', settings: Object.freeze({ ...OFF, cellMargin: 0.3, recoverMarkers: true, highlightGamma: 2 }) }),
    Object.freeze({ id: 'max', label: 'Level 4 — + corners next to a single marker', settings: Object.freeze({ ...OFF, cellMargin: 0.3, recoverMarkers: true, highlightGamma: 2, minMarkers: 1 }) }),
]);

/** The four settings of a level id ('off', 'light', ...); unknown ids -> off. */
export function glareLevel(id) {
    const l = GLARE_LEVELS.find((x) => x.id === id);
    return { ...(l ? l.settings : OFF) };
}

/** Detection settings `options` with a level's four settings applied; the others are kept. */
export function applyGlareLevel(options, id) {
    return normalizeDetectionOptions({ ...options, ...glareLevel(id) });
}

/** The level whose four settings equal those of `options` (full detection settings), or 'custom'. */
export function matchGlareLevel(options) {
    const n = normalizeDetectionOptions(options);
    const l = GLARE_LEVELS.find((x) => GLARE_KEYS.every((k) => x.settings[k] === n[k]));
    return l ? l.id : 'custom';
}
