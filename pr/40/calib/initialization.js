/**
 * calib/initialization.js — app startup: wires the UI modules, spins up the
 * detection worker pool and the calibration worker, and handles the three
 * ways to open a session (sample, folder, saved session file). Each holds a claim
 * (ui/session-claims.js) from the click until it has ended, so whatever else is
 * opened or running meanwhile, `state` ends up holding the last one asked for.
 */

import { state, controllers } from '../ui/app-state.js';
import { initLogPanel, log } from '../ui/log-panel.js';
import { $, setupStageHeaders, showError, setStageStatus, expandStage, setEnabled } from '../ui/stages.js';
import { setupVideoPanel, loadSession, registerKeyHandler } from '../ui/video-panel.js';
import { setupDetectStage, setBoardForm, setBoardSource, setDetectionForm, boardSetByUrl, squareSetByUrl, boardPresetChoice, renderResults as renderDetections } from '../ui/stage-detect.js';
import { setupIntrinsicsStage, toggleIntrinsicsExclusion, stepWorst as stepWorstIntr, renderResults as renderIntrinsics } from '../ui/stage-intrinsics.js';
import { setupExtrinsicsStage, toggleExtrinsicsExclusion, stepWorst as stepWorstExtr } from '../ui/stage-extrinsics.js';
import { setupExportStage } from '../ui/stage-export.js';
import { startWorkers } from '../ui/worker-controls.js';
import { loadSampleSession, pickSessionFolder, scanDirectoryHandle, scanFileList, unopened } from '../loading/folder-loader.js';
import { validateSession, restoreSession } from '../import-export/session-save.js';
import { missingBoardValues } from '../import-export/toml.js';
import { emit } from '../ui/events.js';
import { sessionClaims } from '../ui/session-claims.js';
import { setupGalleryToggles } from '../ui/gallery.js';

export function initApp() {
    initLogPanel({ bodyEl: $('logBody'), copyBtn: $('copyLogBtn'), clearBtn: $('clearLogBtn'), verboseToggle: $('logVerbose'), countEl: $('logCount') });
    $('toggleLogBtn').addEventListener('click', (e) => {
        const c = $('diagnosticConsole').classList.toggle('collapsed');
        e.target.textContent = c ? 'Show' : 'Hide';
    });
    log('calibrat3 starting');
    if (!('VideoDecoder' in window)) showError('WebCodecs is not available in this browser. Use Chrome / Edge / recent Firefox.');
    if (!('OffscreenCanvas' in window)) showError('OffscreenCanvas is not available; detection workers need it.');

    setupStageHeaders();
    setupVideoPanel();
    setupDetectStage();
    setupIntrinsicsStage();
    setupExtrinsicsStage();
    setupExportStage();
    setupGalleryToggles();
    setupLoaders();
    setupGlobalKeys();
    startWorkers();

    window.addEventListener('beforeunload', () => {
        for (const v of state.views) { try { v.decoder.close(); } catch (_) { /* */ } }
        controllers.pool && controllers.pool.terminate();
        controllers.calib && controllers.calib.terminate();
    });
}

function setupLoaders() {
    $('loadSampleBtn').addEventListener('click', () => asked('The sample session', 'Sample session failed',
        (claim) => openSession(claim, () => loadSampleSession('sample_session'))));
    $('loadFolderBtn').addEventListener('click', async () => {
        let folder;
        try { folder = await pickSessionFolder(); }
        catch (e) { showError(`Failed to open folder: ${e.message}`); log(e.stack || e.message, 'error'); return; }
        if (folder === null) { log('Folder selection cancelled'); return; }
        if (folder.unsupported) { $('folderInput').click(); return; }
        asked(`Folder "${folder.handle.name}"`, 'Failed to open folder', (claim) => openSession(claim, () => scanDirectoryHandle(folder.handle)));
    });
    $('folderInput').addEventListener('change', (e) => {
        const files = Array.from(e.target.files);
        e.target.value = '';
        if (files.length) asked('The folder', 'Failed to open folder', (claim) => openSession(claim, () => scanFileList(files)));
    });
    $('loadSessionBtn').addEventListener('click', () => $('sessionInput').click());
    $('sessionInput').addEventListener('change', (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (file) asked(`Saved session "${file.name}"`, 'Failed to load session', async (claim) => loadSavedSession(claim, JSON.parse(await file.text())));
    });
}

