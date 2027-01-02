import { test, run, assert } from './harness.mjs';
import { serializeSession, validateSession, restoreSession } from '../import-export/session-save.js';
import { DetectionStore, b64FromTyped } from '../calib/detection-store.js';
import { normalizeBoard } from '../calib/board.js';
import { normalizeDetectionOptions } from '../calib/detection-options.js';

const VIEWS = ['back', 'side', 'top'].map(name => ({ name, path: `${name}.mp4`, info: { width: 640, height: 480, totalFrames: 30 } }));
const I3 = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** The app's state with the three views open and nothing computed. */
function openState() {
    return {
        views: VIEWS, sessionName: 'rig', sessionLayout: 'flat', totalFrames: 30, fps: 30,
        board: normalizeBoard({}), detectionOptions: null, sampledFrames: [], detections: null,
        exclusions: { intrinsics: new Set(), extrinsics: new Set() }, referenceView: 0,
        intrinsics: [], extrinsics: [], extrinsicsMeta: null, sbaResult: null,
        reproj: null, reprojByFrame: new Map(), thumbnails: new Map(),
    };
}

function intrinsicsOf(fx) {
    const K = [[fx, 0, 320], [0, fx, 240], [0, 0, 1]], dist = [-0.1, 0.01, 0, 0, 0];
    return {
        imageSize: { width: 640, height: 480 }, K, dist, fx, fy: fx, cx: 320, cy: 240, k1: -0.1, k2: 0.01, p1: 0, p2: 0, k3: 0,
        rmsError: 0.3, framesUsed: 2, framesValid: 3, framesExcluded: 0, selectedFrames: [0, 20], coverage: 0.5,
        perFrame: {
            frames: Int32Array.from([0, 10, 20]), errors: Float64Array.from([0.2, 0.5, 0.3]),
            rvecs: new Float64Array(9).fill(0.1), tvecs: new Float64Array(9).fill(100),
            used: Uint8Array.from([1, 0, 1]), counts: Int32Array.from([20, 12, 30]),
        },
    };
}

/** A calibrated session as the app holds it; `fx` and `square` tell two calibrations apart. */
function calibratedState({ fx = 800, square = 24 } = {}) {
    const s = openState();
    s.board = normalizeBoard({ squareLength: square, markerLength: square * 0.75 });
    s.detectionOptions = normalizeDetectionOptions({ minMarkers: 1 });
    s.sampledFrames = [0, 10, 20];
    s.detections = new DetectionStore(VIEWS.map(v => v.name));
    for (const f of s.sampledFrames) {
        s.detections.touch(f);
        s.detections.set(f, 0, { ids: Int32Array.from([1, 2]), corners: Float32Array.from([1, 2, 3, 4]), numMarkers: 2, ms: 5 });
        s.detections.set(f, 1, null);
    }
    s.exclusions.intrinsics = new Set([10]);
    s.exclusions.extrinsics = new Set([20]);
    s.referenceView = 1;
    s.intrinsics = [intrinsicsOf(fx), intrinsicsOf(fx + 100), null];
    s.extrinsics = [
        { R: I3(), rvec: [0, 0, 0], tvec: [fx / 10, 0, 0], chain: [1, 0], pairStd: 0.5 },
        { R: I3(), rvec: [0, 0, 0], tvec: [0, 0, 0], chain: [1], pairStd: 0 },
        { error: 'unreachable from reference camera' },
    ];
    s.extrinsicsMeta = {
        pairCounts: [[0, 5, 0], [5, 0, 0], [0, 0, 0]], chain: { parent: [1, null, -1], order: [1, 0], unreachable: [2] }, refIdx: 1,
        relativePoses: new Map([['1->0', { R: I3(), tvec: [fx / 10, 0, 0], tStd: 0.5, rotStdDeg: 0.1, inliers: 3, framesUsed: 3 }]]),
    };
    s.sbaResult = { config: { engine: 'js' }, meta: { pointsTotal: 4 }, result: { iterations: 3, initial_cost: 2, final_cost: 1 } };
    return s;
}

/** The session file Save session writes for `state` (through JSON, as a file would be). */
const fileOf = (state) => JSON.parse(JSON.stringify(serializeSession(state)));
/** What Save session would write now, less its time stamp. */
const savedNow = (state) => { const json = serializeSession(state); delete json.created; return JSON.stringify(json); };

test('a session the app saves restores as it was', () => {
    const file = fileOf(calibratedState());
    const s = openState();
    assert.ok(validateSession(file, s).ok);
    restoreSession(file, s);
    assert.equal(savedNow(s), savedNow(calibratedState()));
    assert.ok(s.intrinsics[0].perFrame.frames instanceof Int32Array);
    assert.equal(s.detections.get(10, 0).ids.length, 2);
});

