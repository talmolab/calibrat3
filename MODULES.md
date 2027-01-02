# calibrat3 module reference

One entry per ES module: purpose, key exports, what it imports from the project.
Vendored globals (`MP4Box`, `DataStream`, `cv`) and `lib/` are not listed as imports.

---

## root

### app.js
Entry point: `import { initApp } from './calib/initialization.js'; initApp();`

### index.html / styles.css
All markup (stages 1–5, video panel, diagnostic log) and styling. Element ids are
the contract with the `ui/stage-*.js` modules.

---

## calib/ — pure logic

### calib/board.js
Board config + object points (single source of truth).
Exports: `DICT_NAMES`, `DEFAULT_BOARD`, `normalizeBoard`, `boardKey`, `numCorners`,
`numMarkers`, `cornerObjectPoint`, `objectPointsForIds` (flat Float64Array),
`allCornerObjectPoints`, `boardSize`, `dictNameFromToml`, `tomlFromDictName`.
Imports: none.

### calib/board-presets.js
The 13 ChArUco boards calib.io sells, as data (`CALIBIO_PRESETS`: id
`calibio-<plate>-<coarse|fine>`, SKU, plate, rows, cols, square/marker mm, dictionary
`DICT_5X5_1000`, first id 0, legacy false, label, source URL), with what calib.io's page
does not state and how it is filled in. Exports: `CALIBIO_PRESETS`, `CALIBIO_DICT`,
`CALIBIO_SOURCE`, `presetById` (id or SKU), `presetBoard` (→ board config: cols = squares X),
`presetForBoard` (value-for-value match or null), `presetGrids`, `gridMarkerCount`.
Imports: board.