/**
 * Run an open or a saved session's load the user asked for just now. `run(claim)` gets its claim on
 * `state`; if something asked for later takes the state first, this one ends with a line in the log
 * and no error banner. state.sessionLoading is its promise, until it has ended.
 */
function asked(what, failed, run) {
    const claim = sessionClaims.request(() => log(`${what} is not opened: another session was asked for after it`, 'warn'));
    const p = (async () => {
        try { await run(claim); }
        catch (e) {
            if (!claim.lost) showError(`${failed}: ${e.message}`);
            log(e.stack || e.message, claim.lost ? 'debug' : 'error');
        } finally { claim.end(); }
    })();
    state.sessionLoading = p;
    p.then(() => { if (state.sessionLoading === p) state.sessionLoading = null; });
}

/** Open the session `find` locates (a folder scan, the sample's files and its board.toml). Resolves to true once it is open, its board in the form. */
async function openSession(claim, find) {
    const session = await find();
    if (claim.lost) return false;
    if (session.views.length === 0) {
        showError(`No calibration videos found (layout: ${session.layout}). Expected {root}/{view}.mp4 or {root}/{view}/calibration_images/*.mp4.`);
        return false;
    }
    if (!await loadSession(session, claim) || claim.lost) return false;
    useSessionBoard(session);
    reportUnopened(session.views);
    return true;
}

/** The session is open, but not with every camera: say which are missing and why, after what the banner says of the board. */
function reportUnopened(views) {
    const failed = views.filter(v => v.openError).length, one = failed === 1;
    if (!failed) return;
    showError(`${failed} of ${views.length} videos could not be opened: ${unopened(views)}. ` +
        `The session is open without ${one ? 'that camera' : 'those cameras'}, and a calibration will leave ${one ? 'it' : 'them'} out.`, { add: true });
}

/** Fill the board form from the opened session's board.toml, or say that the form's board is not from it. */
function useSessionBoard(session) {
    if (boardSetByUrl()) {
        if (session.board) log(`Board: ${session.boardPath} not used, the page URL's ?board=${boardSetByUrl()} sets it`, 'warn');
        return;
    }
    // An empty or cut-off board.toml parses, to no board at all: it is as good as unreadable.
    const empty = session.board && !Object.keys(session.board).length;
    const error = empty ? `${session.boardPath}: no board values in it` : session.boardError;
    if (session.board && !empty) {
        // A value the file leaves out is the form's own: say so, or it passes for the file's.
        // Auto's size may also come from ?square= in the page URL, which is there for that.
        const auto = session.board.preset === 'auto';
        const missing = auto && squareSetByUrl() ? [] : missingBoardValues(session.board), keys = missing.map(([, key]) => key).join(', ');
        const given = { ...session.board };
        for (const [name] of missing) delete given[name];
        setBoardForm(given, session.boardPath || 'board.toml');
        log(`Board from ${session.boardPath}: ${boardText()}`, missing.length ? 'info' : 'success');
        if (!missing.length) return;
        setBoardSource(`(from ${session.boardPath}, except ${keys})`);
        const msg = auto ? `${session.boardPath} says preset = "auto" but gives no usable square_length. Auto takes the size in the board form, square ${state.board.squareLength}, to tell apart boards sold in several sizes. It is not from this session: check it before you detect.`
            : `${session.boardPath} gives no usable ${keys}. The board form holds ${boardText()}, where ${missing.length > 1 ? 'those values are' : 'that value is'} not from this session: check ${missing.length > 1 ? 'them' : 'it'} before you detect.`;
        showError(msg);
        log(msg, 'warn');
    } else if (error) {
        setBoardSource('(board.toml could not be read)');
        const msg = `The session's board.toml could not be read (${error}). The board form holds ${boardText()}, which is not from this session: set its board before you detect.`;
        showError(msg);
        log(msg, 'warn');
    } else {
        setBoardSource('(no board.toml in this folder)');
        log(`No board.toml in this folder. The board form holds ${boardText()}: check it before you detect`, 'warn');
    }
}

/** The board in the form, in words. */
function boardText() {
    const b = state.board, choice = boardPresetChoice();
    return `${choice === 'auto' ? 'Auto (calib.io), identified when you detect; ' : (choice !== 'custom' ? `preset ${choice}, ` : '')}` +
        `${b.boardX}x${b.boardY}, square ${b.squareLength}, marker ${b.markerLength}, ${b.dictName}`;
}

