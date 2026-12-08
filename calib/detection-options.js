/**
 * calib/detection-options.js — the ChArUco detector settings shared by the app's
 * Detection settings panel, loading/detect-worker.js and the command line.
 *
 * Pure JS, no DOM, no OpenCV: plain values that the detect worker applies to
 * OpenCV's ArUco / ChArUco detectors. DETECTION_DEFAULTS reproduce the detector as it
 * was before these settings existed (they are OpenCV's own defaults, plus subpixel
 * marker corners and no half-resolution search), so detection only changes when a
 * user changes a setting.
 *
 *  - fastMarkers: search markers on a half-resolution image when the longest side is
 *    >= 1400 px; ChArUco corners are still refined at full resolution.
 *  - minMarkers (CharucoParameters.minMarkers, 1 or 2): a ChArUco corner is kept when at
 *    least this many of its neighbouring markers were found. 1 keeps corners at the board
 *    edge and next to a missed marker (more corners, and more mislocated ones: on a
 *    10-camera session +32 % corners, p95 reprojection 0.32 -> 1.00 px). OpenCV also takes
 *    0, but a corner is interpolated from its neighbouring markers, so 0 found exactly what
 *    1 found on every session measured; it is not offered.
 *  - recoverMarkers (ArucoDetector.refineDetectedMarkers with the board): re-reads
 *    rejected candidates where the board layout predicts a missing marker. A candidate is
 *    accepted when its bits are within the dictionary's correction capacity of the expected
 *    marker; DICT_4X4_1000 has no correction bits, so it then needs an exact read.
 *  - minMarkerPerimeterRate (DetectorParameters, > 0 and <= 4): the smallest marker
 *    perimeter searched, as a fraction of the image's longest side.
 *  - markerRefinement (DetectorParameters.cornerRefinementMethod): 'subpixel' or 'none',
 *    for the ArUco marker corners only (ChArUco corners always get subpixel refinement).
 *  - adaptiveThreshWinSizeMax (DetectorParameters, integer, 3 to 1000 px): the largest
 *    adaptive-threshold window; windows go 3, 13, 23, ... up to it, one thresholding pass
 *    each. 1000 takes ~50x the default's time per frame; far larger values take minutes
 *    per frame, crash OpenCV.js or overflow its int.
 *  - cellMargin (DetectorParameters.perspectiveRemoveIgnoredMarginPerCell, 0 to 0.49): the
 *    fraction of each marker cell ignored at its edge when the marker's bits are read.
 *    OpenCV samples 4 px per cell and truncates the margin to whole pixels, so 0.13 (default)
 *    and anything below 0.25 read the whole cell, and 0.25-0.49 read only its centre 2x2 px:
 *    on an overexposed board, where white bits bleed into their neighbours, that recovers the
 *    markers (calib/glare.js).
 *  - highlightGamma (0.2 to 5, 1 = off): the image used to FIND markers is mapped through
 *    pixel^gamma first, darkening highlights; corners are still located on the original image.
 */

export const DETECTION_DEFAULTS = Object.freeze({
    fastMarkers: false,
    minMarkers: 2,
    recoverMarkers: false,
    minMarkerPerimeterRate: 0.03,
    markerRefinement: 'subpixel',
    adaptiveThreshWinSizeMax: 23,
    cellMargin: 0.13,
    highlightGamma: 1,
});

export const MARKER_REFINEMENTS = Object.freeze(['subpixel', 'none']);

/**
 * Fill defaults and check every value; throws an Error naming the setting otherwise.
 * Unknown keys are dropped. Accepts numbers given as strings (form fields, URL, CLI).
 */
