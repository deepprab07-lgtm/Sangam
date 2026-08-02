export { applyEdits } from './ops.js';
export type { EditOp, OpResult, ApplyResult, ApplyError } from './ops.js';
export { ProjectStore, DocumentError } from './store.js';
export type { Snapshot, HistoryEntry } from './store.js';
export {
  sequenceDuration,
  summarizeTimeline,
  clipAt,
  sourceTimeAt,
  videoTracksBottomUp,
  audioTracks,
  trackAudible,
  trackVisible,
  clipHasPicture,
  clipHasSound,
  remapWordsToTimeline,
} from './timeline.js';
export {
  findRelinkCandidates,
  isVirtualMedia,
  mediaAbsolutePath,
  mediaOnline,
  offlineMedia,
  sourceTimecodeAt,
} from './media-link.js';
export type { RelinkCandidate } from './media-link.js';
export type { TimelineSummary, SequenceBrief, SourceWord } from './timeline.js';
export { probeMedia, importMedia, ImportError, MAX_IMPORT_BYTES } from './probe.js';
export type {
  Renderer,
  FrameRequest,
  FrameResult,
  ContactSheetRequest,
  ExportRequest,
  ExportResult,
  ExportEncoder,
  ExportFormat,
  ScopeKind,
  ScopeRequest,
} from './render/types.js';
export { ffmpegBin, ffprobeBin } from './render/bin.js';
export { SAMPLE_MEDIA, sampleMediaPath } from './render/sample.js';
export { EFFECT_CATALOG, allEffectSpecs, effectSpec, effectTypes, undescribedParams } from './render/catalog.js';
export { compileSgfx, validateManifest, SgfxError } from './render/sgfx.js';
export type { SgfxManifest, SgfxStep } from './render/sgfx.js';
export {
  allSgfx,
  installSgfxDir,
  registerSgfx,
  sgfxById,
  sgfxLoadReport,
  sgfxSource,
} from './render/sgfx-registry.js';
export { readSgfxDir } from './render/sgfx-load.js';
export type { SgfxLoadResult, SgfxRejection } from './render/sgfx-load.js';
export { applySgfxRuntime, sgfxDir, suggestedSgfxDir } from './render/sgfx-runtime.js';
export { applyFilterCaps, declinedEffects, filterMissing, setFilterCaps } from './render/filter-caps.js';
export type { SgfxRuntime } from './render/sgfx-runtime.js';
export { BUILTIN_SGFX } from './render/sgfx-builtin.js';
export { RENDERER_COLOR, colorDeviations, colorWarnings } from './render/color-policy.js';
export type { ColorDeviation } from './render/color-policy.js';
export type { EffectSpec, ParamSpec } from './render/catalog.js';
/**
 * Which path served the last frames — the fast Rust compositor or the ffmpeg
 * fallback, and why it fell back. Exported so a host or a UI can SHOW that
 * ("served by the fast path") rather than leaving the user to guess why a
 * scrub is smooth in one project and not another.
 */
export { resetRustPathTrace, rustPathTrace } from './render/ffmpeg.js';
export type { RustPathTrace } from './render/ffmpeg.js';
export { FfmpegRenderer, buildEncodeArgs, roundedMaskSteps } from './render/ffmpeg.js';
export {
  animatableCommand,
  buildEffect,
  buildTextLayerSteps,
  effectFilters,
  exportLane,
  effectStage,
  filterPath,
  isUltraKeyV2,
  shapeRasterParams,
} from './render/effects.js';
export type { EffectBuild, EffectBuildOptions, TextUnitDraw } from './render/effects.js';
export { MAX_SHAPE_PX, rasterizeShape, shapeVertices } from './render/shapes.js';
export type { GeneratedAsset, ShapeRaster, ShapeRasterParams } from './render/shapes.js';
export { MAX_UNITS, hasComplexScript, layoutText, loadFontMetrics } from './render/textlayout.js';
export type { FontMetrics, LayoutUnit, TextLayout } from './render/textlayout.js';
export {
  compressSeries,
  defaultAnimatorProps,
  evaluateTextUnits,
  linearSeriesExpr,
  seriesIsConstant,
} from './render/textanim.js';
export type {
  AnimatorState,
  SeriesPoint,
  TextBaseState,
  TextUnitsResult,
  UnitState,
} from './render/textanim.js';
export { planBeatMarkers } from './markers.js';
export type { BeatDetectionResult, BeatMarkerOptions } from './markers.js';
export { applyTemplate, createTemplate, TemplateError } from './template.js';
export type {
  CreateTemplateOptions,
  CreateTemplateResult,
  InstantiateTemplateRequest,
  TemplateApplyResult,
} from './template.js';
export {
  DUCK_DEFAULTS,
  MAX_GAIN_DB,
  MIN_GAIN_DB,
  dbToLinear,
  duckCurve,
  mergeSpeechRanges,
  speechFromSilences,
  speechFromWords,
} from './ducking.js';
export type { DuckCurve, DuckCurveRequest, DuckOptions, Region, SpeechRange, TimedWord } from './ducking.js';
export { otioDurationSeconds, toOtio, writeOtio } from './interchange/otio.js';
export { generateAss, groupCaptionLines } from './render/ass.js';
export { generateSrt } from './render/srt.js';
export {
  cuesToWords,
  detectSubtitleFormat,
  parseSubtitles,
  SubtitleError,
} from './interchange/subtitles.js';
export type {
  ImportedWord,
  ParsedSubtitles,
  ParseOptions as SubtitleParseOptions,
  SubtitleCue,
  SubtitleFormat,
} from './interchange/subtitles.js';
export type {
  OtioDrop,
  OtioExportOptions,
  OtioExportResult,
  OtioTimeline,
} from './interchange/otio.js';
export { KINETIC_STYLES } from './kinetic.js';
export type { KineticAnimatorDef, KineticCurvePoint, KineticStyleDef } from './kinetic.js';
export {
  buildCube,
  hslKeyMask,
  hslKeyMaskCube,
  hueBandDesaturateCube,
  hueCurvesCube,
  rgbToHsl,
  hslToRgb,
  sampleHueWheel,
  HUE_NODES,
  LUT_SIZE,
} from './render/luts.js';
export type { GeneratedLut, HslKeyParams, HueCurvesParams } from './render/luts.js';
export {
  ColorMatchError,
  matchClipColor,
  matchColorParams,
  sampleMediaStats,
  statsFromRgb24,
} from './render/color-match.js';
export type {
  ColorBasicParams,
  ColorMatchResult,
  ColorStats,
  MatchClipColorRequest,
  MatchClipColorResult,
} from './render/color-match.js';

export { RigError, applyLinks, controlEffects, controlLabel, controlValue } from './rig.js';

export { ENVELOPE_HZ, SyncError, analyzeSync, audioEnvelope, bestOffset, crossCorrelate } from './sync.js';
export type { SyncOptions, SyncResult } from './sync.js';
export { angleCount, multicamView } from './render/multicam.js';
