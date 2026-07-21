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

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

function parseVisualSignalSamples(text, offsetMs = 0) {
  const samples = [];
  let current = null;
  const commit = () => {
    if (!current || !Number.isFinite(current.time_ms)) return;
    const yAverage = current.YAVG;
    const yLow = current.YLOW;
    const yHigh = current.YHIGH;
    const yDifference = current.YDIF;
    samples.push({
      time_ms: current.time_ms,
      luma: Number.isFinite(yAverage) ? Number((yAverage / 255).toFixed(4)) : null,
      contrast: Number.isFinite(yLow) && Number.isFinite(yHigh) ? Number(((yHigh - yLow) / 255).toFixed(4)) : null,
      motion: Number.isFinite(yDifference) ? Number((yDifference / 255).toFixed(4)) : null,
      saturation: Number.isFinite(current.SATAVG) ? Number((current.SATAVG / 255).toFixed(4)) : null,
    });
  };
  for (const line of String(text || "").split(/\r?\n/)) {
    const frame = line.match(/^frame:\d+\s+pts:[^\s]+\s+pts_time:([-+0-9.]+)/);
    if (frame) {
      commit();
      current = { time_ms: offsetMs + Math.max(0, Math.round(Number(frame[1]) * 1000)) };
      continue;
    }
    const metric = line.match(/^lavfi\.signalstats\.([A-Z]+)=([-+0-9.]+)/);
    if (metric && current) current[metric[1]] = Number(metric[2]);
  }
  commit();
  return samples;
}

function summarizeVisualSamples(samples) {
  const luma = samples.map((sample) => sample.luma).filter(Number.isFinite);
  const contrast = samples.map((sample) => sample.contrast).filter(Number.isFinite);
  const motion = samples.map((sample) => sample.motion).filter(Number.isFinite);
  const meanLuma = average(luma);
  const meanContrast = average(contrast);
  const meanMotion = average(motion);
  const exposureScore = meanLuma === null ? 0 : clamp01(1 - Math.abs(meanLuma - 0.5) / 0.48);
  const stabilityScore = luma.length ? clamp01(1 - standardDeviation(luma) / 0.22) : 0;
  return {
    sample_count: samples.length,
    mean_luma: meanLuma === null ? null : Number(meanLuma.toFixed(4)),
    mean_contrast: meanContrast === null ? null : Number(meanContrast.toFixed(4)),
    exposure_score: Number(exposureScore.toFixed(4)),
    stability_score: Number(stabilityScore.toFixed(4)),
    motion_score: meanMotion === null ? null : Number(meanMotion.toFixed(4)),
    motion_peak: motion.length ? Number(Math.max(...motion).toFixed(4)) : null,
  };
}

function motionPreference(score, strategy) {
  if (!Number.isFinite(score)) return 0;
  if (strategy === "stable") return clamp01(1 - score / 0.065);
  if (strategy === "action") return clamp01(score / 0.055) * clamp01(1 - Math.max(0, score - 0.13) / 0.15);
  return clamp01(1 - Math.abs(score - 0.025) / 0.065);
}

