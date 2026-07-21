#!/usr/bin/env node
"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");
const {
  SCHEMA_VERSION,
  ComposeError,
  configureMediaTools,
  errorObject,
  isImageAsset,
  parseArgs,
  spawnCapture,
  toPosix,
  validateProject,
} = require("./validate.js");

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function finiteNumbers(text, pattern) {
  return [...String(text || "").matchAll(pattern)].map((match) => Number(match[1])).filter(Number.isFinite);
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function standardDeviation(values) {
  if (!values.length) return 0;
  const mean = average(values);
  return Math.sqrt(values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / values.length);
}

function visibleTextLength(value) {
  return String(value || "").replace(/\s+/g, "").length;
}

function classifyMotion(score, still = false) {
  if (still) return "still";
  if (!Number.isFinite(score) || score < 0.006) return "very_low";
  if (score < 0.015) return "low";
  if (score < 0.04) return "medium";
  return "high";
}

function parseMotionMetadata(text) {
  const values = finiteNumbers(text, /lavfi\.signalstats\.YAVG=([-+0-9.]+)/g).map((value) => value / 255);
  const mean = average(values);
  return {
    sample_count: values.length,
    mean_difference: mean === null ? null : Number(mean.toFixed(4)),
    peak_difference: values.length ? Number(Math.max(...values).toFixed(4)) : null,
  };
}

function parseSceneTimes(text) {
  return [...new Set(finiteNumbers(text, /pts_time:([-+0-9.]+)/g).map((value) => Math.max(0, Math.round(value * 1000))))];
}

function parseAudioMetrics(text, durationMs = 0) {
  const meanMatch = String(text || "").match(/mean_volume:\s*([-+0-9.]+)\s*dB/i);
  const peakMatch = String(text || "").match(/max_volume:\s*([-+0-9.]+)\s*dB/i);
  const meanVolumeDb = meanMatch ? Number(meanMatch[1]) : null;
  const peakVolumeDb = peakMatch ? Number(peakMatch[1]) : null;
  const silenceDurations = finiteNumbers(text, /silence_duration:\s*([-+0-9.]+)/g);
  const silenceMs = Math.min(durationMs, Math.round(silenceDurations.reduce((sum, seconds) => sum + seconds, 0) * 1000));
  const crestDb = Number.isFinite(meanVolumeDb) && Number.isFinite(peakVolumeDb) ? peakVolumeDb - meanVolumeDb : null;
  return {
    mean_volume_db: meanVolumeDb,
    peak_volume_db: peakVolumeDb,
    crest_factor_db: crestDb === null ? null : Number(crestDb.toFixed(2)),
    silence_ms: silenceMs,
    silence_ratio: durationMs ? Number((silenceMs / durationMs).toFixed(4)) : null,
    signal_present: Number.isFinite(meanVolumeDb) ? meanVolumeDb > -55 : null,
  };
}

async function analyzeVisual(shot) {
  if (!shot.visual_absolute || shot.missing?.includes("visual")) return { available: false, motion_band: "unknown", scene_changes_ms: [] };
  if (isImageAsset(shot.visual_asset)) {
    return { available: true, still_image: true, motion_score: 0, motion_peak: 0, motion_band: "still", scene_changes_ms: [] };
  }
  const trimArgs = [];
  if (shot.visual_in_ms > 0) trimArgs.push("-ss", (shot.visual_in_ms / 1000).toFixed(3));
  if (shot.visual_out_ms !== null) trimArgs.push("-t", ((shot.visual_out_ms - shot.visual_in_ms) / 1000).toFixed(3));
  const motionRun = await spawnCapture("ffmpeg", [
    "-hide_banner", "-loglevel", "error", ...trimArgs, "-i", shot.visual_absolute,
    "-vf", "fps=2,scale=320:-2:flags=fast_bilinear,format=gray,tblend=all_mode=difference,signalstats,metadata=print:file=-",
    "-an", "-f", "null", NULL_DEVICE,
  ]);
  const sceneRun = await spawnCapture("ffmpeg", [
    "-hide_banner", "-loglevel", "info", ...trimArgs, "-i", shot.visual_absolute,
    "-vf", "select='gt(scene,0.30)',showinfo", "-an", "-f", "null", NULL_DEVICE,
  ]);
  const motion = motionRun.code === 0 ? parseMotionMetadata(motionRun.stdout + motionRun.stderr) : { sample_count: 0, mean_difference: null, peak_difference: null };
  const sceneChanges = sceneRun.code === 0 ? parseSceneTimes(sceneRun.stdout + sceneRun.stderr) : [];
  return {
    available: motionRun.code === 0,
    still_image: false,
    motion_score: motion.mean_difference,
    motion_peak: motion.peak_difference,
    motion_samples: motion.sample_count,
    motion_band: classifyMotion(motion.mean_difference),
    scene_changes_ms: sceneChanges,
    analysis_error: motionRun.code === 0 ? null : (motionRun.stderr || "motion analysis failed").slice(-500),
  };
}

async function analyzeAudio(filePath, durationMs) {
  if (!filePath) return { available: false, signal_present: false, silence_ratio: null };
  const run = await spawnCapture("ffmpeg", [
    "-hide_banner", "-i", filePath,
    "-af", "silencedetect=noise=-45dB:d=0.25,volumedetect",
    "-vn", "-f", "null", NULL_DEVICE,
  ]);
  if (run.code !== 0) return { available: false, signal_present: null, silence_ratio: null, analysis_error: (run.stderr || "audio analysis failed").slice(-500) };
  return { available: true, ...parseAudioMetrics(run.stdout + run.stderr, durationMs) };
}

function recommendationBasis(shotAnalysis, index, count) {
  const narrationFloor = shotAnalysis.narration_expected && shotAnalysis.audio_duration_ms
    ? shotAnalysis.audio_duration_ms + 180
    : 0;
  const readingFloor = shotAnalysis.subtitle_characters ? (shotAnalysis.subtitle_characters / 7) * 1000 + 500 : 0;
  const motionPadding = { still: 850, very_low: 650, low: 450, medium: 220, high: 0 }[shotAnalysis.visual.motion_band] ?? 300;
  const positionPadding = index === count - 1 ? 500 : index === 0 ? 220 : index % 2 ? -120 : 120;
  return Math.max(1200, narrationFloor, readingFloor) + motionPadding + positionPadding;
}

function recommendDurations(shots, targetDurationMs) {
  if (!shots.length) return [];
  const bases = shots.map((shot, index) => recommendationBasis(shot, index, shots.length));
  const total = Math.max(shots.length, Math.round(Number(targetDurationMs) || bases.reduce((sum, value) => sum + value, 0)));
  const minimum = Math.min(800, Math.floor(total / shots.length));
  const distributable = total - minimum * shots.length;
  const weightTotal = bases.reduce((sum, value) => sum + value, 0) || shots.length;
  const exact = bases.map((value) => minimum + distributable * value / weightTotal);
  const allocated = exact.map(Math.floor);
  let remainder = total - allocated.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({ index, fraction: value - allocated[index] }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (let index = 0; index < remainder; index += 1) allocated[order[index % order.length].index] += 1;
  return allocated;
}

function buildEditorialActions(shots, targetDurationMs) {
  const actions = [];
  const declared = shots.map((shot) => shot.declared_duration_ms);
  const mean = average(declared) || 0;
  const durationCv = mean ? standardDeviation(declared) / mean : 0;
  const recommended = recommendDurations(shots, targetDurationMs);
  for (let index = 0; index < shots.length; index += 1) shots[index].recommended_duration_ms = recommended[index];

  if (shots.length >= 4 && durationCv < 0.05) {
    actions.push({
      code: "VARY_SHOT_DURATIONS",
      priority: "high",
      reason: "Four or more consecutive shots use nearly identical durations",
      current_duration_ms: declared,
      recommended_duration_ms: recommended,
    });
  }
  const absentNarration = shots.filter((shot) => shot.narration_expected && shot.audio.signal_present === false).map((shot) => shot.shot_id);
  if (absentNarration.length) actions.push({ code: "RESTORE_NARRATION_SIGNAL", priority: "critical", reason: "Narration text exists but the source audio has no usable signal", shot_ids: absentNarration });
  const dynamicDialogue = shots.filter((shot) => shot.narration_expected
    && Number.isFinite(shot.audio.crest_factor_db)
    && shot.audio.crest_factor_db > 22
    && (shot.audio.silence_ratio ?? 0) < 0.25).map((shot) => shot.shot_id);
  if (dynamicDialogue.length) actions.push({ code: "COMPRESS_DIALOGUE_DYNAMICS", priority: "high", reason: "Narration peak-to-average range is too wide for a stable mobile mix", shot_ids: dynamicDialogue });
  const internalCuts = shots.filter((shot) => shot.visual.scene_changes_ms.length).map((shot) => ({ shot_id: shot.shot_id, scene_changes_ms: shot.visual.scene_changes_ms }));
  if (internalCuts.length) actions.push({ code: "REVIEW_INTERNAL_SCENE_CUTS", priority: "medium", reason: "One or more source shots contain internal edits", shots: internalCuts });
  return { duration_cv: Number(durationCv.toFixed(4)), actions };
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, worker));
  return results;
}

