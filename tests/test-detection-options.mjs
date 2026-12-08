import { test, run, assert } from './harness.mjs';
import {
    DETECTION_DEFAULTS, normalizeDetectionOptions, detectorKey, changedDetectionOptions, describeDetectionOptions,
} from '../calib/detection-options.js';

test('defaults are the detector as it was before the settings existed (OpenCV defaults, subpixel markers)', () => {
    assert.deepEqual(normalizeDetectionOptions({}), {
        fastMarkers: false, minMarkers: 2, recoverMarkers: false,
        minMarkerPerimeterRate: 0.03, markerRefinement: 'subpixel', adaptiveThreshWinSizeMax: 23,
        cellMargin: 0.13, highlightGamma: 1,
    });
    assert.deepEqual(normalizeDetectionOptions(), { ...DETECTION_DEFAULTS });
    assert.equal(describeDetectionOptions({}), 'defaults');
    assert.deepEqual(changedDetectionOptions({}), {});
});

test('form and command-line strings are read as numbers; empty means default', () => {
    const o = normalizeDetectionOptions({ minMarkers: '1', minMarkerPerimeterRate: '0.01', adaptiveThreshWinSizeMax: '53', markerRefinement: '' });
    assert.equal(o.minMarkers, 1);
    assert.equal(o.minMarkerPerimeterRate, 0.01);
    assert.equal(o.adaptiveThreshWinSizeMax, 53);
    assert.equal(o.markerRefinement, 'subpixel');
    assert.equal(normalizeDetectionOptions({ minMarkers: null }).minMarkers, 2);
});

test('out-of-range values throw, naming the setting (OpenCV asserts on a zero minimum size)', () => {
    assert.throws(() => normalizeDetectionOptions({ minMarkers: 3 }));
    assert.throws(() => normalizeDetectionOptions({ minMarkers: 1.5 }));
    assert.throws(() => normalizeDetectionOptions({ minMarkers: 0 }));   // OpenCV takes it, but it finds what 1 finds
    assert.throws(() => normalizeDetectionOptions({ minMarkerPerimeterRate: 0 }));
    assert.throws(() => normalizeDetectionOptions({ minMarkerPerimeterRate: 4.5 }));
    assert.throws(() => normalizeDetectionOptions({ minMarkerPerimeterRate: 'abc' }));
    assert.throws(() => normalizeDetectionOptions({ markerRefinement: 'contour' }));
    assert.throws(() => normalizeDetectionOptions({ adaptiveThreshWinSizeMax: 2 }));
    assert.throws(() => normalizeDetectionOptions({ adaptiveThreshWinSizeMax: 23.5 }));
    let msg = '';
    try { normalizeDetectionOptions({ minMarkerPerimeterRate: 0 }); } catch (e) { msg = e.message; }
    assert.ok(msg.startsWith('Minimum marker size'), msg);
    // The edges of the ranges are allowed.
    assert.equal(normalizeDetectionOptions({ minMarkers: 1 }).minMarkers, 1);
    assert.equal(normalizeDetectionOptions({ minMarkerPerimeterRate: 4 }).minMarkerPerimeterRate, 4);
    assert.equal(normalizeDetectionOptions({ adaptiveThreshWinSizeMax: 3 }).adaptiveThreshWinSizeMax, 3);
});

test('a Max threshold window past 1000 px throws, naming the setting (OpenCV thresholds once per window up to it: 20003 took 146 s on one frame, 400000003 crashes it, 3000000000 overflows its int)', () => {
    for (const v of [1001, 20003, 400000003, 3000000000, '3000000000']) {
        let msg = '';
        try { normalizeDetectionOptions({ adaptiveThreshWinSizeMax: v }); } catch (e) { msg = e.message; }
        assert.ok(msg.startsWith('Max threshold window'), `${v}: ${msg || 'accepted'}`);
    }
    assert.equal(normalizeDetectionOptions({ adaptiveThreshWinSizeMax: 1000 }).adaptiveThreshWinSizeMax, 1000);
});

test('unknown keys are dropped', () => {
    assert.deepEqual(Object.keys(normalizeDetectionOptions({ glare: 1, foo: 2 })).sort(), Object.keys(DETECTION_DEFAULTS).sort());
});

test('detectorKey: same settings, same key; any detector setting changes it; fastMarkers does not (read per frame)', () => {
    const base = detectorKey({});
    assert.equal(detectorKey({ minMarkers: '2' }), base);
    assert.equal(detectorKey({ fastMarkers: true }), base);
    for (const o of [{ minMarkers: 1 }, { recoverMarkers: true }, { minMarkerPerimeterRate: 0.02 }, { markerRefinement: 'none' }, { adaptiveThreshWinSizeMax: 33 }, { cellMargin: 0.3 }, { highlightGamma: 2 }]) {
        assert.ok(detectorKey(o) !== base, JSON.stringify(o));
    }
});

test('changedDetectionOptions / describeDetectionOptions list only what differs from the defaults', () => {
    const o = { minMarkers: 1, recoverMarkers: true, adaptiveThreshWinSizeMax: 23 };
    assert.deepEqual(changedDetectionOptions(o), { minMarkers: 1, recoverMarkers: true });
    assert.equal(describeDetectionOptions(o), 'min markers/corner 1, marker recovery');
    assert.equal(describeDetectionOptions({ fastMarkers: true, markerRefinement: 'none', minMarkerPerimeterRate: 0.01, adaptiveThreshWinSizeMax: 43 }),
        'fast marker search, min marker size 0.01, marker corner refinement none, max threshold window 43 px');
});

await run();
