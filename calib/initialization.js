/**
 * calib/initialization.js — app startup: wires the UI modules, spins up the
 * detection worker pool and the calibration worker, and handles the three
 * ways to open a session (sample, folder, saved session file).
 */

import { state, controllers } from '../ui/app-state.js';
import { initLogPanel, log } from '../ui/log-panel.js';
import { $, setupStageHeaders, showError, setStageStatus, expandStage, setEnabled } from '../ui/stages.js';
import { setupVideoPanel, loadSession, registerKeyHandler } from '../ui/video-panel.js';
import { setupDetectStage, setBoardForm, setDetectionForm, boardSetByUrl, boardPresetChoice, renderResults as renderDetections } from '../ui/stage-detect.js';
import { setupIntrinsicsStage, toggleIntrinsicsExclusion, stepWorst as stepWorstIntr, renderResults as renderIntrinsics } from '../ui/stage-intrinsics.js';
import { setupExtrinsicsStage, toggleExtrinsicsExclusion, stepWorst as stepWorstExtr } from '../ui/stage-extrinsics.js';
import { setupExportStage } from '../ui/stage-export.js';
import { startWorkers } from '../ui/worker-controls.js';
import { loadSampleSession, pickSessionFolder, scanFileList } from '../loading/folder-loader.js';
import { validateSession, restoreSession } from '../import-export/session-save.js';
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
    $('loadSampleBtn').addEventListener('click', async () => {
        try {
            const session = await loadSampleSession('sample_session');
            await openSession(session);
        } catch (e) { showError(`Sample session failed: ${e.message}`); log(e.stack || e.message, 'error'); }
    });
    $('loadFolderBtn').addEventListener('click', async () => {
        try {
            const res = await pickSessionFolder();
            if (res === null) { log('Folder selection cancelled'); return; }
            if (res.unsupported) { $('folderInput').click(); return; }
            await openSession(res);
        } catch (e) { showError(`Failed to open folder: ${e.message}`); log(e.stack || e.message, 'error'); }
    });
    $('folderInput').addEventListener('change', async (e) => {
        if (!e.target.files.length) return;
        try { await openSession(await scanFileList(e.target.files)); }
        catch (err) { showError(`Failed to open folder: ${err.message}`); }
        e.target.value = '';
    });
    $('loadSessionBtn').addEventListener('click', () => $('sessionInput').click());
    $('sessionInput').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try { await loadSavedSession(JSON.parse(await file.text())); }
        catch (err) { showError(`Failed to load session: ${err.message}`); log(err.stack || err.message, 'error'); }
    });
}

async function openSession(session) {
    if (session.views.length === 0) {
        showError(`No calibration videos found (layout: ${session.layout}). Expected {root}/{view}.mp4 or {root}/{view}/calibration_images/*.mp4.`);
        return false;
    }
    const ok = await loadSession(session);
    if (ok && session.board && boardSetByUrl()) {
        log(`Board: ${session.boardPath} not used, the page URL's ?board=${boardSetByUrl()} sets it`, 'warn');
    } else if (ok && session.board) {
        setBoardForm(session.board, session.boardPath || 'board.toml');
        const b = state.board, choice = boardPresetChoice();
        log(`Board from ${session.boardPath}: ${choice === 'auto' ? 'Auto (calib.io), identified when you detect; ' : (choice !== 'custom' ? `preset ${choice}, ` : '')}` +
            `${b.boardX}x${b.boardY}, square ${b.squareLength}, marker ${b.markerLength}, ${b.dictName}`, 'success');
    }
    return ok;
}

/** Restore a saved session: requires the same videos to be open (or opens them via a folder pick). */
async function loadSavedSession(saved) {
    if (saved.app !== 'calibrat3') throw new Error('not a calibrat3 session file');
    if (state.sessionLoading) await state.sessionLoading;   // a folder load may still be finishing
    if (state.views.length === 0) {
        log(`Session "${saved.session?.name}" needs its videos: pick the session folder`, 'warn');
        const res = await pickSessionFolder();
        if (!res || res.unsupported) { if (res?.unsupported) showError('Open the folder first (button above), then load the saved session.'); return; }
        const ok = await loadSession(res);
        if (!ok) return;
    }
    const { ok, problems } = validateSession(saved, state);
    if (!ok) { showError(`Session does not match the open videos: ${problems.join('; ')}`); return; }
    restoreSession(saved, state);
    sessionClaims.request().take();   // only now: a file that is refused leaves a running calibration step alone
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
