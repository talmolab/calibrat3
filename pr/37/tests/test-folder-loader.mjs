import { test, run, assert } from './harness.mjs';
import { buildSession, scanDirectoryHandle, loadSampleSession, unopened, VIDEO_EXT, shortenNames } from '../loading/folder-loader.js';

const fakeFile = (text = '', size = 1000) => ({ size, text: async () => text });
const BOARD = 'board_x = 5\nboard_y = 7\nsquare_length = 30\nmarker_length = 22.5\nmarker_bits = 5\ndict_size = 100\n';

test('flat layout: {root}/{view}.mp4, sorted by name, board.toml at root', async () => {
    const s = await buildSession([
        { path: 'top.mp4', file: fakeFile() },
        { path: 'back.MP4', file: fakeFile() },
        { path: 'notes.txt', file: fakeFile() },
        { path: 'board.toml', file: fakeFile(BOARD) },
    ]);
    assert.equal(s.layout, 'flat');
    assert.deepEqual(s.views.map(v => v.name), ['back', 'top']);
    assert.equal(s.views[0].path, 'back.MP4');
    assert.deepEqual(s.board, { boardX: 5, boardY: 7, squareLength: 30, markerLength: 22.5, dictName: 'DICT_5X5_100', legacyPattern: false });
    assert.equal(s.boardPath, 'board.toml');
});

test('nested anipose layout: {root}/{view}/calibration_images/*.mp4', async () => {
    const s = await buildSession([
        { path: 'cam2/calibration_images/calib_000.mp4', file: fakeFile() },
        { path: 'cam1/calibration_images/calib.mp4', file: fakeFile() },
        { path: 'cam1/recordings/session1.mp4', file: fakeFile() },      // ignored: not a calibration dir
        { path: 'cam10/calibration/calib.mov', file: fakeFile() },
        { path: 'cam1/calibration_images/board.toml', file: fakeFile(BOARD) },
    ]);
    assert.equal(s.layout, 'nested');
    assert.deepEqual(s.views.map(v => v.name), ['cam1', 'cam2', 'cam10']);   // numeric-aware sort
    assert.equal(s.views[0].path, 'cam1/calibration_images/calib.mp4');
    assert.equal(s.views[2].path, 'cam10/calibration/calib.mov');
    assert.equal(s.board.boardX, 5);
    assert.equal(s.boardPath, 'cam1/calibration_images/board.toml');
});

test('nested: multiple videos per camera picks the first alphabetically and notes it', async () => {
    const s = await buildSession([
        { path: 'A/calibration_images/b.mp4', file: fakeFile() },
        { path: 'A/calibration_images/a.mp4', file: fakeFile() },
        { path: 'B/direct.mp4', file: fakeFile() },
    ]);
    assert.equal(s.views.length, 2);
    assert.equal(s.views[0].path, 'A/calibration_images/a.mp4');
    assert.deepEqual(s.views[0].alternates, ['A/calibration_images/b.mp4']);
    assert.equal(s.views[1].path, 'B/direct.mp4');
    assert.ok(s.notes.some(n => n.startsWith('A:')));
});

test('flat wins over nested when both exist; empty folder -> none', async () => {
    const s = await buildSession([
        { path: 'x.mp4', file: fakeFile() },
        { path: 'cam/calibration_images/y.mp4', file: fakeFile() },
    ]);
    assert.equal(s.layout, 'flat');
    assert.deepEqual(s.views.map(v => v.name), ['x']);
    const e = await buildSession([{ path: 'readme.md', file: fakeFile() }]);
    assert.equal(e.layout, 'none');
    assert.equal(e.views.length, 0);
    assert.equal(e.board, null);
});

test('board.toml preference: root > calibration/ > deeper; parse errors become notes', async () => {
    const s = await buildSession([
        { path: 'v.mp4', file: fakeFile() },
        { path: 'calibration/board.toml', file: fakeFile(BOARD) },
        { path: 'board.toml', file: fakeFile('board_x = 9\nboard_y = 9\nsquare_length = 1\nmarker_length = 0.5\nmarker_bits = 4\ndict_size = 50\n') },
    ]);
    assert.equal(s.boardPath, 'board.toml');
    assert.equal(s.board.boardX, 9);
    const bad = await buildSession([{ path: 'v.mp4', file: fakeFile() }, { path: 'board.toml', file: { size: 1, text: async () => { throw new Error('boom'); } } }]);
    assert.equal(bad.board, null);
    assert.ok(bad.notes.some(n => n.includes('boom')));
});

test('VIDEO_EXT', () => {
    for (const ok of ['a.mp4', 'a.MOV', 'a.m4v', 'a.webm']) assert.ok(VIDEO_EXT.test(ok), ok);
    for (const no of ['a.avi', 'a.mp4.txt', 'mp4']) assert.ok(!VIDEO_EXT.test(no), no);
});