async function analyzeValidationReport(report) {
  const shots = await mapLimit(report.shots, 2, async (shot) => {
    const durationMs = shot.audio_probe?.duration_s ? Math.round(shot.audio_probe.duration_s * 1000) : shot.declared_duration_ms;
    const [visual, audio] = await Promise.all([
      analyzeVisual(shot),
      analyzeAudio(shot.audio_absolute, durationMs),
    ]);
    const subtitleCharacters = visibleTextLength(shot.subtitle_enabled ? shot.subtitle : "");
    return {
      shot_id: shot.shot_id,
      order: shot.order,
      declared_duration_ms: shot.declared_duration_ms,
      visual_in_ms: shot.visual_in_ms || 0,
      visual_out_ms: shot.visual_out_ms ?? null,
      audio_duration_ms: durationMs,
      narration_expected: Boolean(String(shot.narration || "").trim()),
      subtitle_characters: subtitleCharacters,
      subtitle_characters_per_second: shot.declared_duration_ms ? Number((subtitleCharacters / (shot.declared_duration_ms / 1000)).toFixed(2)) : 0,
      visual,
      audio,
    };
  });
  const targetDurationMs = report.shots.reduce((sum, shot) => sum + shot.declared_duration_ms, 0);
  const editorial = buildEditorialActions(shots, targetDurationMs);
  const warnings = shots.flatMap((shot) => [
    ...(shot.visual.analysis_error ? [{ code: "VISUAL_ANALYSIS_INCOMPLETE", shot_id: shot.shot_id, message: shot.visual.analysis_error }] : []),
    ...(shot.audio.analysis_error ? [{ code: "AUDIO_ANALYSIS_INCOMPLETE", shot_id: shot.shot_id, message: shot.audio.analysis_error }] : []),
  ]);
  const motionValues = shots.map((shot) => shot.visual.motion_score).filter(Number.isFinite);
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    status: warnings.length ? "warning" : "success",
    project: {
      shot_count: shots.length,
      target_duration_ms: targetDurationMs,
      average_motion_score: motionValues.length ? Number(average(motionValues).toFixed(4)) : null,
      duration_coefficient_of_variation: editorial.duration_cv,
    },
    shots,
    editorial_actions: editorial.actions,
    warnings,
  };
}