### calib/board-identify.js
Which calib.io board is in the video, from `detectMarkers` output (dictionary, ids, each
marker's 4 corners). For marker pairs near each other in the image, each candidate grid
predicts the second marker from the first one's corners and both ids; the right column
count fits ~all pairs, a wrong one misplaces every pair across rows. Size from `squareHint`
only (an image can't tell two sizes of a grid apart). Exports: `identifyCalibioBoard(obs,
{squareHint})` → `{status: match | size-ambiguous | undecided | no-match, preset, candidates,
grid, scores, reason}`, `scoreGridsOnImage`, `markerSquares(rows, cols, legacy)`, `dictFamily`,
`IDENTIFY_DEFAULTS`, `AUTO_SEARCH` (dictionaries tried, markers that are `enough`, frames
looked at: shared by the app and the command line), `sizeAmbiguityText(r)` (the "which size?"
sentence of a size-ambiguous result; each caller adds how to pick). Imports: board-presets.

### calib/geometry.js
Rotations/poses/projection in pure JS. Exports: `rodriguesToMatrix`, `matrixToRodrigues`,
`matrixToQuaternion`, `quaternionToMatrix`, `quaternionToRodrigues`, `rodriguesToQuaternion`,
`quaternionAngle`, `averageQuaternions`, `robustAveragePoses`, `relativePose`,
`composePoses`, `invertPose`, `projectPoint`, `projectPoints`, `rmsPointError`,
`makeCamera`, `toWasmCamera`, `cameraCenter`, `median`, `percentile`, vector helpers.
Imports: none.

### calib/detection-store.js
`DetectionStore` — Map<frame, per-view {ids:Int32Array, corners:Float32Array}>.
`set/get/count/has/touch`, `frames()`, `unread()` (per view, the frames whose image was never
read: no record at all), `framesForView`, `viewsWithMin`, `commonIds`
(true intersection), `commonCount`, `cornerForId`, `summary`, `toJSON/fromJSON`
(base64; `fromJSON` throws on anything `toJSON` does not write: one entry per camera per frame,
corners for every id, each frame once), `toPlain/fromPlain` (structured clone for workers). Also
`b64FromTyped`, `typedFromB64`, `frameNumber` (a frame number from a file: a whole number, or one
written as text, "12", read as 12; anything else throws). Imports: none.

### calib/covisibility.js
`buildCovisibilityGraph(store, minCovisible, excluded)` → `{numViews, edges, pairCounts}`;
`findPoseChain(graph, refIdx)` → `{parent, order, unreachable}` (BFS, most-covisible
neighbour first); `pairFrames`, `edgeKey`, `pathToRoot`. Imports: none.

### calib/detection-options.js
The ChArUco detector settings shared by the app's Detection settings panel, the detect worker
and the command line's flags: `fastMarkers`, `minMarkers` (CharucoParameters, 1 or 2),
`recoverMarkers` (refineDetectedMarkers with the board), `minMarkerPerimeterRate`,
`markerRefinement` (`subpixel` | `none`, marker corners only), `adaptiveThreshWinSizeMax` (3 to 1000 px).
Exports: `DETECTION_DEFAULTS` (the detector as it was before the settings existed),
`normalizeDetectionOptions` (fills defaults, reads numeric strings, throws naming the setting),
`detectorKey` (cache key of what builds the detectors), `changedDetectionOptions`,
`describeDetectionOptions` (log text), `MARKER_REFINEMENTS`. Imports: none.

### calib/frame-selection.js
`stridedFrames(total, target)`; `parseFrameList(text)` (the CLI's `--frames`: 0-based numbers and
inclusive ranges → sorted, unique; throws on a bad token); `selectFramesForCoverage(samples,
imageSize, {maxFrames, grid})` greedy grid-coverage subset; `coverageFraction`. Imports: none.

### calib/intrinsics.js  (needs `cv`)
`calibrateIntrinsics(cv, samples, imageSize, board, flags)` wraps
`calibrateCameraExtended`; `reprojectFrames(cv, K, dist, samples, board)` solvePnP +
pure-JS reprojection per frame; `computeIntrinsicsForCamera(cv, allSamples, imageSize,
board, {minCorners, exclusions, maxFrames, flags, onProgress})` = filter → select →
calibrate → evaluate all valid frames. Also (no `cv`): `distortionFlags(model)` (the
`Distortion model` choice → calibrateCamera flags), `intrinsicsSamples(store, view)` (a
view's frames with ≥ 4 corners). Imports: board, frame-selection, geometry.

### calib/extrinsics.js  (needs `cv`)
`solveBoardPose`, `computeRelativePoses(cv, store, graph, chain, intrinsics, board, opts)`
(pose cache per (frame,view), robust quaternion average, per-pair residuals),
`chainAbsoluteExtrinsics(relPoses, chain, refIdx, n)`. Imports: board, covisibility, geometry.

### calib/triangulation.js
`computeCrossViewReprojection(store, intrinsics, extrinsics, opts)` — per frame,
ids seen by ≥2 cameras, pure-JS DLT (`triangulateDLT(obs, cams)` on
`undistortToNormalized` coordinates; the `sba` argument is kept for API compatibility
and unused — the WASM `triangulate_points` was measured to be off by ~3 mm / 1.5 px on
exact data), per-camera reprojection; compact typed-array records + summary.
`indexReprojectionByFrame`. Imports: geometry.

### calib/bundle-adjust.js
`bundleAdjust(input, config, {onIteration})` — sparse Levenberg–Marquardt bundle
adjustment in plain JS with the same input/output shapes as the WASM wrapper
(cameras as `{rotation (quaternion w,x,y,z), translation, focal, principal, distortion}`,
points, observations, `point_to_frame`, `meta.pointIds`). Camera model per
`INTRINSIC_MODELS` (`fxfy-c-k1-k2` = UI default, `f-k1` = aniposelib's model, `f-c-k1`, `f-k1-k2`,
`fixed`); optional soft board-rigidity term (`board_weight` px per mm, per-frame board
poses as unknowns, initialised with `fitRigidTransform` = Horn's quaternion method);
Schur elimination of points then boards, dense Cholesky on the camera block; IRLS
robust losses; reference camera fixed; metric scale re-anchored to the board when the
rigidity term is off. Also exports `projectWithJacobian`. Imports: geometry, board.

### calib/sba.js
`prepareSbaInput(reproj, intrinsics, extrinsics, {excludedFrames, maxPoints, minPairFrames})`
(with `meta.pointErr` per point), `thinFrames(frames, maxPoints, nViews, minPairFrames)` (the
point cap: every n-th frame, but each camera pair keeps `MIN_PAIR_FRAMES` of its own), `filterSbaInput(input, keepMask)`, `evaluateSbaObservations`,
`outlierSchedule(start, end, rounds)`, `sbaReferenceIndex`, `applySbaResults(result,
input, intrinsics, extrinsics)` → new arrays, `pairErrorBounds`, `DEFAULT_SBA_CONFIG`
(engine `js`, model `fxfy-c-k1-k2`, loss none). Imports: geometry.

### calib/refine.js
Bundle-adjustment orchestration shared by the app (`ui/stage-extrinsics.js` runSba) and
the command line. `refineCalibration({intrinsics, extrinsics, reproj, initialSummary,
imageSizes, viewNames, board, referenceView, excludedFrames, options, reproject, solve,
log, progress, onLiveCost})` → `{improved, best, attempts, s0, schedule}`: anipose-style
start point, threshold schedule, rounds of reject → solve → re-triangulate
(`sbaAttempt`), model selection; the expensive steps come in as callbacks (the calib
worker's `reprojection` / `sba` requests). `sbaResultRecord(refined)` = the
`state.sbaResult` record; `reevaluatePerFrame(intrinsics, store, board, request)` re-solves
per-frame poses with refined intrinsics; `DEFAULT_REFINE_OPTIONS` (the SBA panel's
defaults); `fmtMs`. Imports: sba, geometry.

### calib/initialization.js
`initApp()` — wires log panel, stages, video panel, loaders (sample / folder / saved
session), global hotkeys (`X`, `{ }`), starts `DetectorPool` + `CalibWorker`. Every open and every
saved session's load goes through `asked`, which holds its claim (ui/session-claims) from the click
until it has ended: the last session asked for is the one open, and a saved session waits for the
opens asked for before it. `useSessionBoard` fills the board form from board.toml, or reports one
that could not be read or leaves values out (error banner) or is not there (log). A restored session
redraws every stage, the TOML preview and the export buttons from the restored state, the parts
the file leaves out too (a file without detections clears the open session's results from the
screen); a file without a board leaves the board form as it is.
`reportUnopened` adds to the error banner the cameras whose video could not be opened, and why.
Imports: ui/app-state, ui/log-panel, ui/stages, ui/video-panel, ui/stage-*, ui/events,
ui/session-claims, ui/worker-controls, loading/folder-loader, import-export/session-save.

---

## ui/

### ui/app-state.js
`state` (views, board, detectionOptions (the last batch run's detector settings, saved with
the session), detections, sampledFrames, thumbnails, intrinsics[],
extrinsics[], extrinsicsMeta, reproj, reprojByFrame, sbaResult, referenceView,
exclusions{intrinsics,extrinsics}, overlays, activeExclusion), `controllers`
{video, pool, calib}, `viewNames`, `cameraColor`, `resetCalibrationState`,
`resetDownstreamOfDetection`. Exposes `window.__calibrat3`. Imports: calib/board.

### ui/events.js
`on(type, fn)`, `emit(type, payload)`. Event names documented in the file header. `session-closed`
comes as soon as another session starts to open: every stage clears what it shows of the old one
there, not at `session-loaded`, which never comes when no video opens. `detections-cleared` does the
same for the calibration stages when a batch detection starts.

### ui/session-claims.js
Which session `state` holds, and which running work belongs to it; no DOM. `sessionClaims.request(onLost)`
for an open or a saved session's load, `sessionClaims.work(onLost)` for a detection or a calibration
step. A claim has `take(why)` (a request replaces the session: running work and earlier requests lose
their claims; work replaces the results: other running work does), `lost`, `check()`
(throws `SessionReplaced`; call it right after each `await`, before writing), `earlier()`,
`afterEarlier()`, `end()` and `drop(why)` (the user cancelled this work: lost, like one whose session was
replaced). Imports: none.

### ui/log-panel.js
Ring-buffer log with rAF-batched DOM flush. `initLogPanel`, `log(msg, level)`,
`debug`, `onLog`, `dumpLog`, `clearLog`, `setVerbose`, `fmtMs`.

### ui/stages.js
`toggleStage/expandStage/collapseStage`, `setStageStatus`, `setupStageHeaders`,
`Progress` (rAF-coalesced bar: show/set/hide/fail/cancel), `claimStep(name, progress, onLost)` (a
detection's or calibration step's claim on the open session: when that is replaced, the bar goes and
the log says the result is dropped), `showError(msg, {add})` (with
`add`, after what the banner already says), `hideError`, `$`, `el`, `numInput/intInput`, `setEnabled`, `errorColor`, `nextTick`.
Imports: log-panel, session-claims.

### ui/video-panel.js
`setupVideoPanel()` (VideoController, transport, seekbar, overlay toggles, resize
handle), `loadSession(sessionDesc, claim)` (closes the open session and emits `session-closed`, opens
decoders in parallel, builds canvases, emits `session-loaded`; stops, writing nothing more, when a
later request takes over; a view whose video can't be opened or has no frames is left out, the
reason in its `openError`), `updateFrameInfo`, `registerKeyHandler`.
Imports: app-state, loading/video, loading/folder-loader, log-panel, stages, overlays, events.

### ui/worker-controls.js
`startWorkers`, `setDetectionWorkersBusy`, `waitForDetectionWorkers` — top-bar
Auto/manual worker counts, initialization, idle resizing, status and busy locks. The status
follows each pool's `onReady`, so it clears "failed" once a detection or calibration request
has started the workers again after a failed count change. "Workers: failed, no answer" is a start
that heard nothing (loading/worker-start.js); the status's tooltip says which pool failed and at
which step.
Imports: app-state, stages, log-panel, loading/detect-pool, loading/calib-client.
Manual counts are not remembered across page loads. Text the field cannot parse ("3e",
`validity.badInput`) is refused with a message like any other bad count, never read as Auto.

### ui/overlays.js
`drawAllOverlays(frame)` — detections (green), intrinsic reprojection (red X, via
geometry.projectPoints from stored rvec/tvec), triangulated reprojection (blue +),
legend + footer with per-frame errors and exclusion flags. `drawCorners`.
Imports: app-state, calib/board, calib/geometry.

### ui/frame-strip.js
`FrameStrip(canvas, {height, onClick, tooltip, tooltipEl})` — `setData({frames,
colorFn, excluded, marked})`, `setExcluded`, `setCurrent` (O(1) blit of a cached
base). Colormaps `viridisLike`, `errorColormap`.

### ui/virtual-table.js
`VirtualTable(container, {columns, rowHeight, height, onRowClick, rowKey, rowClass})`
— `setRows`, `setSelected(key, {scroll})`, `scrollToRow`. Only visible rows in the DOM.

### ui/plots.js
`SwarmPlot(canvas, tooltipEl, {yLabel, log, height, onClick, formatTooltip})` —
`setData(groups, {thresholds, note})`; grid-bucket hover index; medians.
`drawLineChart(canvas, values, opts)` for SBA cost history.

### ui/gallery.js
`FrameGallery(container, {getThumb, onSeek, onToggleExclude, limit})` — `setItems`,
`updateExclusions`, `setCurrent`; IntersectionObserver-lazy object URLs.

### ui/stage-detect.js
Board form (`getBoardFromForm`, `setBoardForm`: also selects the preset the values are, or
Auto for board.toml `preset = "auto"`; a file's board goes when its session closes, and the form is
again what it was before, unless the user has changed it since; `setBoardSource`, the note beside
"Board"), the Board preset select (Custom / Auto / the calib.io
boards; a preset fills and locks the fields; `boardPresetChoice`), `?board=` / `?square=`
URL parameters (`boardSetByUrl`: a URL board wins over board.toml; `squareSetByUrl`), Auto (`resolvePreset`
before the pattern probe: `pool.markers` on the current frame then up to 11 more, through
calib/board-identify's `AUTO_SEARCH` and `sizeAmbiguityText`, cached per session), sampling info, the Detection settings panel (`getDetectionOptions`, `setDetectionForm`), `detectCurrentFrame`,
`runBatchDetection` (sequential decode → pool, in-flight cap, cancel, throttled
progress, summary log; both stop, writing nothing more, when another session is opened or loaded,
and a batch ends the calibration steps still running on the detections it replaces), `renderResults` (strip + virtual table + filters; hides them when there
are no detections), `stepSampled`.
Imports: app-state, calib/detection-store, calib/board, calib/board-presets,
calib/board-identify, calib/frame-selection, calib/detection-options, log-panel, stages, frame-strip, virtual-table,
events, video-panel, worker-controls.

### ui/stage-intrinsics.js
`setupIntrinsicsStage`, `computeIntrinsics` (per-camera worker requests with progress; drops its
result when another session was opened meanwhile, as do the extrinsics, bundle adjustment and revert),
`renderResults` (table, strip of max error, swarm, gallery), `toggleIntrinsicsExclusion`,
`stepWorst`. Imports: app-state, log-panel, stages, frame-strip, plots, gallery, events.

### ui/stage-extrinsics.js
`setupExtrinsicsStage`, `computeExtrinsics` (worker: graph → poses → chain, then
reprojection), covisibility matrix + pose table, strip/plot/gallery of cross-view
errors, `runSba` / `revertSba`, `toggleExtrinsicsExclusion`, `stepWorst`.
Imports: app-state, log-panel, stages, frame-strip, plots, gallery, calib/triangulation,
calib/sba, calib/geometry, events.

### ui/stage-export.js
`setupExportStage`, `buildToml`, `updateTomlPreview` (also the export buttons, and Stage 5's status
back to "Waiting for calibration" when there is no TOML); saves TOML / JSON /
board.toml / session into the session folder (`state.sessionDirHandle`) when the
browser can, else downloads, and logs where each file went. Imports: app-state,
import-export/*, log-panel, stages, events.

---

## loading/

### loading/video.js
`OnDemandVideoDecoder` — `init(url|File)`, `getFrame(i)` (LRU ImageBitmap; streaming
display decode that keeps the decoder open between seeks, GOP byte cache, optional
reduced-resolution `bitmapScale`), `iterateFrames(frames, {maxPending, signal})`
(single sequential pass, GOP-grouped, back-pressured, yields `{frame, videoFrame}`; a frame that
can't be decoded is not yielded; `signal` stops it at once, also in a read that is stuck), both with open GOPs (`hasOpenGops`, `leading`: CLAUDE.md 1c),
`readSampleRange`, `close`, `stats`. `VideoController` — coalesced `seekToFrame`,
`redraw`, playback, seekbar, keyboard, zoom/pan; a view whose video can't be read at a frame is left
blank, stops playback and is reported (`onFrameUnread`), and the next seek tries again.
`info.fragmented` says whether the file is a fragmented MP4. Imports: sample-table, server-read.

### loading/sample-table.js
Pure (no DOM): an MP4's sample table through mp4box.js. `readSampleTable(MP4Box,
readBytes, fileSize, {chunkSize})` reads until mp4box has the moov; for a FRAGMENTED
MP4 (empty moov, samples listed in each moof — campy's videos, ffmpeg `-movflags
frag_keyframe`) it then walks the rest box by box, giving mp4box every moof but only
each mdat's header, through a `chunkSize` read window (payloads of larger fragments
are skipped). `completeSamples(samples, fileSize)` drops frames cut off at the end of
a crashed file, and a file without a moov is refused; `trackDurationSec(track, samples)` is the header's duration, or the
samples' when the header says 0. Exports: `readSampleTable`, `completeSamples`,
`trackDurationSec`, `CHUNK_SIZE`. Imports: none.

### loading/detect-worker.js  (classic worker)
`importScripts` opencv.js; caches dictionary/board/detectors per board key and detector
settings (`configure` options, calib/detection-options.js; optional marker recovery runs
`refineDetectedMarkers` before `detectBoard`); `detect`
draws the transferred VideoFrame/ImageBitmap to an OffscreenCanvas, runs
`detectMarkers` + `detectBoard`, optional JPEG thumbnail; replies with transferred
typed arrays. A `detect` message with `gray` (Uint8Array luma, the command line's
ffmpeg frames) instead of `image` skips the canvas. `markers` request: ArUco markers only (no
board configured), in each of a list of dictionaries until one finds enough, with every
marker's 4 corners (board identification); takes `image` or `gray` too.

### loading/load-opencv.js  (classic script, `importScripts`ed by both workers)
`loadOpenCV()` — fetches opencv.js piece by piece and runs it, sending `{type:'starting', step}`
on the way (`startStep(step)`), so the page can tell a slow load from a stalled one.
`fetchInPieces(url, name, tell, signal)` does the fetching, also for the calibration worker's solver. From a
`file:` URL (the command line) it is a plain `importScripts`.

### loading/worker-start.js
`unlessQuiet(ready, limitMs, where)` — fails a start of the workers once none of them has said
anything for `START_QUIET_MS` (60 s; 0 = never); `workerSpoke()` (any worker, of either pool,
said something), `describeSteps(steps)`. Used by detect-pool and calib-client, which also limits the
solver's load with it, and server-read. Imports: none.

### loading/server-read.js
`readFromServer(url, options)` → `{response, body: Blob}` — `fetch` and the whole answer, or an error
(`quiet: true`) and the request given up once the server has sent nothing for `START_QUIET_MS`. What
arrives counts for the workers' clock, and what the workers say for this one. Used by video.js and
folder-loader.js for the sample session, whose files come from the app's server.
Imports: loading/worker-start.

### loading/detect-pool.js
`DetectorPool({size, log, onReady, startQuietMs})` — `init`, `configure(board, options)` (options checked by
calib/detection-options; settles once every worker has answered, and after one fails no board
counts as configured, so the earlier settings are rebuilt when asked for again), `resize(n)`
(idle only; 0 = Auto, `autoSize`; a pool that failed to start, e.g. a worker script that did not
load or never answered, is dropped, so the next `resize`, `init` or `configure` starts it again at the count asked
for; `onReady(ok, error)` reports each start that settles, whoever started it), `detect({frame, view, image | gray, width, height,
wantThumb})` → Promise, `markers({frame, view, image | gray, width, height, dictNames, enough})`
→ Promise (no configure needed), least-loaded dispatch, `stats`, `terminate`.

### loading/calib-worker.js  (classic worker)
`importScripts` opencv.js + dynamic `import()` of calib modules; sba-solver-wasm is loaded by the first
`sba` request with `engine: 'wasm'`, which reports it (`loading` with a step, then `loaded`) and stops
waiting for it on `giveUp`.
Requests: `intrinsics`, `extrinsics`, `reprojection`, `sba`, `ping`; replies `progress`
/ `result` / `error` / `log`.

### loading/calib-client.js
`CalibWorker({log, size, onBusyChange, onReady, startQuietMs})` — a small pool (default `min(4, cores-2)`) so per-camera
intrinsics run in parallel; `init`, `resize` (0 = Auto), `request(type, payload, {onProgress})`, `terminate`.
A pool that failed to start is dropped, so the next `resize`, `init` or `request` starts it again;
a request whose solver load hears nothing for `startQuietMs` fails, and the worker stays;
`onReady(ok, error)` reports each start that settles, whoever started it.

### loading/folder-loader.js
`buildSession(entries)` (flat / nested layouts, board.toml discovery),
`scanDirectoryHandle` (keeps the folder as `session.dirHandle`), `scanFileList`,
`pickSessionFolder` (the picker alone: `{handle}` for `scanDirectoryHandle`), `loadSampleSession`,
`VIDEO_EXT`. A board.toml that is there but can't be read or parsed is `session.boardError`;
the sample's, when the server stopped answering, ends the open.
`unopened(views)` lists the cameras whose video did not open, with the reasons (their `openError`).
Imports: import-export/toml, loading/server-read.

### loading/opencv-ready.js
`waitForOpenCV(cvGlobal)` — resolves the initialized module for either UMD flavour.

---

## import-export/

### import-export/toml.js
`calibrationTomlFromResults({viewNames, intrinsics, extrinsics, referenceView, board,
sessionName, sampledFrames, refinedBySba, reproj})` (the Export stage's TOML, shared with
the command line), `generateCalibrationToml(cameras, meta)`, `parseCalibrationToml`, `generateBoardToml`,
`parseBoardToml`, `missingBoardValues(board)` (which of the five `BOARD_VALUES` a board.toml does not
give, for `preset = "auto"` only its size: the app warns, the command line stops, but not for Auto), `parseSimpleToml`, `parseTomlTables`. board.toml's `preset` key: a preset
id or SKU fills the values the file leaves out (the file's own win), `"auto"` sets
`board.preset = 'auto'`; the writer adds `preset = "<id>"` when the board is a preset.
Imports: calib/board, calib/board-presets.

### import-export/sba-json.js
`generateCalibrationJson(state)` — cameras, board, observations, triangulated points,
SBA + reprojection metadata (flat arrays). Imports: calib/board.

### import-export/session-save.js
`serializeSession(state)`, `validateSession(saved, state)`, `restoreSession(saved, state)`,
`saveText(filename, content, {type, startIn})` (save dialog opened in the `startIn`
folder via the File System Access API, else a download), `downloadText`,
`SESSION_FORMAT_VERSION`. Saves `detectionOptions` (null in sessions saved before the
detector settings existed: unknown, so restoring one leaves the Detection settings panel as it
is). `validateSession` also refuses a file whose `detectionOptions` `normalizeDetectionOptions`
refuses, so such a file changes nothing. `restoreSession` decodes every part of the file and
checks it is the shape `serializeSession` writes (board through `normalizeBoard`, detections,
exclusions, reference camera, each camera's intrinsics and extrinsics with every field the stages,
overlays and exports read, relative poses, SBA result) before it assigns anything, so a file that
fails throws an error naming the part, with nothing changed; one that passes can be drawn, saved
and exported. Frame numbers written as text (detections, sampled frames, exclusions) are read as
numbers through `frameNumber`. A file without a board keeps the open one. Imports:
calib/detection-store, calib/board, calib/detection-options.

---

## cli/ — command line (Node only)

### cli/calibrate.mjs
`node cli/calibrate.mjs <session-folder> --out calibration.toml [...]` — the app's pipeline
without a browser: scan the folder (`buildSession`), probe each video, stride the frames
(`stridedFrames`) or take the `--frames` list (`parseFrameList`, `@FILE` read by `frameListArg`), batch detection (DetectorPool, gray frames from ffmpeg), intrinsics /
extrinsics / reprojection (CalibWorker requests), `refineCalibration`, then
`calibrationTomlFromResults`; optional `--session-out` (`serializeSession`) and `--report`
(JSON, also written when the run fails: `ok`, `exitCode`, `error`, `board` — which board and how
it was chosen, with Auto's evidence — and `cameras`, one row per view; fields in README.md).
The board (`boardRequest`, `boardSpec`): `--board <preset id | SKU | auto>` replaces board.toml;
otherwise board.toml as the app reads it (its `preset` key, `"auto"` included), with the board
flags overriding its values; without either, all five board flags. Auto (`autoBoard`): `pool.markers`
on gray frames (fast seek) spread over the sampled frames, every view, through
`identifyCalibioBoard` with `--square` (or board.toml's `square_length`) as the size hint; when
it can't decide, exit 3 with the app's message. `--list-boards`. Detector settings
(`detectionArgs`): `--fast-markers`, `--min-markers`, `--marker-recovery`, `--min-marker-size`,
`--marker-refinement`, `--max-threshold-window` → calib/detection-options, also used by the
pattern probe; recorded in the report's `options.detection` and the session. Same defaults as the app's form.
A value flag given an empty value is a usage error, whichever flag it is (`refuseEmptyValues`, over
the `OPTIONS` table). `--help` lists every option. Imports (besides the pipeline): calib/board-presets, calib/board-identify.

### cli/ffmpeg-video.mjs
`probeVideo(file)` — the app's frame table (sample-table.js + mp4box: count, size, fps,
B-frames), plus ffprobe's decoded size; `grayFrames(file, {width, height, totalFrames,
wanted, threads})` — async generator of `{frame, gray}` from `ffmpeg -ignore_editlist 1
-noautorotate -fps_mode passthrough -pix_fmt gray -f rawvideo`, back-pressured, checks that
ffmpeg emitted one picture per sample; `grayFrameAt(file, seconds)` (board-pattern probe);
`ffmpegVersion`.

### cli/web-worker.mjs, cli/worker-host.mjs
`NodeWebWorker` / `installWebWorker()` — the browser `Worker` API over `worker_threads`, so
DetectorPool / CalibWorker and `loading/detect-worker.js` / `loading/calib-worker.js` run
unchanged. The host provides `self`, `location`, `postMessage`, `onmessage`, `close`,
`importScripts` (classic-script eval, plus a `require` for Emscripten's Node probe) and
`fetch` for `file:` URLs (sba-solver-wasm's .wasm), then `import()`s the worker script.

### cli/slurm-calibrate.sbatch
Slurm job template: `module load ${FFMPEG_MODULE:-ffmpeg/6.1}`, Node from `~/opt/node-*/bin`, runs calibrate.mjs
with `--session-out` / `--report` next to the TOML.

---

## tests/
- `harness.mjs` — environment-agnostic `test/run/assert/approx/loadText`; reports to
  `globalThis.__calibrat3TestReporter` when the browser runner installs one, else console.
- `simulated-clock.mjs` — timers on a clock the test moves (`simulated(fn, globals)`, `watch(promise)`).
- `run-mjs-tests.mjs` — runs each `test-*.mjs` in its own Node process.
- `test-runner.html` — imports the same `test-*.mjs` files in the browser
  (`/tests/test-runner.html`, also on GitHub Pages).
- `test-board`, `test-board-presets`, `test-board-identify`, `test-geometry`, `test-detection-store`, `test-covisibility`,
  `test-frame-selection`, `test-folder-loader`, `test-sba`, `test-toml`, `test-session-save` (a saved session
  restores as it was; each part in a shape the app never writes refuses the file, names the part
  and changes nothing; frame numbers written as text restore as numbers), `test-session-claims` (who
  owns the state when opens, saved sessions and running steps overlap, in every order),
  `test-server-read` (the sample session's files: the same limit, shared with the workers' start),
  `test-worker-start` (a start nobody answers fails and the next use starts the workers again, a slow one
  that moves is not cut off; the same for the bundle adjustment solver; simulated clock and workers).
- `cli/test-worker-steps.mjs` (Node only) — the messages the real workers send while they start and while
  the solver loads, and that cross-view reprojection loads nothing.
- `cli/test-ffmpeg-frames.mjs` (Node only, needs ffmpeg) — ffmpeg frame N is the app's frame N
  on B-frame videos (H.264, fragmented H.264, fragmented HEVC) whose frames show their own
  number as a barcode (`cli/barcode-video.mjs`).
- `cli/test-cli-board.mjs` (Node only, needs ffmpeg) — `--list-boards`, bad `--board` (exit 2),
  Auto on the sample session's DICT_4X4 board (exit 3, report written), board.toml
  `preset = "auto"`, and the report's `ok` / `board` / `cameras` fields on a full run.
- `e2e/smoke-pipeline.mjs`, `e2e/stress-synthetic.mjs`, `e2e/real-session.mjs`,
  `e2e/board-presets.mjs` (presets, Auto, `?board=`, on a synthetic calib.io session) — Playwright,
  headless Chromium, real workers/WebCodecs/WASM. `e2e/cli-parity.mjs` — the command line vs
  the app on the same session (frame numbering, pixels, detections, calibration). See
  `e2e/README.md`.

## scripts/
- `compare-detections.mjs` — does a change move what the detector finds? Runs `cli/calibrate.mjs`
  on each session from a git ref (default `origin/main` if it exists, else `main`; exported with `git archive`) and from the working
  tree, then compares corner ids and positions (`ms` ignored; frame-views differing, corners only
  on one side, corners moved and the largest shift) and calibration.toml without comments. Options
  after `--` go to both runs. Exit 0 identical, 1 differs, 2 a run failed. Exports
  `compareDetections(a, b)` (two DetectionStore JSONs). Node ≥ 20 and ffmpeg, like the CLI.
- `make_synthetic_session.py` — renders an N-camera, M-frame synthetic ChArUco session
  (anipose-style layout) with `calibration_gt.toml` ground truth for the stress test; any
  board (`--board-x/--board-y/--square/--marker/--dict-bits`), `--board-toml auto|none`.
