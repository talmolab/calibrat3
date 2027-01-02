import { test, run, assert, approx, loadText } from './harness.mjs';
import { generateCalibrationToml, parseCalibrationToml, parseBoardToml, generateBoardToml, parseSimpleToml, missingBoardValues } from '../import-export/toml.js';
import { DEFAULT_BOARD } from '../calib/board.js';

const cams = [
    { name: 'back', size: [1280, 1024], K: [[1000.5, 0, 640], [0, 1001.25, 512], [0, 0, 1]], dist: [-0.1, 0.01, 0.0001, -0.0002, 0.001], rvec: [0, 0, 0], tvec: [0, 0, 0] },
    { name: 'mid', size: [1280, 1024], K: [[990, 0, 630], [0, 995, 500], [0, 0, 1]], dist: [-0.2, 0.02, 0, 0, 0], rvec: [0.1, -0.2, 0.3], tvec: [100.123456, -50, 300] },
];

test('calibration.toml has the sleap-anipose field order and values', () => {
    const toml = generateCalibrationToml(cams, { referenceName: 'back', generated: new Date(0) });
    const lines = toml.split('\n');
    assert.ok(lines.includes('# Reference camera: back'));
    const i = lines.indexOf('[cam_0]');
    assert.ok(i > 0);
    assert.equal(lines[i + 1], 'name = "back"');
    assert.equal(lines[i + 2], 'size = [1280, 1024]');
    assert.ok(lines[i + 3].startsWith('matrix = [[1000.500000, 0.000000, 640.000000], [0.000000, 1001.250000, 512.000000], [0.000000, 0.000000, 1.000000]]'));
    assert.ok(lines[i + 4].startsWith('distortions = ['));
    assert.ok(lines[i + 5].startsWith('rotation = ['));
    assert.ok(lines[i + 6].startsWith('translation = ['));
    assert.ok(toml.includes('[cam_1]\nname = "mid"'));
});

test('calibration.toml round-trips through the reader', () => {
    const toml = generateCalibrationToml(cams, { referenceName: 'back', metadata: { generator: 'calibrat3', refined_by_sba: true, n: 3 } });
    const parsed = parseCalibrationToml(toml);
    assert.equal(parsed.cameras.length, 2);
    assert.equal(parsed.cameras[1].name, 'mid');
    assert.deepEqual(parsed.cameras[0].size, [1280, 1024]);
    approx(parsed.cameras[0].K.flat(), cams[0].K.flat(), 1e-6);
    approx(parsed.cameras[1].dist, cams[1].dist, 1e-10);
    approx(parsed.cameras[1].rvec, cams[1].rvec, 1e-10);
    approx(parsed.cameras[1].tvec, cams[1].tvec, 1e-6);
    assert.equal(parsed.metadata.generator, 'calibrat3');
    assert.equal(parsed.metadata.refined_by_sba, true);
    assert.equal(parsed.metadata.n, 3);
});

test('board.toml from sample_session parses to the default board', async () => {
    const text = await loadText('sample_session/board.toml');
    const { board } = parseBoardToml(text);
    assert.deepEqual(board, { boardX: 8, boardY: 11, squareLength: 24, markerLength: 18.75, dictName: 'DICT_4X4_1000', legacyPattern: false });
});

test('board.toml writer round trip + comments / strings', () => {
    const text = generateBoardToml(DEFAULT_BOARD);
    assert.ok(text.includes('marker_bits = 4'));
    assert.ok(text.includes('dict_size = 1000'));
    assert.deepEqual(parseBoardToml(text).board, { ...DEFAULT_BOARD });
    const raw = parseSimpleToml('# c\nname = "a # not comment"  # trailing\nflag = true\nlist = [1, [2, 3], "x"]\n');
    assert.equal(raw.name, 'a # not comment');
    assert.equal(raw.flag, true);
    assert.deepEqual(raw.list, [1, [2, 3], 'x']);
});

test('the values a board.toml does not give are named', () => {
    const missing = (text) => missingBoardValues(parseBoardToml(text).board).map(([, key]) => key);
    const whole = generateBoardToml(DEFAULT_BOARD);
    assert.deepEqual(missing(whole), [], 'what Export writes is whole:');
    assert.deepEqual(missing(''), ['board_x', 'board_y', 'square_length', 'marker_length', 'marker_bits with dict_size']);
    assert.deepEqual(missing(whole.split('\n').slice(0, whole.split('\n').findIndex(l => l.startsWith('square_length'))).join('\n')), ['square_length', 'marker_length', 'marker_bits with dict_size'], 'cut off:');
    for (const bad of ['"wide"', '0', '-24']) assert.deepEqual(missing(whole.replace(/^square_length.*$/m, `square_length = ${bad}`)), ['square_length'], `square_length = ${bad}:`);
    assert.deepEqual(missing(whole.replace(/^marker_bits.*$/m, 'marker_bits = 9')), ['marker_bits with dict_size'], 'no such dictionary:');
    assert.deepEqual(missing('preset = "CCT300200C"\n'), [], 'a preset gives them all:');
    assert.deepEqual(missing('preset = "auto"\n'), ['square_length'], 'Auto finds all but the size in the video:');
    assert.deepEqual(missing('preset = "auto"\nsquare_length = 20\n'), [], 'Auto with its size:');
});

test('board.toml: anipose-style upper-case keys, metre units and legacy_pattern', () => {
    const { board } = parseBoardToml('board_X = 8\nboard_Y = 8\nsquare_length = 0.125\nmarker_length = 0.0985\nmarker_bits = 4\ndict_size = 1000\nlegacy_pattern = true\n');
    assert.equal(board.boardX, 8); assert.equal(board.boardY, 8);
    approx([board.squareLength, board.markerLength], [0.125, 0.0985], 1e-12);
    assert.equal(board.dictName, 'DICT_4X4_1000');
    assert.equal(board.legacyPattern, true);
    const text = generateBoardToml({ ...board });
    assert.ok(/legacy_pattern = true/.test(text));
    assert.ok(!/legacy_pattern/.test(generateBoardToml({ ...board, legacyPattern: false })));
});

run();