export function normalizeDetectionOptions(o = {}) {
    const d = DETECTION_DEFAULTS;
    const given = (k) => o[k] !== undefined && o[k] !== null && o[k] !== '';
    const num = (k) => (given(k) ? Number(o[k]) : d[k]);
    const out = {
        fastMarkers: given('fastMarkers') ? !!o.fastMarkers : d.fastMarkers,
        minMarkers: num('minMarkers'),
        recoverMarkers: given('recoverMarkers') ? !!o.recoverMarkers : d.recoverMarkers,
        minMarkerPerimeterRate: num('minMarkerPerimeterRate'),
        markerRefinement: given('markerRefinement') ? String(o.markerRefinement) : d.markerRefinement,
        adaptiveThreshWinSizeMax: num('adaptiveThreshWinSizeMax'),
        cellMargin: num('cellMargin'),
        highlightGamma: num('highlightGamma'),
    };
    if (!Number.isInteger(out.minMarkers) || out.minMarkers < 1 || out.minMarkers > 2) {
        throw new Error(`Min adjacent markers must be 1 or 2 (got ${o.minMarkers})`);
    }
    if (!Number.isFinite(out.minMarkerPerimeterRate) || out.minMarkerPerimeterRate <= 0 || out.minMarkerPerimeterRate > 4) {
        throw new Error(`Minimum marker size must be a number > 0 and <= 4 (got ${o.minMarkerPerimeterRate})`);
    }
    if (!MARKER_REFINEMENTS.includes(out.markerRefinement)) {
        throw new Error(`Marker corner refinement must be ${MARKER_REFINEMENTS.join(' or ')} (got ${o.markerRefinement})`);
    }
    if (!Number.isInteger(out.adaptiveThreshWinSizeMax) || out.adaptiveThreshWinSizeMax < 3 || out.adaptiveThreshWinSizeMax > 1000) {
        throw new Error(`Max threshold window must be an integer from 3 to 1000 px (got ${o.adaptiveThreshWinSizeMax})`);
    }
    if (!Number.isFinite(out.cellMargin) || out.cellMargin < 0 || out.cellMargin > 0.49) {
        throw new Error(`Cell margin must be a number from 0 to 0.49 (got ${o.cellMargin})`);
    }
    if (!Number.isFinite(out.highlightGamma) || out.highlightGamma < 0.2 || out.highlightGamma > 5) {
        throw new Error(`Highlight gamma must be a number from 0.2 to 5 (got ${o.highlightGamma})`);
    }
    return out;
}

/** Stable key of the settings that build the detectors (fastMarkers is read per frame). */
export function detectorKey(o) {
    const n = normalizeDetectionOptions(o);
    return `minMarkers=${n.minMarkers}|recover=${n.recoverMarkers}|minPerimeter=${n.minMarkerPerimeterRate}|refinement=${n.markerRefinement}|thresholdMax=${n.adaptiveThreshWinSizeMax}|cellMargin=${n.cellMargin}|gamma=${n.highlightGamma}`;
}

/** The settings that differ from DETECTION_DEFAULTS, e.g. {minMarkers: 1}. */
export function changedDetectionOptions(o) {
    const n = normalizeDetectionOptions(o);
    const out = {};
    for (const k of Object.keys(DETECTION_DEFAULTS)) if (n[k] !== DETECTION_DEFAULTS[k]) out[k] = n[k];
    return out;
}

/** Short text for the log: 'defaults' or e.g. 'min markers/corner 1, marker recovery'. */
export function describeDetectionOptions(o) {
    const c = changedDetectionOptions(o);
    const parts = [];
    if ('fastMarkers' in c) parts.push('fast marker search');
    if ('minMarkers' in c) parts.push(`min markers/corner ${c.minMarkers}`);
    if ('recoverMarkers' in c) parts.push('marker recovery');
    if ('minMarkerPerimeterRate' in c) parts.push(`min marker size ${c.minMarkerPerimeterRate}`);
    if ('markerRefinement' in c) parts.push(`marker corner refinement ${c.markerRefinement}`);
    if ('adaptiveThreshWinSizeMax' in c) parts.push(`max threshold window ${c.adaptiveThreshWinSizeMax} px`);
    if ('cellMargin' in c) parts.push(`cell margin ${c.cellMargin}`);
    if ('highlightGamma' in c) parts.push(`highlight gamma ${c.highlightGamma}`);
    return parts.length ? parts.join(', ') : 'defaults';
}