function lowerBound(items, target, valueOf) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (valueOf(items[middle]) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function rankAutoTrimCandidates(samples, sceneChangesMs, searchInMs, searchOutMs, durationMs, strategy = "balanced") {
  const maximumStart = searchOutMs - durationMs;
  if (!samples.length || maximumStart < searchInMs) return [];
  const starts = new Set([searchInMs, maximumStart]);
  for (const sample of samples) if (sample.time_ms >= searchInMs && sample.time_ms <= maximumStart) starts.add(sample.time_ms);
  for (const cut of sceneChangesMs) {
    starts.add(Math.max(searchInMs, Math.min(maximumStart, cut + 150)));
    starts.add(Math.max(searchInMs, Math.min(maximumStart, cut - durationMs - 150)));
  }
  const expectedSamples = Math.max(2, Math.floor(durationMs / 500));
  const candidates = [...starts].map((start) => Math.round(start / 50) * 50).filter((start) => start >= searchInMs && start <= maximumStart).map((start) => {
    const end = start + durationMs;
    const firstSample = lowerBound(samples, start, (sample) => sample.time_ms);
    const lastSample = lowerBound(samples, end, (sample) => sample.time_ms);
    const windowSamples = samples.slice(firstSample, lastSample);
    if (!windowSamples.length) return null;
    const summary = summarizeVisualSamples(windowSamples);
    const contrastScore = clamp01(((summary.mean_contrast ?? 0) - 0.06) / 0.34);
    const motionScore = motionPreference(summary.motion_score, strategy);
    const coverageScore = clamp01(windowSamples.length / expectedSamples);
    const firstInternalCut = lowerBound(sceneChangesMs, start + 201, (cut) => cut);
    const lastInternalCut = lowerBound(sceneChangesMs, end - 200, (cut) => cut);
    const internalCutCount = Math.max(0, lastInternalCut - firstInternalCut);
    const cutPenalty = Math.min(0.36, internalCutCount * 0.12);
    const qualityScore = clamp01(
      summary.exposure_score * 0.32
      + contrastScore * 0.18
      + motionScore * 0.28
      + summary.stability_score * 0.12
      + coverageScore * 0.10
      - cutPenalty,
    );
    const score = clamp01(qualityScore * (0.7 + motionScore * 0.3));
    return {
      start_ms: start,
      end_ms: end,
      score: Number(score.toFixed(4)),
      internal_cut_count: internalCutCount,
      metrics: {
        mean_luma: summary.mean_luma,
        mean_contrast: summary.mean_contrast,
        motion_score: summary.motion_score,
        exposure_score: summary.exposure_score,
        stability_score: summary.stability_score,
        coverage_score: Number(coverageScore.toFixed(4)),
      },
    };
  }).filter(Boolean).sort((left, right) => right.score - left.score || left.internal_cut_count - right.internal_cut_count || left.start_ms - right.start_ms);
  const selected = [];
  for (const candidate of candidates) {
    const overlaps = selected.some((item) => Math.max(0, Math.min(item.end_ms, candidate.end_ms) - Math.max(item.start_ms, candidate.start_ms)) / durationMs > 0.65);
    if (!overlaps) selected.push(candidate);
    if (selected.length === 3) break;
  }
  return selected.map((candidate, index) => ({ rank: index + 1, ...candidate }));
}

async function collectVisualSignals(shot, rangeInMs, rangeOutMs) {
  const trimArgs = [];
  if (rangeInMs > 0) trimArgs.push("-ss", (rangeInMs / 1000).toFixed(3));
  if (rangeOutMs !== null) trimArgs.push("-t", ((rangeOutMs - rangeInMs) / 1000).toFixed(3));
  const [signalRun, sceneRun] = await Promise.all([
    spawnCapture("ffmpeg", [
      "-hide_banner", "-loglevel", "error", ...trimArgs, "-i", shot.visual_absolute,
      "-vf", "fps=2,scale=320:-2:flags=fast_bilinear,signalstats,metadata=print:file=-",
      "-an", "-f", "null", NULL_DEVICE,
    ]),
    spawnCapture("ffmpeg", [
      "-hide_banner", "-loglevel", "info", ...trimArgs, "-i", shot.visual_absolute,
      "-vf", "setpts=PTS-STARTPTS,select='gt(scene,0.30)',showinfo", "-an", "-f", "null", NULL_DEVICE,
    ]),
  ]);
  const samples = signalRun.code === 0 ? parseVisualSignalSamples(signalRun.stdout + signalRun.stderr, rangeInMs) : [];
  const sceneChangesMs = sceneRun.code === 0 ? parseSceneTimes(sceneRun.stdout + sceneRun.stderr).map((time) => time + rangeInMs) : [];
  return {
    available: signalRun.code === 0,
    samples,
    scene_changes_ms: sceneChangesMs,
    analysis_error: signalRun.code === 0 ? null : (signalRun.stderr || "visual signal analysis failed").slice(-500),
  };
}

async function analyzeVisual(shot) {
  if (!shot.visual_absolute || shot.missing?.includes("visual")) return { available: false, motion_band: "unknown", scene_changes_ms: [] };
  if (isImageAsset(shot.visual_asset)) {
    return { available: true, still_image: true, motion_score: 0, motion_peak: 0, motion_band: "still", scene_changes_ms: [], quality: null, auto_trim: null };
  }
  const sourceDurationMs = Math.round((shot.visual_probe?.duration_s || 0) * 1000);
  const searchInMs = shot.auto_trim_enabled ? shot.auto_trim_search_in_ms : shot.visual_in_ms;
  const searchOutMs = shot.auto_trim_enabled ? (shot.auto_trim_search_out_ms ?? sourceDurationMs) : (shot.visual_out_ms ?? sourceDurationMs);
  const signals = await collectVisualSignals(shot, searchInMs, searchOutMs || null);
  let autoTrim = null;
  if (shot.auto_trim_enabled && !signals.available) {
    autoTrim = { requested: true, applied: false, strategy: shot.auto_trim_strategy, search_in_ms: searchInMs, search_out_ms: searchOutMs, requested_duration_ms: null, confidence: 0, candidates: [], reason: "visual_analysis_failed" };
    shot.auto_trim_result = autoTrim;
  } else if (shot.auto_trim_enabled && signals.available && sourceDurationMs > 0) {
    const audioDurationMs = shot.audio_probe?.duration_s ? Math.round(shot.audio_probe.duration_s * 1000) : 0;
    const baseDurationMs = Math.max(shot.declared_duration_ms, audioDurationMs);
    const requiredDurationMs = baseDurationMs + 500;
    const searchDurationMs = searchOutMs - searchInMs;
    if (searchDurationMs >= requiredDurationMs + 250) {
      const candidates = rankAutoTrimCandidates(signals.samples, signals.scene_changes_ms, searchInMs, searchOutMs, requiredDurationMs, shot.auto_trim_strategy);
      if (candidates.length) {
        const best = candidates[0];
        shot.visual_in_ms = best.start_ms;
        shot.visual_out_ms = best.end_ms;
        autoTrim = {
          requested: true,
          applied: true,
          strategy: shot.auto_trim_strategy,
          search_in_ms: searchInMs,
          search_out_ms: searchOutMs,
          requested_duration_ms: requiredDurationMs,
          selected_in_ms: best.start_ms,
          selected_out_ms: best.end_ms,
          confidence: best.score,
          candidates,
          reason: "highest_visual_quality_window",
        };
      } else {
        autoTrim = { requested: true, applied: false, strategy: shot.auto_trim_strategy, search_in_ms: searchInMs, search_out_ms: searchOutMs, requested_duration_ms: requiredDurationMs, confidence: 0, candidates: [], reason: "no_candidate_with_samples" };
      }
    } else if (searchDurationMs >= baseDurationMs && (searchInMs > 0 || searchOutMs < sourceDurationMs)) {
      const candidates = rankAutoTrimCandidates(signals.samples, signals.scene_changes_ms, searchInMs, searchOutMs, searchDurationMs, shot.auto_trim_strategy);
      if (candidates.length) {
        const best = candidates[0];
        shot.visual_in_ms = searchInMs;
        shot.visual_out_ms = searchOutMs;
        autoTrim = {
          requested: true,
          applied: true,
          strategy: shot.auto_trim_strategy,
          search_in_ms: searchInMs,
          search_out_ms: searchOutMs,
          requested_duration_ms: requiredDurationMs,
          selected_in_ms: searchInMs,
          selected_out_ms: searchOutMs,
          confidence: best.score,
          candidates,
          reason: "constrained_search_range_used_without_full_handle",
        };
      } else {
        autoTrim = { requested: true, applied: false, strategy: shot.auto_trim_strategy, search_in_ms: searchInMs, search_out_ms: searchOutMs, requested_duration_ms: requiredDurationMs, confidence: 0, candidates: [], reason: "no_candidate_with_samples" };
      }
    } else {
      autoTrim = { requested: true, applied: false, strategy: shot.auto_trim_strategy, search_in_ms: searchInMs, search_out_ms: searchOutMs, requested_duration_ms: requiredDurationMs, confidence: null, candidates: [], reason: "source_range_not_longer_than_required_window" };
    }
    shot.auto_trim_result = autoTrim;
  }
  const selectedInMs = shot.visual_in_ms || 0;
  const selectedOutMs = shot.visual_out_ms ?? sourceDurationMs;
  const selectedSamples = signals.samples.filter((sample) => sample.time_ms >= selectedInMs && sample.time_ms < selectedOutMs);
  const selectedScenes = signals.scene_changes_ms.filter((time) => time >= selectedInMs && time < selectedOutMs).map((time) => time - selectedInMs);
  const summary = summarizeVisualSamples(selectedSamples);
  return {
    available: signals.available,
    still_image: false,
    motion_score: summary.motion_score,
    motion_peak: summary.motion_peak,
    motion_samples: summary.sample_count,
    motion_band: classifyMotion(summary.motion_score),
    scene_changes_ms: selectedScenes,
    quality: {
      mean_luma: summary.mean_luma,
      mean_contrast: summary.mean_contrast,
      exposure_score: summary.exposure_score,
      stability_score: summary.stability_score,
    },
    auto_trim: autoTrim,
    analysis_error: signals.analysis_error,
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
  const uncertainAutoTrims = shots.filter((shot) => shot.visual.auto_trim?.requested
    && ((shot.visual.auto_trim.applied && (shot.visual.auto_trim.confidence ?? 0) < 0.55)
      || ["no_candidate_with_samples", "visual_analysis_failed"].includes(shot.visual.auto_trim.reason))).map((shot) => shot.shot_id);
  if (uncertainAutoTrims.length) actions.push({ code: "REVIEW_AUTO_TRIM_SELECTION", priority: "high", reason: "One or more automatic source selections have low visual confidence", shot_ids: uncertainAutoTrims });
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
    "| Shot | Motion | Auto trim | Mean dB | Crest dB | Silence | Recommended |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const shot of report.shots) {
    const autoTrim = shot.visual.auto_trim?.applied ? `${shot.visual.auto_trim.selected_in_ms}-${shot.visual.auto_trim.selected_out_ms}ms (${shot.visual.auto_trim.confidence})` : "-";
    lines.push(`| ${shot.shot_id} | ${shot.visual.motion_band} | ${autoTrim} | ${shot.audio.mean_volume_db ?? "-"} | ${shot.audio.crest_factor_db ?? "-"} | ${shot.audio.silence_ratio ?? "-"} | ${shot.recommended_duration_ms}ms |`);
  }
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
  parseVisualSignalSamples,
  rankAutoTrimCandidates,
  recommendDurations,
  summarizeVisualSamples,
  writeMediaAnalysisReport,
};