function analysisMarkdown(report) {
  const lines = [
    "# Media analysis", "",
    `- Status: ${report.status}`,
    `- Shots: ${report.project.shot_count}`,
    `- Target duration: ${report.project.target_duration_ms}ms`,
    `- Average motion: ${report.project.average_motion_score ?? "unknown"}`,
    "", "## Shots", "",
    "| Shot | Motion | Mean dB | Crest dB | Silence | Recommended |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const shot of report.shots) lines.push(`| ${shot.shot_id} | ${shot.visual.motion_band} | ${shot.audio.mean_volume_db ?? "-"} | ${shot.audio.crest_factor_db ?? "-"} | ${shot.audio.silence_ratio ?? "-"} | ${shot.recommended_duration_ms}ms |`);
  lines.push("", "## Editorial actions", "");
  if (!report.editorial_actions.length) lines.push("None.");
  else for (const action of report.editorial_actions) lines.push(`- \`${action.code}\` ${action.reason}`);
  return `${lines.join("\n")}\n`;
}

async function writeMediaAnalysisReport(report, options) {
  const reportRoot = path.resolve(options.root, options.output, "report");
  const jsonPath = path.join(reportRoot, "media_analysis.json");
  const markdownPath = path.join(reportRoot, "media_analysis.md");
  await fsp.mkdir(reportRoot, { recursive: true });
  await Promise.all([
    fsp.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    fsp.writeFile(markdownPath, analysisMarkdown(report), "utf8"),
  ]);
  return { json_path: toPosix(path.relative(options.root, jsonPath)), report_path: toPosix(path.relative(options.root, markdownPath)) };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    configureMediaTools(options.root);
    const validation = await validateProject(options);
    if (validation.status !== "success") throw new ComposeError("VALIDATION_FAILED", "analyze", "Input validation failed before media analysis", validation.errors);
    const analysis = await analyzeValidationReport(validation);
    const paths = await writeMediaAnalysisReport(analysis, options);
    process.stdout.write(`${JSON.stringify({
      schema_version: SCHEMA_VERSION,
      status: analysis.status === "warning" ? "warning" : "success",
      operation: "analyze",
      message: "Media analysis completed",
      analysis_path: paths.json_path,
      report_path: paths.report_path,
      warning_list: analysis.warnings,
      error: null,
      details: { editorial_actions: analysis.editorial_actions },
    }, null, options.json ? 2 : 0)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ schema_version: SCHEMA_VERSION, status: "failed", operation: "analyze", message: "Media analysis failed", analysis_path: null, report_path: null, warning_list: [], error: errorObject(error) }, null, options?.json ? 2 : 0)}\n`);
    if (options?.debug) console.error(error.stack);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = {
  analyzeValidationReport,
  buildEditorialActions,
  classifyMotion,
  parseAudioMetrics,
  parseMotionMetadata,
  parseSceneTimes,
  recommendDurations,
  writeMediaAnalysisReport,
};