/**
 * Restore a saved session: requires the same videos to be open (or opens them via a folder pick).
 * Chosen while a session is still opening (its folder being scanned included), it waits for that one.
 */
async function loadSavedSession(claim, saved) {
    if (saved.app !== 'calibrat3') throw new Error('not a calibrat3 session file');
    if (claim.earlier().length) log(`Session "${saved.session?.name}" is loaded once the session that is still opening is open`);
    await claim.afterEarlier();
    if (claim.lost) return;
    const needsVideos = state.views.length === 0;
    if (needsVideos) {
        log(`Session "${saved.session?.name}" needs its videos: pick the session folder`, 'warn');
        const folder = await pickSessionFolder();
        if (!folder || folder.unsupported) { if (folder?.unsupported) showError('Open the folder first (button above), then load the saved session.'); return; }
        const ok = await openSession(claim, () => scanDirectoryHandle(folder.handle));
        if (!ok || claim.lost) return;
    }
    const { ok, problems } = validateSession(saved, state);
    // After the cameras that did not open, if the folder was opened for this file: they are why it does not match
    if (!ok) { showError(`Session does not match the open videos: ${problems.join('; ')}`, { add: needsVideos }); return; }
    restoreSession(saved, state);
    claim.take();   // only now: a file that is refused leaves a running calibration step alone
    if (saved.board != null) setBoardForm(state.board, 'saved session');   // a file without a board leaves the form as it is
    setDetectionForm(state.detectionOptions);
    $('referenceCamera').value = String(state.referenceView);
    log(`Restored session: ${state.detections ? state.detections.size : 0} sampled frames, ${state.intrinsics.filter(Boolean).length} intrinsics, ${state.extrinsics.filter(e => e && !e.error).length} extrinsics` +
        `${state.exclusions.intrinsics.size + state.exclusions.extrinsics.size ? `, ${state.exclusions.intrinsics.size}/${state.exclusions.extrinsics.size} exclusions` : ''}. Thumbnails are not stored; galleries show frame numbers only.`, 'success');
    // Every stage, the TOML preview and the export buttons are drawn from the restored state, the
    // parts the file leaves out too: a file without detections or results clears what the screen
    // showed of the open session instead of leaving it beside an empty state.
    const detections = state.detections, intrinsics = state.intrinsics.filter(Boolean).length;
    renderDetections();
    setStageStatus('stage2', detections ? `${detections.summary(6).framesAllViewsGood} frames good in all views (${detections.size} sampled, restored)` : 'Ready', detections ? 'complete' : '');
    emit('detections-changed', {});
    renderIntrinsics();
    emit('intrinsics-changed', {});
    for (const kind of ['intrinsics', 'extrinsics']) emit('exclusions-changed', { kind });
    setEnabled('computeIntrinsicsBtn', !!detections);
    setStageStatus('stage3', intrinsics ? `${intrinsics} cameras (restored)` : (detections ? 'Ready' : 'Waiting for detections'), intrinsics ? 'complete' : '');
    setEnabled('computeExtrinsicsBtn', intrinsics > 0);
    setStageStatus('stage4', !intrinsics ? 'Waiting for intrinsics' : (state.extrinsics.some(e => e && !e.error) ? 'Extrinsics restored — recompute to view reprojection' : 'Ready'));
    if (intrinsics) expandStage('stage3');
    controllers.video.redraw();
}

/** Toggle exclusion of the current frame for whichever stage is active (extrinsics once a cross-view result exists). */
function toggleCurrentExclusion() {
    const kind = state.activeExclusion || (state.reproj ? 'extrinsics' : 'intrinsics');
    if (kind === 'extrinsics') toggleExtrinsicsExclusion(state.currentFrame);
    else toggleIntrinsicsExclusion(state.currentFrame);
}

function setupGlobalKeys() {
    const btn = document.getElementById('excludeCurrentBtn');
    if (btn) btn.addEventListener('click', toggleCurrentExclusion);
    registerKeyHandler((e) => {
        if (e.key === 'x' || e.key === 'X') {
            toggleCurrentExclusion();
            return true;
        }
        if (e.key === '{' || e.key === '}') {
            const dir = e.key === '}' ? 1 : -1;
            const kind = state.activeExclusion || (state.reproj ? 'extrinsics' : 'intrinsics');
            if (kind === 'extrinsics') stepWorstExtr(dir); else stepWorstIntr(dir);
            return true;
        }
        return false;
    });
}