test('shortenNames strips common prefix/suffix at token boundaries', () => {
    assert.deepEqual(shortenNames(['10072022145420-back-calibration', '10072022145420-backL-calibration', '10072022145420-top-calibration']), ['back', 'backL', 'top']);
    assert.deepEqual(shortenNames(['cam1', 'cam2']), ['cam1', 'cam2']);            // no shared token
    assert.deepEqual(shortenNames(['a_left', 'a_right']), ['left', 'right']);
    assert.deepEqual(shortenNames(['same', 'same']), ['same', 'same']);            // not unique -> unchanged
    assert.deepEqual(shortenNames(['only']), ['only']);
});

test('flat layout uses shortened view names and notes it', async () => {
    const s = await buildSession([{ path: '1007-back-calibration.mp4', file: fakeFile() }, { path: '1007-top-calibration.mp4', file: fakeFile() }]);
    assert.deepEqual(s.views.map(v => v.name), ['back', 'top']);
    assert.ok(s.notes.some(n => n.includes('shortened')));
});

// Minimal FileSystemDirectoryHandle: {name: text} files and {name: {...}} subfolders.
const fakeDir = (name, tree) => ({
    kind: 'directory', name,
    async *values() {
        for (const [k, v] of Object.entries(tree)) {
            yield typeof v === 'string' ? { kind: 'file', name: k, getFile: async () => fakeFile(v) } : fakeDir(k, v);
        }
    },
});

test('a board.toml that is there but gives no board is told apart from none', async () => {
    const video = { path: 'top.mp4', file: fakeFile() };
    const none = await buildSession([video]);
    assert.deepEqual([none.board, none.boardError], [null, null]);
    const fine = await buildSession([video, { path: 'board.toml', file: fakeFile(BOARD) }]);
    assert.deepEqual([fine.boardPath, fine.boardError], ['board.toml', null]);
    const unreadable = await buildSession([video, { path: 'board.toml', file: { size: 90, text: async () => { throw new Error('no permission'); } } }]);
    assert.deepEqual([unreadable.board, unreadable.boardPath, unreadable.boardError], [null, null, 'board.toml: no permission']);
    const unknown = await buildSession([video, { path: 'calibration/board.toml', file: fakeFile('preset = "no-such-board"\n') }]);
    assert.equal(unknown.board, null);
    assert.ok(/^calibration\/board\.toml: .*no-such-board/.test(unknown.boardError), unknown.boardError);
    assert.ok(unknown.notes.some(n => /^Failed to parse .*board\.toml/.test(n)), 'the note the command line looks for');
});

test('the sample session says why its board.toml gave no board', async () => {
    const realFetch = globalThis.fetch;
    const answer = async (reply) => {
        globalThis.fetch = async () => reply();
        try { return await loadSampleSession('sample_session'); } finally { globalThis.fetch = realFetch; }
    };
    const fine = await answer(() => ({ ok: true, status: 200, text: async () => BOARD }));
    assert.deepEqual([fine.board.squareLength, fine.boardPath, fine.boardError], [30, 'sample_session/board.toml', null]);
    const busy = await answer(() => ({ ok: false, status: 503, text: async () => 'busy' }));
    assert.deepEqual([busy.board, busy.boardPath, busy.boardError], [null, null, 'sample_session/board.toml: HTTP 503']);
    const gone = await answer(() => { throw new TypeError('Failed to fetch'); });
    assert.deepEqual([gone.board, gone.boardError, gone.views.length], [null, 'sample_session/board.toml: Failed to fetch', 4]);
});

test('scanDirectoryHandle keeps the picked folder so exports can be saved into it', async () => {
    const root = fakeDir('20260428_160319-calibration', {
        Camera0_mid: { 'calib.mp4': '' }, Camera1_topB: { 'calib.mp4': '' }, 'board.toml': BOARD,
    });
    const s = await scanDirectoryHandle(root);
    assert.equal(s.layout, 'nested');
    assert.deepEqual(s.views.map(v => v.name), ['Camera0_mid', 'Camera1_topB']);
    assert.equal(s.rootName, '20260428_160319-calibration');
    assert.equal(s.dirHandle, root);
});

test('unopened lists the cameras whose video did not open, those with one reason together', () => {
    const view = (name, openError) => ({ name, openError });
    assert.equal(unopened([view('back'), view('mid')]), '');
    assert.equal(unopened([view('back', 'cut short'), view('mid'), view('side', 'HTTP 404'), view('top', 'cut short')]), 'back, top (cut short); side (HTTP 404)');
});

run();