// Each: the part the message must name, and a shape serializeSession never writes.
const DAMAGE = [
    ['board', (f) => { f.board = 'charuco'; }],
    ['board', (f) => { f.board.markerLength = 40; }],   // markers larger than the squares
    ['detectionOptions', (f) => { f.detectionOptions = [1]; }],
    ['sampledFrames', (f) => { f.sampledFrames = 3; }],
    ['detections', (f) => { f.detections.viewNames = 'back'; }],
    ['detections', (f) => { f.detections.viewNames.pop(); for (const fr of f.detections.frames) fr.views.pop(); }],   // 2 cameras, 3 open
    ['detections', (f) => { f.detections.frames[0].views.pop(); }],
    ['detections', (f) => { f.detections.frames[1].views[0].corners = b64FromTyped(new Float32Array(6)); }],   // 3 corners, 2 ids
    ['detections', (f) => { f.detections.frames[2].views[0].numMarkers = '2'; }],
    ['detections', (f) => { f.detections.frames[1].frame = 10.5; }],
    ['detections', (f) => { f.detections.frames[1].frame = 'ten'; }],
    ['detections', (f) => { f.detections.frames[2].frame = '10'; }],   // frame 10 twice
    ['sampledFrames', (f) => { f.sampledFrames[1] = '10.5'; }],
    ['exclusions', (f) => { f.exclusions = [10]; }],
    ['exclusions', (f) => { f.exclusions.intrinsics = '10,20'; }],
    ['exclusions', (f) => { f.exclusions.extrinsics = [-20]; }],
    ['referenceView', (f) => { f.referenceView = 3; }],
    ['referenceView', (f) => { f.referenceView = 'side'; }],
    ['intrinsics', (f) => { f.intrinsics = { 0: f.intrinsics[0] }; }],
    ['intrinsics', (f) => { f.intrinsics.push(null); }],   // 4 entries, 3 cameras
    ['intrinsics', (f) => { f.intrinsics[2] = true; }],
    ['intrinsics', (f) => { delete f.intrinsics[0].imageSize; }],
    ['intrinsics', (f) => { f.intrinsics[1].K[2] = [0, 1]; }],
    ['intrinsics', (f) => { f.intrinsics[0].fx = '800'; }],
    ['intrinsics', (f) => { f.intrinsics[0].perFrame = null; }],
    ['intrinsics', (f) => { f.intrinsics[0].perFrame.rvecs = f.intrinsics[0].perFrame.errors; }],   // 3 values for 3 frames, not 9
    ['intrinsics', (f) => { f.intrinsics[1].perFrame.frames = f.intrinsics[1].perFrame.counts; }],  // 20, 12, 30: not increasing
    ['extrinsics', (f) => { f.extrinsics = Object.fromEntries(f.extrinsics.map((e, i) => [String(i), e])); }],
    ['extrinsics', (f) => { f.extrinsics[0].tvec = [80, 0]; }],
    ['extrinsics', (f) => { delete f.extrinsics[1].R; }],
    ['extrinsics', (f) => { f.extrinsics[0].chain = '1->0'; }],
    ['extrinsics', (f) => { f.extrinsics[2] = { error: 7 }; }],
    ['extrinsicsMeta', (f) => { f.extrinsicsMeta = 'chain'; }],
    ['extrinsicsMeta', (f) => { f.extrinsicsMeta.relativePoses = Object.fromEntries(f.extrinsicsMeta.relativePoses); }],
    ['sba', (f) => { f.sba = { config: f.sba.config }; }],
    ['sba', (f) => { f.sba = true; }],
];

test('a part of the wrong shape refuses the file, names the part and changes nothing', () => {
    const wrong = [];
    for (const [part, damage] of DAMAGE) {
        const file = fileOf(calibratedState({ fx: 1000, square: 30 }));   // another calibration of the same views
        damage(file);
        const s = calibratedState(), before = savedNow(s), detections = s.detections, exclusions = s.exclusions.intrinsics;
        let error = null;
        try { restoreSession(file, s); } catch (e) { error = e; }
        const what = `${part}, ${damage.toString().slice(7, 100)}`;
        if (!error || !error.message.startsWith(`${part}: `)) wrong.push(`${what}: expected an error naming ${part}, got ${error ? `"${error.message}"` : 'none'}`);
        else if (savedNow(s) !== before || s.detections !== detections || s.exclusions.intrinsics !== exclusions) wrong.push(`${what}: refused ("${error.message}") but changed the session`);
    }
    assert.ok(wrong.length === 0, `${wrong.length} of ${DAMAGE.length}:\n${wrong.join('\n')}\n`);
});

test('frame numbers written as text restore as numbers', () => {
    // A JSON object key or a Python dict round trip turns frame numbers into text.
    const file = fileOf(calibratedState());
    for (const fr of file.detections.frames) fr.frame = String(fr.frame);
    file.sampledFrames = file.sampledFrames.map(String);
    file.exclusions = { intrinsics: ['10'], extrinsics: ['20'] };
    const s = openState();
    restoreSession(file, s);
    assert.deepEqual(s.detections.frames(), [0, 10, 20]);
    assert.ok(s.detections.has(10) && s.exclusions.intrinsics.has(10) && s.exclusions.extrinsics.has(20));
    assert.deepEqual(s.sampledFrames, [0, 10, 20]);
    assert.equal(savedNow(s), savedNow(calibratedState()));
});

test('a file without results restores them empty and keeps the board', () => {
    const s = calibratedState(), board = s.board;
    const header = { app: 'calibrat3', version: 1, session: fileOf(s).session };
    assert.ok(validateSession(header, s).ok);
    restoreSession(header, s);
    assert.equal(s.board, board);
    assert.deepEqual([s.detections, s.detectionOptions, s.sampledFrames, s.referenceView, s.intrinsics, s.extrinsics, s.extrinsicsMeta, s.sbaResult],
        [null, null, [], 0, [], [], null, null]);
    assert.deepEqual([s.exclusions.intrinsics.size, s.exclusions.extrinsics.size], [0, 0]);
});

test('validateSession refuses session.views that is not a list of named views', () => {
    for (const views of [{ 0: { name: 'back' } }, 'back,side,top', [null, { name: 'side' }, { name: 'top' }], undefined]) {
        const file = fileOf(calibratedState());
        file.session.views = views;
        const res = validateSession(file, openState());
        assert.ok(!res.ok && res.problems[0].startsWith('session.views: '), `${JSON.stringify(views)}: ${JSON.stringify(res.problems)}`);
    }
});

run();
