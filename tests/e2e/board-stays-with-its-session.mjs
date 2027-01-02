/**
 * tests/e2e/board-stays-with-its-session.mjs — the board a board.toml or a saved session put in
 * the form goes when that session closes, and a board.toml that can't be read is reported.
 *
 * After a folder with a 30 mm board, a folder without a board.toml, or with one that could not be
 * read, kept the 30 mm board in the form, labelled "(from board.toml)", with no message: the next
 * calibration had the last folder's scale.
 *
 * Each case opens the 30 mm folder first and then a session that gives no board: no board.toml, an
 * empty one, one that does not parse, one the browser may not read (skipped as root), and the
 * sample session with its board.toml answering 503. The form must be what it was before the 30 mm
 * folder: the starting values, or what the user had typed; a board typed since stays.
 *
 * Run: node tests/e2e/board-stays-with-its-session.mjs   (env: BASE, HEADFUL=1, VERBOSE=1)
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { serve, reporter, openApp, openSample, opened, pickFolder, pickSessionFile, folders, sessionJson, detect, waitLog, banner, logText, BOARD_30MM, SAMPLE_VIEWS } from './session-helpers.mjs';

const { base, stop } = await serve();
const browser = await chromium.launch({ headless: !process.env.HEADFUL });
const t = reporter();
const disk = folders();

const FIELDS = ['boardX', 'boardY', 'squareLength', 'markerLength', 'arucoDict', 'boardPattern', 'boardPreset'];
const form = (page) => page.evaluate((f) => f.map(id => document.getElementById(id).value).join(' '), FIELDS);
const label = (page) => page.evaluate(() => document.getElementById('boardSource').textContent);
/** The square size the next detection and calibration would use. */
const square = (page) => page.evaluate(() => window.__calibrat3.state.board.squareLength);
/** Type into the form: its stage is folded up before a session is open, so the fields are set and told as the browser does on a commit. */
const type = (page, values) => page.evaluate((values) => {
    for (const [id, v] of Object.entries(values)) { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); }
}, values);
/** Playwright reads a folder's files itself before it hands them over, and fails on one it may not read: pick it through DevTools. */
async function pickThroughDevTools(page, dir) {
    const cdp = await page.context().newCDPSession(page);
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#folderInput' });
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: [dir] });
    await cdp.detach();
}

