import { test, run, assert } from './harness.mjs';
import { GLARE_KEYS, GLARE_LEVELS, glareLevel, applyGlareLevel, matchGlareLevel } from '../calib/glare.js';
import { DETECTION_DEFAULTS, normalizeDetectionOptions, changedDetectionOptions, describeDetectionOptions } from '../calib/detection-options.js';

test('off is the default detector', () => {
    assert.equal(GLARE_LEVELS[0].id, 'off');
    for (const k of GLARE_KEYS) assert.equal(GLARE_LEVELS[0].settings[k], DETECTION_DEFAULTS[k], k);
    assert.equal(DETECTION_DEFAULTS.cellMargin, 0.13);     // OpenCV perspectiveRemoveIgnoredMarginPerCell default
    assert.equal(DETECTION_DEFAULTS.highlightGamma, 1);
    assert.equal(matchGlareLevel({}), 'off');
    assert.deepEqual(changedDetectionOptions(applyGlareLevel({}, 'off')), {});
});

test('levels are cumulative and each one changes the detector', () => {
    assert.deepEqual(GLARE_LEVELS.map((l) => l.id), ['off', 'light', 'medium', 'strong', 'max']);
    assert.equal(glareLevel('light').cellMargin, 0.3);
    assert.equal(glareLevel('medium').recoverMarkers, true);
    assert.equal(glareLevel('strong').highlightGamma, 2);
    assert.equal(glareLevel('max').minMarkers, 1);
    for (let i = 1; i < GLARE_LEVELS.length; i++) {
        const prev = GLARE_LEVELS[i - 1].settings, cur = GLARE_LEVELS[i].settings;
        const diff = GLARE_KEYS.filter((k) => prev[k] !== cur[k]);
        assert.equal(diff.length, 1, GLARE_LEVELS[i].id);
    }
    assert.deepEqual(glareLevel('nonsense'), glareLevel('off'));
    assert.equal(describeDetectionOptions(applyGlareLevel({}, 'max')), 'min markers/corner 1, marker recovery, cell margin 0.3, highlight gamma 2');
});

test('a level keeps the other detection settings; matching ignores them', () => {
    const o = applyGlareLevel({ fastMarkers: true, adaptiveThreshWinSizeMax: 33 }, 'light');
    assert.equal(o.fastMarkers, true);
    assert.equal(o.adaptiveThreshWinSizeMax, 33);
    assert.equal(o.cellMargin, 0.3);
    for (const l of GLARE_LEVELS) assert.equal(matchGlareLevel(applyGlareLevel({ markerRefinement: 'none' }, l.id)), l.id);
    assert.equal(matchGlareLevel({ cellMargin: 0.3, highlightGamma: 3 }), 'custom');
    assert.equal(matchGlareLevel({ minMarkers: 1 }), 'custom');   // min markers 1 alone is not a level
});

test('cell margin and gamma are checked like the other settings', () => {
    assert.equal(normalizeDetectionOptions({ cellMargin: '0.3', highlightGamma: '2' }).cellMargin, 0.3);
    assert.equal(normalizeDetectionOptions({ cellMargin: '' }).cellMargin, 0.13);
    for (const bad of [{ cellMargin: -0.1 }, { cellMargin: 0.5 }, { cellMargin: 'abc' }, { highlightGamma: 0.1 }, { highlightGamma: 6 }]) {
        assert.throws(() => normalizeDetectionOptions(bad), JSON.stringify(bad));
    }
    let msg = '';
    try { normalizeDetectionOptions({ cellMargin: 0.9 }); } catch (e) { msg = e.message; }
    assert.ok(msg.startsWith('Cell margin'), msg);
});

await run();