try {
    const thirty = disk.make('thirty', SAMPLE_VIEWS, BOARD_30MM);
    const noBoard = disk.make('no_board', SAMPLE_VIEWS);
    const locked = disk.make('locked', SAMPLE_VIEWS, BOARD_30MM.replace('30.0', '40.0'));
    fs.chmodSync(path.join(locked, 'board.toml'), 0o000);

    const start = await openApp(browser, base);
    const STARTING = await form(start);
    await start.close();

    const UNREADABLE = 'could not be read';
    const CASES = [
        ['a folder without a board.toml', (page) => pickFolder(page, noBoard), null],
        ['a folder with an empty board.toml', (page) => pickFolder(page, disk.make('empty', SAMPLE_VIEWS, '')), UNREADABLE],
        ['a folder whose board.toml names an unknown board', (page) => pickFolder(page, disk.make('unknown', SAMPLE_VIEWS, 'preset = "no-such-board"\n')), UNREADABLE],
        ['a folder whose board.toml is cut off after board_y', (page) => pickFolder(page, disk.make('cut_off', SAMPLE_VIEWS, 'board_x = 12\nboard_y = 9\n')), 'no usable square_length, marker_length, marker_bits with dict_size', { boardX: '12', boardY: '9', boardPattern: 'new' }],
        ['a folder whose board.toml has no square_length', (page) => pickFolder(page, disk.make('no_square', SAMPLE_VIEWS, BOARD_30MM.replace(/square_length.*\n/, ''))), 'no usable square_length.', { boardX: '10', boardY: '7', markerLength: '22', boardPattern: 'new' }],
        ['a folder whose board.toml says square_length = 0', (page) => pickFolder(page, disk.make('zero_square', SAMPLE_VIEWS, BOARD_30MM.replace('30.0', '0'))), 'no usable square_length.', { boardX: '10', boardY: '7', markerLength: '22', boardPattern: 'new' }],
        ['a folder whose board.toml says only preset = "auto"', (page) => pickFolder(page, disk.make('auto_only', SAMPLE_VIEWS, 'preset = "auto"\n')), 'no usable square_length. Auto takes the size in the board form, square 24', { boardPattern: 'new', boardPreset: 'auto' }],
        ['the sample session, its board.toml answering 503', async (page) => {
            await page.route('**/sample_session/board.toml', (route) => route.fulfill({ status: 503, body: 'busy' }));
            await page.click('#loadSampleBtn');
        }, UNREADABLE],
    ];
    if (process.getuid?.() === 0) console.log('skipped as root: a board.toml the browser may not read');
    else CASES.push(['a folder whose board.toml the browser may not read', (page) => pickThroughDevTools(page, locked), UNREADABLE]);

    for (const [what, open, message, given = {}] of CASES) {
        await t.scenario(what, async () => {
            const page = await openApp(browser, base);
            await pickFolder(page, thirty);
            await opened(page);
            const first = `${await square(page)} mm ${await label(page)}`;
            if (first !== '30 mm (from board.toml)' || await banner(page)) throw new Error(`setup: the first folder's board is ${first}, banner ${await banner(page)}`);
            await open(page);
            await opened(page, 2);
            // What the file gives, and for the rest the form's own values, never the last folder's.
            const want = STARTING.split(' ').map((v, i) => given[FIELDS[i]] ?? v).join(' ');
            t.check(await form(page) === want && await square(page) === 24, `${what}, after a 30 mm one: the form holds ${Object.keys(given).length ? 'what the file gives and' : ''} its starting values`, `${await form(page)} (${await square(page)} mm in use)`);
            t.check(Object.keys(given).length ? /^\(from board\.toml, except .*square_length/.test(await label(page)) : !/\(from /.test(await label(page)), `${what}: the form says which values are not from the file`, await label(page));
            const shown = await banner(page), said = await logText(page);
            if (message) t.check(!!shown && shown.includes('board.toml') && shown.includes(message), `${what}: the error banner says so`, shown);
            else t.check(!shown && said.includes('No board.toml in this folder'), `${what}: the log says so`, shown);
            await page.close();
        });
    }

    await t.scenario('a board typed by hand', async () => {
        const page = await openApp(browser, base);
        await type(page, { boardX: 12, boardY: 9, squareLength: 15, markerLength: 11 });
        const typed = await form(page);
        await pickFolder(page, noBoard);
        await opened(page);
        t.check(await form(page) === typed, 'typed before a folder without a board.toml: it stays', await form(page));
        await pickFolder(page, thirty);
        await opened(page, 2);
        t.check(await square(page) === 30, 'a folder\'s board.toml replaces it', `${await square(page)} mm`);
        await pickFolder(page, noBoard);
        await opened(page, 3);
        t.check(await form(page) === typed && await square(page) === 15, 'and it is back once that folder is closed', await form(page));
        await pickFolder(page, thirty);
        await opened(page, 4);
        await type(page, { squareLength: 31 });
        const corrected = await form(page);
        await pickFolder(page, noBoard);
        await opened(page, 5);
        t.check(await form(page) === corrected && !/\(from /.test(await label(page)), 'typed over a folder\'s board: it stays, no longer labelled as from a file', `${await form(page)} ${await label(page)}`);
        await page.close();
    });

    await t.scenario('a saved session\'s board', async () => {
        const page = await openApp(browser, base);
        await openSample(page);
        await detect(page);
        const file = await sessionJson(page);
        file.board = { ...file.board, squareLength: 30, markerLength: 23.4375 };
        await pickSessionFile(page, file);
        await waitLog(page, 'Restored session');
        if (await square(page) !== 30) throw new Error(`setup: the saved session's board is not in use: ${await square(page)} mm`);
        await pickFolder(page, noBoard);
        await opened(page, 2);
        t.check(await form(page) === STARTING && !/\(from /.test(await label(page)), 'a saved session\'s board goes with it too', `${await form(page)} ${await label(page)}`);
        await page.close();
    });

    await t.scenario('Auto and where its size comes from', async () => {
        for (const [what, query, toml, warns] of [
            ['a size typed for another board', '', 'preset = "auto"\n', 'square 30'],
            ['a size in board.toml', '', 'preset = "auto"\nsquare_length = 20\n', null],
            ['?square=20 in the page URL', '?square=20', 'preset = "auto"\n', null],
        ]) {
            const page = await openApp(browser, base, { query });
            if (what.startsWith('a size typed')) await type(page, { squareLength: 30 });
            await pickFolder(page, disk.make(`auto_${what.replace(/\W+/g, '_')}`, SAMPLE_VIEWS, toml));
            await opened(page);
            const shown = await banner(page), note = await label(page);
            if (warns) t.check(!!shown && shown.includes(warns) && shown.includes('check it before you detect') && note === '(from board.toml, except square_length)', `Auto with ${what}: the app warns, naming it`, { shown, note });
            else t.check(!shown && note === '(from board.toml)' && await square(page) === 20, `Auto with ${what}: no warning`, { shown, note, square: await square(page) });
            await page.close();
        }
    });

    await t.scenario('a board from the page URL', async () => {
        const page = await openApp(browser, base, { query: '?board=CCT300200C' });
        const fromUrl = await form(page);
        for (const [i, dir] of [thirty, noBoard].entries()) { await pickFolder(page, dir); await opened(page, i + 1); }
        t.check(await form(page) === fromUrl && await label(page) === '(from the page URL)' && !await banner(page), 'a board from the page URL stays, with its label', `${await form(page)} ${await label(page)}`);
        await page.close();
    });
} catch (e) {
    t.check(false, `test: ${e.stack}`);
} finally {
    await browser.close();
    stop();
    disk.remove();
}
t.finish();
