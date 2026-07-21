#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  IMAGE_EXTENSIONS,
  SCHEMA_VERSION,
  ComposeError,
  configureMediaTools,
  errorObject,
  fileExists,
  normalizeStyle,
  parseArgs,
  resolveInsideRoot,
  spawnCapture,
  toPosix,
  validateProject,
  writeValidationReport,
} = require("./validate.js");
const { analyzeValidationReport, writeMediaAnalysisReport } = require("./analyze.js");

function parseComposeArgs(argv) {
  const forwarded = [];
  const composeOptions = { encoder: "auto", force: false, previewProxiesOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--force") {
      composeOptions.force = true;
      continue;
    }
    if (token === "--preview-proxies-only") {
      composeOptions.previewProxiesOnly = true;
      continue;
    }
    if (token === "--encoder") {
      composeOptions.encoder = argv[index + 1];
      index += 1;
      continue;
    }
    forwarded.push(token);
  }
  if (!new Set(["auto", "h264_nvenc", "libx264"]).has(composeOptions.encoder)) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", "--encoder must be auto, h264_nvenc, or libx264");
  }
  return { ...parseArgs(forwarded), ...composeOptions };
}

function roundFrameMs(milliseconds, fps) {
  const frames = Math.max(1, Math.round((milliseconds * fps) / 1000));
  return { frames, milliseconds: Math.round((frames * 1000) / fps) };
}

function ceilFrameMs(milliseconds, fps) {
  const frames = Math.max(1, Math.ceil((milliseconds * fps) / 1000 - 1e-9));
  return { frames, milliseconds: Math.round((frames * 1000) / fps) };
}

function normalizePreviewSettings(settings) {
  const preview = settings.preview || {};
  return {
    enabled: preview.enabled !== false,
    max_dimension: Math.max(360, Math.min(1280, Math.round(Number(preview.max_dimension) || 960))),
    fps: Math.max(1, Math.min(settings.fps, 30, Math.round(Number(preview.fps) || Math.min(settings.fps, 24)))),
  };
}

function compileTimeline(report) {
  report.settings = {
    ...report.settings,
    style: report.settings.style || normalizeStyle(),
    preview: normalizePreviewSettings(report.settings),
  };
  const fps = report.settings.fps;
  const shots = report.shots.map((shot) => {
    const audioDurationMs = shot.audio_probe?.duration_s ? Math.round(shot.audio_probe.duration_s * 1000) : null;
    const effectiveMs = report.settings.timing_policy === "voice" && audioDurationMs
      ? Math.max(shot.declared_duration_ms, audioDurationMs)
      : shot.declared_duration_ms;
    const quantized = ceilFrameMs(effectiveMs, fps);
    return {
      ...shot,
      audio_source_duration_ms: audioDurationMs,
      effective_duration_ms: quantized.milliseconds,
      effective_duration_frames: quantized.frames,
      segment_id: null,
      segment_offset_ms: 0,
    };
  });

  const warnings = [...report.warnings];
  const segments = [];
  for (const shot of shots) {
    if (shot.effective_duration_ms < 500 && segments.length > 0) {
      const previous = segments[segments.length - 1];
      shot.segment_id = previous.segment_id;
      shot.segment_offset_ms = previous.duration_ms;
      previous.source_shot_ids.push(shot.shot_id);
      previous.audio_shot_ids.push(shot.shot_id);
      previous.duration_ms += shot.effective_duration_ms;
      previous.duration_frames = Math.round((previous.duration_ms * fps) / 1000);
      warnings.push({ code: "SHORT_SHOT_VISUAL_MERGED", message: "Sub-500ms shot uses the preceding visual segment while preserving its audio", shot_id: shot.shot_id, details: { segment_id: previous.segment_id } });
      continue;
    }

    if (shot.effective_duration_ms < 500) {
      const adjusted = ceilFrameMs(500, fps);
      warnings.push({ code: "OPENING_SHOT_EXTENDED", message: "Opening shot was extended to 500ms because no previous visual exists", shot_id: shot.shot_id, details: { original_ms: shot.effective_duration_ms } });
      shot.effective_duration_ms = adjusted.milliseconds;
      shot.effective_duration_frames = adjusted.frames;
    }
    const segment = {
      segment_id: shot.shot_id,
      source_shot_ids: [shot.shot_id],
      audio_shot_ids: [shot.shot_id],
      visual_source_shot_id: shot.shot_id,
      visual_asset: shot.visual_asset,
      visual_absolute: shot.visual_absolute,
      visual_probe: shot.visual_probe,
      visual_in_ms: shot.visual_in_ms || 0,
      visual_out_ms: shot.visual_out_ms ?? null,
      visual_fit: shot.visual_fit,
      loopable: shot.loopable,
      transition: shot.transition,
      requested_transition_ms: shot.transition_duration_ms,
      transition_duration_ms: 0,
      start_ms: 0,
      end_ms: 0,
      duration_ms: shot.effective_duration_ms,
      duration_frames: shot.effective_duration_frames,
      visual_duration_ms: shot.effective_duration_ms,
      track_index: segments.length % 2,
      placeholder: shot.missing.includes("visual"),
    };
    shot.segment_id = segment.segment_id;
    segments.push(segment);
  }

  let cursor = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    segment.start_ms = cursor;
    segment.end_ms = cursor + segment.duration_ms;
    cursor = segment.end_ms;

    if (index === 0) {
      segment.transition = "fade";
      segment.transition_duration_ms = Math.min(500, Math.floor(segment.duration_ms / 2));
    } else if (segment.transition !== "cut") {
      const previous = segments[index - 1];
      const requested = segment.requested_transition_ms || 300;
      const shorter = Math.min(previous.duration_ms, segment.duration_ms);
      segment.transition_duration_ms = requested > shorter / 2 ? Math.floor(shorter / 3) : requested;
      if (segment.transition_duration_ms !== requested) {
        warnings.push({ code: "TRANSITION_CAPPED", message: "Transition duration was capped to one third of the shorter adjacent segment", shot_id: segment.segment_id, details: { requested_ms: requested, applied_ms: segment.transition_duration_ms } });
      }
    }
  }

  for (let index = 0; index < segments.length - 1; index += 1) {
    segments[index].visual_duration_ms += segments[index + 1].transition_duration_ms;
  }

  const audioClips = [];
  for (const shot of shots) {
    const segment = segments.find((item) => item.segment_id === shot.segment_id);
    const startMs = segment.start_ms + shot.segment_offset_ms;
    audioClips.push({
      shot_id: shot.shot_id,
      source: shot.audio_clip,
      source_absolute: shot.audio_absolute,
      placeholder: shot.missing.includes("audio"),
      start_ms: startMs,
      end_ms: startMs + shot.effective_duration_ms,
      duration_ms: shot.effective_duration_ms,
      track_index: 100 + audioClips.length,
      final_clip: false,
    });
    shot.final_start_ms = startMs;
    shot.final_end_ms = startMs + shot.effective_duration_ms;
  }
  if (audioClips.length) audioClips[audioClips.length - 1].final_clip = true;

  const soundEffects = shots.filter((shot) => shot.sound_effect).map((shot, index) => {
    const sourceDurationMs = shot.sound_effect_probe?.duration_s ? Math.round(shot.sound_effect_probe.duration_s * 1000) : shot.effective_duration_ms;
    const startMs = Math.min(cursor, shot.final_start_ms + shot.sound_effect_start_ms);
    return {
      shot_id: shot.shot_id,
      source: shot.sound_effect,
      source_absolute: shot.sound_effect_absolute,
      start_ms: startMs,
      duration_ms: Math.max(0, Math.min(sourceDurationMs, cursor - startMs)),
      volume: shot.sound_effect_volume,
      track_index: 300 + index,
    };
  }).filter((effect) => effect.duration_ms > 0);

  const backgroundMusic = report.background_music && !report.background_music.missing ? {
      source: report.background_music.source,
      source_absolute: report.background_music.absolute,
      duration_ms: cursor,
      source_duration_ms: report.background_music.probe?.duration_s ? Math.round(report.background_music.probe.duration_s * 1000) : null,
      volume: report.settings.style.audio.bgm_volume,
  } : null;

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    settings: report.settings,
    total_duration_ms: cursor,
    total_duration_frames: Math.round((cursor * fps) / 1000),
    source_shots: shots,
    visual_segments: segments,
    audio_clips: audioClips,
    background_music: backgroundMusic,
    sound_effects: soundEffects,
    master_audio: null,
    rough_cut: report.rough_cut?.profile ? { path: report.rough_cut.path, ...report.rough_cut.profile } : null,
    warnings,
  };
}

function visibleTextLength(value) {
  return String(value || "").replace(/\s+/g, "").length;
}

function rhythmBand(milliseconds) {
  if (milliseconds < 1200) return "very_fast";
  if (milliseconds < 2500) return "fast";
  if (milliseconds <= 5500) return "balanced";
  if (milliseconds <= 8000) return "slow";
  return "very_slow";
}

function transitionDecision(segment, index) {
  if (index === 0) return "opening_soft_fade";
  if (segment.transition === "cut") return "hard_cut";
  if (segment.transition_duration_ms < segment.requested_transition_ms) return "capped_for_adjacent_shot_length";
  if (segment.transition === "fade") return "soft_continuity";
  if (segment.transition === "slide") return "spatial_change";
  if (segment.transition === "zoom") return "emphasis_or_reveal";
  return "storyboard_requested";
}

function nearestDistanceMs(value, markers) {
  if (!Array.isArray(markers) || !markers.length || !Number.isFinite(value)) return null;
  let best = Infinity;
  for (const marker of markers) best = Math.min(best, Math.abs(marker - value));
  return Number.isFinite(best) ? best : null;
}

function editScorePenalty(flag) {
  return {
    AUDIO_TEXTURE_REVIEW: 8,
    AUTO_TRIM_LOW_CONFIDENCE_REVIEW: 10,
    BEAT_ALIGNMENT_REVIEW: 5,
    LONG_SHOT_REVIEW: 4,
    PLACEHOLDER_REVIEW: 15,
    REPEATED_SUBTITLE_REVIEW: 6,
    REPEATED_VISUAL_REVIEW: 8,
    ROUGH_CUT_DROP_REVIEW: 10,
    ROUGH_CUT_TIMING_DRIFT_REVIEW: 8,
    STYLE_CONTINUITY_REVIEW: 6,
    SUBTITLE_DENSE_REVIEW: 8,
    TITLE_DENSE_REVIEW: 5,
    TITLE_SUBTITLE_REPETITION_REVIEW: 5,
    TRANSITION_OVERUSE_REVIEW: 12,
    UNIFORM_PACING_REVIEW: 12,
    VISUAL_HOLD_REVIEW: 6,
    NARRATION_SIGNAL_REVIEW: 20,
  }[flag] || 3;
}

function maturityLevel(score) {
  if (score >= 90) return "mature";
  if (score >= 75) return "review";
  return "draft";
}

function comparableEditorialText(value) {
  return String(value || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function buildEditPlan(timeline) {
  const analysisByShot = new Map((timeline.media_analysis?.shots || []).map((shot) => [shot.shot_id, shot]));
  const warningsByShot = new Map();
  for (const warning of timeline.warnings || []) {
    if (!warning.shot_id) continue;
    if (!warningsByShot.has(warning.shot_id)) warningsByShot.set(warning.shot_id, []);
    warningsByShot.get(warning.shot_id).push(warning);
  }

  const shotDecisions = timeline.source_shots.map((shot, index) => {
    const sourceAnalysis = analysisByShot.get(shot.shot_id) || null;
    const segment = timeline.visual_segments.find((item) => item.segment_id === shot.segment_id);
    const roughCutShot = timeline.rough_cut?.shots_by_id?.[shot.shot_id] || null;
    const roughCutDurationMs = roughCutShot && roughCutShot.start_time_ms !== null && roughCutShot.end_time_ms !== null
      ? Math.max(0, roughCutShot.end_time_ms - roughCutShot.start_time_ms)
      : null;
    const roughCutDriftMs = roughCutShot && roughCutShot.start_time_ms !== null ? shot.final_start_ms - roughCutShot.start_time_ms : null;
    const roughCutDurationDeltaMs = roughCutDurationMs !== null ? shot.effective_duration_ms - roughCutDurationMs : null;
    const targetBeatMs = roughCutShot?.beat_marker_ms ?? null;
    const nearestBeatDistance = targetBeatMs !== null
      ? Math.abs(shot.final_start_ms - targetBeatMs)
      : nearestDistanceMs(shot.final_start_ms, timeline.rough_cut?.beat_markers_ms);
    const subtitleText = shot.subtitle_enabled ? shot.subtitle : "";
    const subtitleCharacters = visibleTextLength(subtitleText);
    const subtitleCharactersPerSecond = shot.effective_duration_ms
      ? Number((subtitleCharacters / (shot.effective_duration_ms / 1000)).toFixed(2))
      : 0;
    const reviewFlags = [...(warningsByShot.get(shot.shot_id) || []).map((warning) => warning.code)];
    if (shot.effective_duration_ms >= 6500) reviewFlags.push("LONG_SHOT_REVIEW");
    if (subtitleCharactersPerSecond > 10) reviewFlags.push("SUBTITLE_DENSE_REVIEW");
    if (visibleTextLength(shot.overlay_title) > 28 || visibleTextLength(shot.overlay_kicker) > 20) reviewFlags.push("TITLE_DENSE_REVIEW");
    const comparableTitle = comparableEditorialText(shot.overlay_title);
    const comparableSubtitle = comparableEditorialText(subtitleText);
    const titleRepeatsSubtitle = comparableTitle.length >= 4 && comparableSubtitle.includes(comparableTitle);
    if (titleRepeatsSubtitle) reviewFlags.push("TITLE_SUBTITLE_REPETITION_REVIEW");
    if (shot.missing?.length) reviewFlags.push("PLACEHOLDER_REVIEW");
    if (sourceAnalysis?.narration_expected && sourceAnalysis.audio?.signal_present === false) reviewFlags.push("NARRATION_SIGNAL_REVIEW");
    const autoTrim = sourceAnalysis?.visual?.auto_trim || null;
    if (autoTrim?.requested && ((autoTrim.applied && (autoTrim.confidence ?? 0) < 0.55) || ["no_candidate_with_samples", "visual_analysis_failed"].includes(autoTrim.reason))) {
      reviewFlags.push("AUTO_TRIM_LOW_CONFIDENCE_REVIEW");
    }
    if (roughCutShot?.keep === false) reviewFlags.push("ROUGH_CUT_DROP_REVIEW");
    if ((roughCutDriftMs !== null && Math.abs(roughCutDriftMs) > 500) || (roughCutDurationDeltaMs !== null && Math.abs(roughCutDurationDeltaMs) > 500)) {
      reviewFlags.push("ROUGH_CUT_TIMING_DRIFT_REVIEW");
    }
    if (nearestBeatDistance !== null && nearestBeatDistance > 220 && segment?.transition !== "cut") reviewFlags.push("BEAT_ALIGNMENT_REVIEW");
    const previousShot = timeline.source_shots[index - 1] || null;
    if (previousShot && shot.visual_asset && previousShot.visual_asset === shot.visual_asset) reviewFlags.push("REPEATED_VISUAL_REVIEW");
    if (previousShot && subtitleText && previousShot.subtitle_enabled && visibleTextLength(previousShot.subtitle) === subtitleCharacters && previousShot.subtitle === shot.subtitle) {
      reviewFlags.push("REPEATED_SUBTITLE_REVIEW");
    }
    if (shot.visual_probe?.duration_s && !IMAGE_EXTENSIONS.has(path.extname(shot.visual_asset || "").toLowerCase())) {
      const sourceEndMs = shot.visual_out_ms ?? Math.round(shot.visual_probe.duration_s * 1000);
      const visualMs = Math.max(0, sourceEndMs - (shot.visual_in_ms || 0));
      if (visualMs + 100 < shot.effective_duration_ms && !shot.loopable) reviewFlags.push("VISUAL_HOLD_REVIEW");
    }

    return {
      shot_id: shot.shot_id,
      order: shot.order,
      segment_id: shot.segment_id,
      starts_at_ms: shot.final_start_ms,
      ends_at_ms: shot.final_end_ms,
      duration_ms: shot.effective_duration_ms,
      recommended_duration_ms: sourceAnalysis?.recommended_duration_ms ?? null,
      rhythm: rhythmBand(shot.effective_duration_ms),
      timing_decision: shot.audio_source_duration_ms && shot.audio_source_duration_ms > shot.declared_duration_ms + 100
        ? "extended_to_preserve_narration"
        : "kept_storyboard_duration",
      rough_cut_decision: roughCutShot ? {
        matched: true,
        keep: roughCutShot.keep,
        priority: roughCutShot.priority,
        note: roughCutShot.note,
        reference_start_ms: roughCutShot.start_time_ms,
        reference_end_ms: roughCutShot.end_time_ms,
        drift_ms: roughCutDriftMs,
        duration_delta_ms: roughCutDurationDeltaMs,
        target_beat_ms: targetBeatMs,
        nearest_beat_distance_ms: nearestBeatDistance,
        transition_hint: roughCutShot.transition,
      } : {
        matched: false,
        keep: true,
        priority: 1,
        note: "",
        reference_start_ms: null,
        reference_end_ms: null,
        drift_ms: null,
        duration_delta_ms: null,
        target_beat_ms: null,
        nearest_beat_distance_ms: nearestBeatDistance,
        transition_hint: null,
      },
      visual_decision: {
        segment_merged: shot.segment_id !== shot.shot_id,
        fit: shot.visual_fit,
        source: shot.visual_asset,
        source_in_ms: shot.visual_in_ms || 0,
        source_out_ms: shot.visual_out_ms ?? null,
        auto_trim: autoTrim,
        expected_hold: reviewFlags.includes("VISUAL_HOLD_REVIEW"),
      },
      transition_decision: segment ? {
        type: segment.transition,
        duration_ms: segment.transition_duration_ms,
        reason: transitionDecision(segment, timeline.visual_segments.indexOf(segment)),
      } : null,
      subtitle_decision: {
        enabled: Boolean(shot.subtitle_enabled && shot.subtitle),
        characters: subtitleCharacters,
        characters_per_second: subtitleCharactersPerSecond,
        risk: subtitleCharactersPerSecond > 10 ? "dense" : "normal",
      },
      title_decision: {
        enabled: Boolean(shot.overlay_title || shot.overlay_kicker),
        kicker: shot.overlay_kicker || null,
        title: shot.overlay_title || null,
        position: shot.overlay_position,
        start_ms: shot.overlay_start_ms,
        duration_ms: shot.overlay_duration_ms,
        repeats_subtitle: titleRepeatsSubtitle,
      },
      audio_decision: {
        narration_source: shot.audio_clip,
        sfx_source: shot.sound_effect || null,
        sfx_start_ms: shot.sound_effect ? shot.sound_effect_start_ms : null,
      },
      source_analysis: sourceAnalysis ? {
        visual: sourceAnalysis.visual,
        audio: sourceAnalysis.audio,
        subtitle_characters: sourceAnalysis.subtitle_characters,
        subtitle_characters_per_second: sourceAnalysis.subtitle_characters_per_second,
      } : null,
      continuity: {
        style_id: shot.style_id,
        character_id: shot.character_id,
      },
      review_flags: [...new Set(reviewFlags)],
    };
  });

  const nonCutTransitions = timeline.visual_segments.filter((segment, index) => index > 0 && segment.transition !== "cut").length;
  const transitionRatio = timeline.visual_segments.length > 1 ? nonCutTransitions / (timeline.visual_segments.length - 1) : 0;
  const projectReviewFlags = [];
  if ((timeline.media_analysis?.editorial_actions || []).some((action) => action.code === "VARY_SHOT_DURATIONS")) projectReviewFlags.push("UNIFORM_PACING_REVIEW");
  if (timeline.visual_segments.length > 3 && transitionRatio > 0.7) projectReviewFlags.push("TRANSITION_OVERUSE_REVIEW");
  if (timeline.settings.style.audio.require_texture && !timeline.background_music && timeline.sound_effects.length === 0) {
    projectReviewFlags.push("AUDIO_TEXTURE_REVIEW");
  }
  const enforcedStyle = timeline.settings.style.visual.enforce_style_id ? timeline.settings.style.visual.style_id : null;
  if (enforcedStyle && shotDecisions.some((shot) => shot.continuity.style_id && shot.continuity.style_id !== enforcedStyle)) projectReviewFlags.push("STYLE_CONTINUITY_REVIEW");
  const allFlags = [...projectReviewFlags, ...shotDecisions.flatMap((shot) => shot.review_flags)];
  const score = Math.max(0, Math.min(100, 100 - allFlags.reduce((total, flag) => total + editScorePenalty(flag), 0)));
  const maturity = maturityLevel(score);

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    status: shotDecisions.some((shot) => shot.review_flags.length > 0) || projectReviewFlags.length ? "review" : "ready",
    maturity_level: maturity,
    editorial_score: score,
    project: {
      duration_ms: timeline.total_duration_ms,
      fps: timeline.settings.fps,
      width: timeline.settings.width,
      height: timeline.settings.height,
      pacing_profile: rhythmBand(timeline.visual_segments.length ? timeline.total_duration_ms / timeline.visual_segments.length : 0),
      visual_segment_count: timeline.visual_segments.length,
      source_shot_count: timeline.source_shots.length,
      rough_cut_path: timeline.rough_cut?.path || null,
      beat_marker_count: timeline.rough_cut?.beat_markers_ms?.length || 0,
      media_analysis_path: timeline.media_analysis?.analysis_path || null,
      average_motion_score: timeline.media_analysis?.project?.average_motion_score ?? null,
    },
    style_decision: {
      style_profile_path: timeline.settings.style_profile_path || null,
      visual_grade: timeline.settings.style.visual,
      subtitle_style: timeline.settings.style.subtitle,
      title_style: timeline.settings.style.title,
      transition_easing: timeline.settings.style.transition.easing,
    },
    audio_decision: {
      master_mix: timeline.master_audio?.normalized_audio || null,
      audio_mix_report: timeline.master_audio?.audio_mix_report || null,
      dialogue_profile: timeline.settings.style.audio.dialogue_profile,
      background_music: timeline.background_music?.source || null,
      background_music_fade_in_ms: timeline.settings.style.audio.bgm_fade_in_ms,
      background_music_fade_out_ms: timeline.settings.style.audio.bgm_fade_out_ms,
      ducking: timeline.settings.style.audio.ducking,
      ducking_parameters: {
        threshold: timeline.settings.style.audio.ducking_threshold,
        ratio: timeline.settings.style.audio.ducking_ratio,
        attack_ms: timeline.settings.style.audio.ducking_attack_ms,
        release_ms: timeline.settings.style.audio.ducking_release_ms,
      },
      target_lufs: timeline.settings.style.audio.target_lufs,
      sound_effect_count: timeline.sound_effects.length,
      sound_effect_fade_ms: timeline.settings.style.audio.sfx_fade_ms,
    },
    shot_decisions: shotDecisions,
    editorial_actions: timeline.media_analysis?.editorial_actions || [],
    project_review_flags: projectReviewFlags,
    review_summary: {
      flag_count: allFlags.length,
      unique_flags: [...new Set(allFlags)],
      mature_enough_for_final_review: maturity === "mature" && allFlags.length === 0,
    },
  };
}

function hashObject(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function assetDigest(filePath, descriptor) {
  const fileHash = filePath && await fileExists(filePath) ? await hashFile(filePath) : "placeholder";
  return hashObject({ fileHash, descriptor });
}

async function writeComposeManifest(projectRoot, filePaths) {
  const files = {};
  for (const filePath of filePaths) {
    files[toPosix(path.relative(projectRoot, filePath))] = await hashFile(filePath);
  }
  const manifestPath = path.join(projectRoot, ".compose-manifest.json");
  await fsp.writeFile(manifestPath, `${JSON.stringify({ schema_version: SCHEMA_VERSION, generated_at: new Date().toISOString(), files }, null, 2)}\n`, "utf8");
  return manifestPath;
}

async function refreshComposeManifest(projectRoot) {
  const manifestPath = path.join(projectRoot, ".compose-manifest.json");
  let manifest;
  try { manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")); }
  catch (error) { throw new ComposeError("PROJECT_MANIFEST_INVALID", "check", "Cannot refresh the generated project manifest", error.message); }
  const filePaths = Object.keys(manifest.files || {}).map((relativePath) => resolveInsideRoot(projectRoot, relativePath, "manifest file"));
  if (!filePaths.length) throw new ComposeError("PROJECT_MANIFEST_INVALID", "check", "Generated project manifest contains no tracked files");
  return writeComposeManifest(projectRoot, filePaths);
}

async function changedGeneratedFiles(projectRoot) {
  const manifestPath = path.join(projectRoot, ".compose-manifest.json");
  if (!(await fileExists(manifestPath))) {
    const indexPath = path.join(projectRoot, "index.html");
    if (!(await fileExists(indexPath))) return [];
    return (await fsp.readFile(indexPath, "utf8")).includes("data-hf-id=") ? ["index.html"] : [];
  }
  let manifest;
  try { manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")); }
  catch { return [".compose-manifest.json"]; }
  const changed = [];
  for (const [relativePath, expected] of Object.entries(manifest.files || {})) {
    const absolutePath = resolveInsideRoot(projectRoot, relativePath, "manifest file");
    if (!(await fileExists(absolutePath)) || await hashFile(absolutePath) !== expected) changed.push(relativePath);
  }
  return changed;
}

async function assertGeneratedProjectUnmodified(options) {
  if (options.force) return [];
  const projectRoot = resolveInsideRoot(options.root, path.join(options.output, "project"), "project path");
  const changed = await changedGeneratedFiles(projectRoot);
  if (changed.length) throw new ComposeError("PROJECT_HAS_MANUAL_EDITS", "compose", "Generated project has edits that would be overwritten; rerun with --force only when replacement is intentional", { changed_files: changed });
  return changed;
}

async function isCacheHit(outputPath, metaPath, digest, force) {
  if (force || !(await fileExists(outputPath)) || !(await fileExists(metaPath))) return false;
  try {
    const metadata = JSON.parse(await fsp.readFile(metaPath, "utf8"));
    return metadata.digest === digest;
  } catch {
    return false;
  }
}

async function writeCacheMetadata(metaPath, digest, source) {
  await fsp.writeFile(metaPath, `${JSON.stringify({ digest, source, generated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
}

async function detectEncoder(preference) {
  if (preference === "libx264") return preference;
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  let result;
  try {
    result = await spawnCapture("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=320x240:rate=1:duration=1", "-frames:v", "1", "-an", "-c:v", "h264_nvenc", "-f", "null", nullDevice]);
  } catch (error) {
    if (preference === "h264_nvenc") throw new ComposeError("ENCODER_UNAVAILABLE", "normalize", "h264_nvenc was requested but FFmpeg could not run its capability probe", error.message);
    return "libx264";
  }
  if (result.code === 0) return "h264_nvenc";
  if (preference === "h264_nvenc") {
    throw new ComposeError("ENCODER_UNAVAILABLE", "normalize", "h264_nvenc was requested but failed its capability probe", (result.stderr || result.stdout).slice(-1200));
  }
  return "libx264";
}

function encoderArgs(encoder, fps = 30) {
  if (encoder === "h264_nvenc") {
    return ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "21", "-b:v", "5M", "-maxrate", "8M", "-bufsize", "10M", "-g", String(fps), "-forced-idr", "1"];
  }
  return ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-maxrate", "8M", "-bufsize", "10M", "-g", String(fps), "-keyint_min", String(fps), "-sc_threshold", "0"];
}

async function runFfmpeg(args, stage, shotId, encoder = null, fps = 30, allowEncoderFallback = false) {
  let result = await spawnCapture("ffmpeg", args);
  if (result.code !== 0 && encoder === "h264_nvenc" && allowEncoderFallback) {
    const codecIndex = args.indexOf("h264_nvenc");
    const fallback = [...args];
    if (codecIndex >= 0) {
      const start = Math.max(0, codecIndex - 1);
      const outputPath = fallback[fallback.length - 1];
      const prefix = fallback.slice(0, start);
      const pixIndex = fallback.indexOf("-pix_fmt");
      const suffix = pixIndex >= 0 ? fallback.slice(pixIndex) : [outputPath];
      result = await spawnCapture("ffmpeg", [...prefix, ...encoderArgs("libx264", fps), ...suffix]);
      if (result.code === 0) return "libx264";
    }
  }
  if (result.code !== 0) {
    throw new ComposeError("FFMPEG_FAILED", stage, `FFmpeg failed for ${shotId}`, result.stderr.slice(-2000));
  }
  return encoder;
}

function visualFilter(segment, settings) {
  const { width, height, fps } = settings;
  const fit = segment.visual_fit === "contain"
    ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`
    : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
  const sourceEndMs = segment.visual_out_ms ?? (segment.visual_probe?.duration_s ? Math.round(segment.visual_probe.duration_s * 1000) : null);
  const sourceMs = sourceEndMs === null ? null : Math.max(0, sourceEndMs - (segment.visual_in_ms || 0));
  const extensionMs = sourceMs && sourceMs < segment.visual_duration_ms ? segment.visual_duration_ms - sourceMs : 0;
  const pad = extensionMs > 0 ? `,tpad=stop_mode=clone:stop_duration=${(extensionMs / 1000).toFixed(3)}` : "";
  const style = settings.style.visual;
  const grade = `eq=brightness=${style.brightness}:contrast=${style.contrast}:saturation=${style.saturation}:gamma=${style.gamma}`;
  const sharpen = style.sharpness > 0 ? `,unsharp=5:5:${style.sharpness}` : "";
  return `${fit}${pad},${grade}${sharpen},fps=${fps},setsar=1,format=yuv420p`;
}

async function normalizeVisual(segment, timeline, projectRoot, options, encoder) {
  const outputPath = path.join(projectRoot, "assets", "video", `${segment.segment_id}.mp4`);
  const metaPath = `${outputPath}.meta.json`;
  const descriptor = {
    type: "visual",
    duration_ms: segment.visual_duration_ms,
    width: timeline.settings.width,
    height: timeline.settings.height,
    fps: timeline.settings.fps,
    gop_frames: timeline.settings.fps,
    fit: segment.visual_fit,
    policy: timeline.settings.short_visual_policy,
    loopable: segment.loopable,
    visual_in_ms: segment.visual_in_ms || 0,
    visual_out_ms: segment.visual_out_ms ?? null,
    visual_style: timeline.settings.style.visual,
  };
  const digest = await assetDigest(segment.placeholder ? null : segment.visual_absolute, descriptor);
  if (await isCacheHit(outputPath, metaPath, digest, options.force)) {
    segment.normalized_visual = toPosix(path.relative(projectRoot, outputPath));
    segment.cache = "hit";
    return;
  }

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const seconds = (segment.visual_duration_ms / 1000).toFixed(3);
  const args = ["-y"];
  if (segment.placeholder) {
    args.push("-f", "lavfi", "-i", `color=c=0x161616:s=${timeline.settings.width}x${timeline.settings.height}:r=${timeline.settings.fps}:d=${seconds}`);
  } else {
    const extension = path.extname(segment.visual_absolute).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) args.push("-loop", "1", "-framerate", String(timeline.settings.fps));
    const sourceEndMs = segment.visual_out_ms ?? (segment.visual_probe?.duration_s ? Math.round(segment.visual_probe.duration_s * 1000) : 0);
    const availableMs = Math.max(0, sourceEndMs - (segment.visual_in_ms || 0));
    const trimmed = segment.visual_in_ms > 0 || segment.visual_out_ms !== null;
    if (!IMAGE_EXTENSIONS.has(extension) && trimmed && availableMs < segment.visual_duration_ms && (segment.loopable || timeline.settings.short_visual_policy === "loop")) {
      throw new ComposeError("VISUAL_TRIM_LOOP_UNSUPPORTED", "normalize", `A selected visual range cannot be looped for ${segment.segment_id}; extend the range or use freeze`);
    }
    if (!IMAGE_EXTENSIONS.has(extension) && availableMs < segment.visual_duration_ms && (segment.loopable || timeline.settings.short_visual_policy === "loop")) args.push("-stream_loop", "-1");
    else if (!IMAGE_EXTENSIONS.has(extension) && availableMs < segment.visual_duration_ms && timeline.settings.short_visual_policy === "error") {
      throw new ComposeError("VISUAL_TOO_SHORT", "normalize", `Visual is shorter than required for ${segment.segment_id}`);
    }
    if (!IMAGE_EXTENSIONS.has(extension) && segment.visual_in_ms > 0) args.push("-ss", (segment.visual_in_ms / 1000).toFixed(3));
    if (!IMAGE_EXTENSIONS.has(extension) && segment.visual_out_ms !== null) args.push("-t", (availableMs / 1000).toFixed(3));
    args.push("-i", segment.visual_absolute);
  }
  args.push(
    "-vf", visualFilter(segment, timeline.settings),
    "-t", seconds,
    "-an",
    ...encoderArgs(encoder, timeline.settings.fps),
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    outputPath,
  );
  const usedEncoder = await runFfmpeg(args, "normalize", segment.segment_id, encoder, timeline.settings.fps, options.encoder === "auto");
  segment.normalized_visual = toPosix(path.relative(projectRoot, outputPath));
  segment.cache = "miss";
  segment.encoder = usedEncoder;
  await writeCacheMetadata(metaPath, digest, segment.visual_asset || "placeholder");
}

function previewDimensions(width, height, maxDimension = 960) {
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const even = (value) => Math.max(2, Math.round(value * scale / 2) * 2);
  return { width: even(width), height: even(height), scale };
}

async function pruneStalePreviewProxies(outputPath, segmentId) {
  const directory = path.dirname(outputPath);
  const current = path.basename(outputPath);
  let entries;
  try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
  catch { return; }
  await Promise.all(entries
    .filter((entry) => entry.isFile()
      && entry.name.startsWith(`${segmentId}.`)
      && (entry.name.endsWith(".mp4") || entry.name.endsWith(".mp4.meta.json"))
      && entry.name !== current
      && entry.name !== `${current}.meta.json`)
    .map((entry) => fsp.rm(path.join(directory, entry.name), { force: true })));
}

async function normalizePreviewVisual(segment, timeline, projectRoot, options) {
  if (timeline.settings.preview?.enabled === false) {
    segment.preview_visual = segment.normalized_visual;
    segment.preview_cache = "disabled";
    return;
  }
  const dimensions = previewDimensions(timeline.settings.width, timeline.settings.height, timeline.settings.preview?.max_dimension || 960);
  const previewFps = timeline.settings.preview?.fps || Math.min(timeline.settings.fps, 24);
  const sourcePath = resolveInsideRoot(projectRoot, segment.normalized_visual, "normalized visual path");
  const descriptor = {
    type: "preview_proxy",
    duration_ms: segment.visual_duration_ms,
    width: dimensions.width,
    height: dimensions.height,
    fps: previewFps,
    codec: "h264",
    pixel_format: "yuv420p",
    scaler: "bicubic",
    cache_version: 2,
  };
  const digest = await assetDigest(sourcePath, descriptor);
  const outputPath = path.join(projectRoot, "assets", "proxy", "video", `${segment.segment_id}.${digest.slice(0, 12)}.mp4`);
  const metaPath = `${outputPath}.meta.json`;
  if (await isCacheHit(outputPath, metaPath, digest, options.force)) {
    segment.preview_visual = toPosix(path.relative(projectRoot, outputPath));
    segment.preview_cache = "hit";
    segment.preview_width = dimensions.width;
    segment.preview_height = dimensions.height;
    segment.preview_fps = previewFps;
    await pruneStalePreviewProxies(outputPath, segment.segment_id);
    return;
  }

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const durationSeconds = (segment.visual_duration_ms / 1000).toFixed(3);
  const args = [
    "-y", "-i", sourcePath,
    "-vf", `scale=${dimensions.width}:${dimensions.height}:flags=bicubic,fps=${previewFps},setsar=1,format=yuv420p`,
    "-t", durationSeconds,
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-tune", "fastdecode", "-crf", "25",
    "-maxrate", "2M", "-bufsize", "4M", "-g", String(previewFps), "-keyint_min", String(previewFps), "-sc_threshold", "0",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", outputPath,
  ];
  await runFfmpeg(args, "preview_proxy", segment.segment_id, "libx264", previewFps);
  segment.preview_visual = toPosix(path.relative(projectRoot, outputPath));
  segment.preview_cache = "miss";
  segment.preview_width = dimensions.width;
  segment.preview_height = dimensions.height;
  segment.preview_fps = previewFps;
  await writeCacheMetadata(metaPath, digest, segment.normalized_visual);
  await pruneStalePreviewProxies(outputPath, segment.segment_id);
}

async function writeCurrentPreviewProxyReport(timeline, projectRoot, options) {
  const files = [];
  let masterBytes = 0;
  let proxyBytes = 0;
  for (const segment of timeline.visual_segments) {
    const masterPath = resolveInsideRoot(projectRoot, segment.normalized_visual, "normalized visual path");
    const proxyPath = resolveInsideRoot(projectRoot, segment.preview_visual, "preview proxy path");
    const [masterStat, proxyStat] = await Promise.all([fsp.stat(masterPath), fsp.stat(proxyPath)]);
    masterBytes += masterStat.size;
    proxyBytes += proxyStat.size;
    files.push({
      segment_id: segment.segment_id,
      master: segment.normalized_visual,
      proxy: segment.preview_visual,
      width: segment.preview_width || timeline.settings.width,
      height: segment.preview_height || timeline.settings.height,
      fps: segment.preview_fps || timeline.settings.fps,
      cache: segment.preview_cache,
      master_bytes: masterStat.size,
      proxy_bytes: proxyStat.size,
    });
  }
  const report = {
    schema_version: SCHEMA_VERSION,
    status: "success",
    generated_at: new Date().toISOString(),
    preview: timeline.settings.preview,
    file_count: files.length,
    master_bytes: masterBytes,
    proxy_bytes: proxyBytes,
    byte_reduction_ratio: masterBytes ? Number((1 - proxyBytes / masterBytes).toFixed(4)) : 0,
    files,
  };
  const reportPath = path.join(options.root, options.output, "report", "preview_proxy_report.json");
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { report, reportPath };
}

async function normalizeAudio(clip, shot, timeline, projectRoot, options) {
  const outputPath = path.join(projectRoot, "assets", "audio", `${clip.shot_id}.wav`);
  const metaPath = `${outputPath}.meta.json`;
  const descriptor = {
    type: "audio",
    duration_ms: clip.duration_ms,
    sample_rate: timeline.settings.audio_sample_rate,
    fade_ms: timeline.settings.audio_fade_ms,
    outro_fade_ms: clip.final_clip ? timeline.settings.outro_fade_ms : timeline.settings.audio_fade_ms,
    dialogue_profile: timeline.settings.style.audio.dialogue_profile,
  };
  const digest = await assetDigest(clip.placeholder ? null : clip.source_absolute, descriptor);
  if (await isCacheHit(outputPath, metaPath, digest, options.force)) {
    clip.normalized_audio = toPosix(path.relative(projectRoot, outputPath));
    clip.cache = "hit";
    return;
  }

  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const seconds = clip.duration_ms / 1000;
  const fadeIn = Math.min(timeline.settings.audio_fade_ms / 1000, seconds / 2);
  const fadeOut = Math.min((clip.final_clip ? timeline.settings.outro_fade_ms : timeline.settings.audio_fade_ms) / 1000, seconds / 2);
  const args = ["-y"];
  if (clip.placeholder) args.push("-f", "lavfi", "-i", `anullsrc=r=${timeline.settings.audio_sample_rate}:cl=stereo`);
  else args.push("-i", clip.source_absolute);
  const fadeOutStart = Math.max(0, seconds - fadeOut);
  const filter = [
    `aresample=${timeline.settings.audio_sample_rate}`,
    "aformat=sample_fmts=fltp:channel_layouts=stereo",
    ...dialogueFilterChain(timeline.settings.style.audio),
    `afade=t=in:st=0:d=${fadeIn.toFixed(3)}`,
    `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`,
    `apad=whole_dur=${seconds.toFixed(3)}`,
    `atrim=0:${seconds.toFixed(3)}`,
  ].join(",");
  args.push("-af", filter, "-t", seconds.toFixed(3), "-c:a", "pcm_s16le", "-ar", String(timeline.settings.audio_sample_rate), "-ac", "2", outputPath);
  await runFfmpeg(args, "normalize", clip.shot_id);
  clip.normalized_audio = toPosix(path.relative(projectRoot, outputPath));
  clip.cache = "miss";
  clip.narration = shot.narration;
  await writeCacheMetadata(metaPath, digest, clip.source || "placeholder");
}

async function buildMasterAudio(timeline, projectRoot) {
  const outputPath = path.join(projectRoot, "assets", "audio", "master_mix.wav");
  const args = ["-y"];
  const filters = [];
  const narrationLabels = [];
  let inputIndex = 0;

  for (let index = 0; index < timeline.audio_clips.length; index += 1) {
    const clip = timeline.audio_clips[index];
    args.push("-i", path.resolve(projectRoot, clip.normalized_audio));
    const label = `narr${index}`;
    filters.push(`[${inputIndex}:a]adelay=${clip.start_ms}:all=1[${label}]`);
    narrationLabels.push(`[${label}]`);
    inputIndex += 1;
  }
  if (narrationLabels.length === 1) filters.push(`${narrationLabels[0]}anull[narration]`);
  else filters.push(`${narrationLabels.join("")}amix=inputs=${narrationLabels.length}:duration=longest:normalize=0[narration]`);

  const mixLabels = [];
  if (timeline.background_music) {
    args.push("-stream_loop", "-1", "-i", timeline.background_music.source_absolute);
    const duration = (timeline.total_duration_ms / 1000).toFixed(3);
    filters.push(buildBackgroundMusicFilter(inputIndex, duration, timeline.settings));
    if (timeline.settings.style.audio.ducking) {
      filters.push("[narration]asplit=2[narration_out][sidechain]");
      const audioStyle = timeline.settings.style.audio;
      filters.push(`[bgm][sidechain]sidechaincompress=threshold=${audioStyle.ducking_threshold}:ratio=${audioStyle.ducking_ratio}:attack=${audioStyle.ducking_attack_ms}:release=${audioStyle.ducking_release_ms}[bgm_ducked]`);
      mixLabels.push("[narration_out]", "[bgm_ducked]");
    } else {
      mixLabels.push("[narration]", "[bgm]");
    }
    inputIndex += 1;
  } else {
    mixLabels.push("[narration]");
  }

  for (let index = 0; index < timeline.sound_effects.length; index += 1) {
    const effect = timeline.sound_effects[index];
    args.push("-i", effect.source_absolute);
    const label = `sfx${index}`;
    filters.push(buildSoundEffectFilter(inputIndex, effect, timeline.settings, label));
    mixLabels.push(`[${label}]`);
    inputIndex += 1;
  }

  const totalSamples = Math.ceil((timeline.total_duration_ms * timeline.settings.audio_sample_rate) / 1000);
  const audioStyle = timeline.settings.style.audio;
  filters.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=longest:normalize=0,alimiter=limit=0.95,loudnorm=I=${audioStyle.target_lufs}:TP=${audioStyle.true_peak_db}:LRA=8,aresample=${timeline.settings.audio_sample_rate},asetpts=PTS-STARTPTS,apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples}[master]`);
  args.push("-filter_complex", filters.join(";"), "-map", "[master]", "-c:a", "pcm_s16le", "-ar", String(timeline.settings.audio_sample_rate), "-ac", "2", outputPath);
  await runFfmpeg(args, "audio_mix", "master");
  const audioMixReport = {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    duration_ms: timeline.total_duration_ms,
    dialogue_profile: timeline.settings.style.audio.dialogue_profile,
    dialogue_filters: dialogueFilterChain(timeline.settings.style.audio),
    dialogue_clip_count: timeline.audio_clips.length,
    background_music: timeline.background_music ? {
      source: timeline.background_music.source,
      source_duration_ms: timeline.background_music.source_duration_ms,
      looped: Number.isFinite(timeline.background_music.source_duration_ms) && timeline.background_music.source_duration_ms < timeline.total_duration_ms,
      volume: timeline.background_music.volume,
      fade_in_ms: Math.min(timeline.settings.style.audio.bgm_fade_in_ms, Math.floor(timeline.total_duration_ms / 2)),
      fade_out_ms: Math.min(timeline.settings.style.audio.bgm_fade_out_ms, Math.floor(timeline.total_duration_ms / 2)),
      ducking: timeline.settings.style.audio.ducking,
      ducking_threshold: timeline.settings.style.audio.ducking_threshold,
      ducking_ratio: timeline.settings.style.audio.ducking_ratio,
      ducking_attack_ms: timeline.settings.style.audio.ducking_attack_ms,
      ducking_release_ms: timeline.settings.style.audio.ducking_release_ms,
    } : null,
    sound_effect_count: timeline.sound_effects.length,
    sfx_fade_ms: timeline.settings.style.audio.sfx_fade_ms,
    sound_effects: timeline.sound_effects.map((effect) => ({
      shot_id: effect.shot_id,
      source: effect.source,
      start_ms: effect.start_ms,
      duration_ms: effect.duration_ms,
      volume: effect.volume,
      applied_fade_ms: Math.min(timeline.settings.style.audio.sfx_fade_ms, Math.floor(effect.duration_ms / 2)),
    })),
    target_lufs: timeline.settings.style.audio.target_lufs,
    true_peak_db: timeline.settings.style.audio.true_peak_db,
  };
  const audioMixReportPath = path.join(projectRoot, "..", "report", "audio_mix_report.json");
  await fsp.mkdir(path.dirname(audioMixReportPath), { recursive: true });
  await fsp.writeFile(audioMixReportPath, `${JSON.stringify(audioMixReport, null, 2)}\n`, "utf8");
  timeline.master_audio = {
    normalized_audio: toPosix(path.relative(projectRoot, outputPath)),
    duration_ms: timeline.total_duration_ms,
    track_index: 100,
    background_music: timeline.background_music?.source || null,
    sound_effect_count: timeline.sound_effects.length,
    target_lufs: audioStyle.target_lufs,
    audio_mix_report: toPosix(path.relative(path.resolve(projectRoot, "..", ".."), audioMixReportPath)),
  };
  return timeline.master_audio;
}

function dialogueFilterChain(audioStyle = {}) {
  const profile = audioStyle.dialogue_profile || "none";
  if (profile === "natural") {
    return [
      "highpass=f=65",
      "lowpass=f=17000",
      "acompressor=threshold=0.125:ratio=2:attack=20:release=220:makeup=1.05:knee=3",
    ];
  }
  if (profile === "clean") {
    return [
      "highpass=f=80",
      "lowpass=f=15500",
      "afftdn=nr=8:nf=-45:tn=1:gs=8",
      "deesser=i=0.25:m=0.35:f=0.5",
      "acompressor=threshold=0.1:ratio=2.5:attack=12:release=180:makeup=1.1:knee=3",
    ];
  }
  return [];
}

function buildBackgroundMusicFilter(inputIndex, duration, settings) {
  const audioStyle = settings.style.audio;
  const fadeIn = Math.min(audioStyle.bgm_fade_in_ms / 1000, Number(duration) / 2);
  const fadeOut = Math.min(audioStyle.bgm_fade_out_ms / 1000, Number(duration) / 2);
  const fadeOutStart = Math.max(0, Number(duration) - fadeOut);
  return [
    `[${inputIndex}:a]aresample=${settings.audio_sample_rate}`,
    "aformat=sample_fmts=fltp:channel_layouts=stereo",
    `volume=${audioStyle.bgm_volume}`,
    `atrim=0:${Number(duration).toFixed(3)}`,
    ...(fadeIn > 0 ? [`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`] : []),
    ...(fadeOut > 0 ? [`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`] : []),
    "asetpts=PTS-STARTPTS",
    "[bgm]",
  ].join(",").replace(",[bgm]", "[bgm]");
}

function buildSoundEffectFilter(inputIndex, effect, settings, label) {
  const audioStyle = settings.style.audio;
  const seconds = Number(effect.duration_ms) / 1000;
  const fade = Math.min(audioStyle.sfx_fade_ms / 1000, seconds / 2);
  const fadeOutStart = Math.max(0, seconds - fade);
  return [
    `[${inputIndex}:a]aresample=${settings.audio_sample_rate}`,
    "aformat=sample_fmts=fltp:channel_layouts=stereo",
    `atrim=0:${seconds.toFixed(3)}`,
    `volume=${effect.volume}`,
    ...(fade > 0 ? [`afade=t=in:st=0:d=${fade.toFixed(3)}`, `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fade.toFixed(3)}`] : []),
    `adelay=${effect.start_ms}:all=1`,
    `[${label}]`,
  ].join(",").replace(`,[${label}]`, `[${label}]`);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[character]));
}

function seconds(milliseconds) {
  return (milliseconds / 1000).toFixed(3).replace(/\.000$/, "");
}

function entryAnimation(transition) {
  return { fade: "hf-fade-in", slide: "hf-slide-in", zoom: "hf-zoom-in" }[transition] || "none";
}

function videoStyle(segment, last, timeline) {
  const transitionDuration = seconds(segment.transition_duration_ms);
  if (last) {
    const outroDurationMs = Math.min(timeline.settings.outro_fade_ms, Math.floor(segment.duration_ms / 2));
    const outroDelayMs = Math.max(0, segment.duration_ms - outroDurationMs);
    return [
      `z-index:${segment.order + 1}`,
      `--hf-entry-animation:${entryAnimation(segment.transition)}`,
      `--hf-entry-duration:${transitionDuration}s`,
      "--hf-entry-delay:0s",
      `--hf-outro-duration:${seconds(outroDurationMs)}s`,
      `--hf-outro-delay:${seconds(outroDelayMs)}s`,
    ].join(";");
  }
  if (segment.transition === "cut") return `z-index:${segment.order + 1}`;
  return `z-index:${segment.order + 1};animation-duration:${transitionDuration}s;animation-delay:0s`;
}

function previewProxySwitchScript() {
  return `<script data-hf-proxy-switch data-no-timeline>
(() => {
  const studioPreview = /^\\/api\\/projects\\/[^/]+\\/preview(?:\\/|$)/.test(location.pathname);
  const mode = studioPreview ? "proxy" : "master";
  for (const video of document.querySelectorAll("video[data-master-src][data-preview-src]")) {
    const target = mode === "proxy" ? video.dataset.previewSrc : video.dataset.masterSrc;
    if (target && video.getAttribute("src") !== target) {
      video.setAttribute("src", target);
      video.load();
    }
  }
  document.documentElement.dataset.hfMediaMode = mode;
  window.__HF_MEDIA_SOURCE_MODE = mode;
})();
</script>`;
}

function setTagAttribute(tag, name, value) {
  const escaped = escapeHtml(value);
  const pattern = new RegExp(`\\s${name}="[^"]*"`, "i");
  if (pattern.test(tag)) return tag.replace(pattern, ` ${name}="${escaped}"`);
  return tag.replace(/>$/, ` ${name}="${escaped}">`);
}

function applyPreviewProxyMarkup(html, timeline) {
  let output = html.replace(/<script\b[^>]*data-hf-proxy-switch[^>]*>[\s\S]*?<\/script>\s*/gi, "");
  for (const segment of timeline.visual_segments) {
    const escapedId = `video-${segment.segment_id}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tagPattern = new RegExp(`<video\\b(?=[^>]*\\bid="${escapedId}")[^>]*>`, "i");
    output = output.replace(tagPattern, (tag) => {
      let updated = setTagAttribute(tag, "data-master-src", segment.normalized_visual);
      updated = setTagAttribute(updated, "data-preview-src", segment.preview_visual || segment.normalized_visual);
      return setTagAttribute(updated, "src", segment.normalized_visual);
    });
  }
  if (!/<\/body>/i.test(output)) throw new ComposeError("PROJECT_HTML_INVALID", "preview_proxy", "Generated index.html has no closing body tag");
  return output.replace(/<\/body>/i, `${previewProxySwitchScript()}\n</body>`);
}

function segmentSubtitleShots(segment, timeline) {
  return timeline.source_shots.filter((shot) => shot.segment_id === segment.segment_id && shot.subtitle_enabled && shot.subtitle);
}

function segmentOverlayShots(segment, timeline) {
  return timeline.source_shots.filter((shot) => shot.segment_id === segment.segment_id && (shot.overlay_title || shot.overlay_kicker));
}

function subtitleCss(timeline) {
  const { width, height } = timeline.settings;
  const style = timeline.settings.style.subtitle;
  const fontSize = Math.round(height * style.font_size_ratio);
  const bottom = Math.round(height * style.bottom_ratio);
  const safeInset = Math.round(width * (1 - style.max_width_ratio) / 2);
  return `.hf-subtitle { position: absolute; left: 0; right: 0; bottom: ${bottom}px; width: 100%; min-height: ${Math.round(fontSize * 1.7)}px; padding: 0 ${safeInset}px; z-index: 500; display: flex; align-items: center; justify-content: center; font-family: ${style.font_family}; font-size: ${fontSize}px; font-weight: ${style.font_weight}; line-height: 1.35; color: ${style.color}; text-align: center; text-shadow: 0 2px 5px rgba(0,0,0,0.9); }
    .hf-subtitle > span { display: inline-block; max-width: 100%; padding: ${Math.round(fontSize * 0.18)}px ${Math.round(fontSize * 0.42)}px; border-radius: 6px; background: ${style.background}; white-space: pre-wrap; overflow-wrap: anywhere; text-wrap: balance; }`;
}

function titleOverlayCss(timeline) {
  const { width, height } = timeline.settings;
  const style = timeline.settings.style.title;
  const titleSize = Math.round(height * style.title_size_ratio);
  const kickerSize = Math.round(height * style.kicker_size_ratio);
  return `.hf-title-overlay { position: absolute; z-index: 460; top: ${Math.round(height * style.top_ratio)}px; left: ${Math.round(width * style.side_ratio)}px; max-width: ${Math.round(width * style.max_width_ratio)}px; color: ${style.color}; font-family: ${style.font_family}; text-shadow: 0 2px 8px rgba(0,0,0,0.88); border-left: ${Math.max(4, Math.round(width * 0.003))}px solid ${style.accent_color}; padding-left: ${Math.round(width * 0.016)}px; animation: hf-title-in 560ms cubic-bezier(0.22,0.72,0.24,1) both; }
    .hf-title-overlay.hf-title-top-center { left: 15%; right: 15%; max-width: none; text-align: center; border-left: 0; padding-left: 0; }
    .hf-title-overlay.hf-title-center { inset: 0 12%; max-width: none; display: flex; flex-direction: column; justify-content: center; text-align: center; border-left: 0; padding-left: 0; }
    .hf-title-kicker { margin-bottom: ${Math.round(height * 0.012)}px; font-size: ${kickerSize}px; font-weight: 700; line-height: 1.2; color: ${style.kicker_color}; }
    .hf-title-text { font-size: ${titleSize}px; font-weight: 700; line-height: 1.18; white-space: pre-wrap; overflow-wrap: anywhere; }
    @keyframes hf-title-in { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } }`;
}

function compositionHtml(segment, timeline) {
  const id = `${segment.segment_id}-overlay`;
  const subtitles = segmentSubtitleShots(segment, timeline);
  const overlays = segmentOverlayShots(segment, timeline);
  const subtitleLines = subtitles.map((shot, index) => {
    const localStartMs = Math.max(0, shot.final_start_ms - segment.start_ms);
    const localDurationMs = Math.min(shot.effective_duration_ms, Math.max(0, segment.duration_ms - localStartMs));
    return `    <div id="subtitle-${escapeHtml(shot.shot_id)}" class="clip hf-subtitle" data-start="${seconds(localStartMs)}" data-duration="${seconds(localDurationMs)}" data-track-index="${500 + (index % 2)}"><span>${escapeHtml(shot.subtitle)}</span></div>`;
  });
  const overlayLines = overlays.map((shot, index) => {
    const localStartMs = Math.max(0, shot.final_start_ms - segment.start_ms + shot.overlay_start_ms);
    const availableMs = Math.max(0, segment.duration_ms - localStartMs);
    const localDurationMs = Math.min(shot.overlay_duration_ms, availableMs);
    const positionClass = shot.overlay_position === "center" ? "hf-title-center" : shot.overlay_position === "top_center" ? "hf-title-top-center" : "hf-title-top-left";
    const kicker = shot.overlay_kicker ? `<div class="hf-title-kicker">${escapeHtml(shot.overlay_kicker)}</div>` : "";
    const title = shot.overlay_title ? `<div class="hf-title-text">${escapeHtml(shot.overlay_title)}</div>` : "";
    return `    <div id="title-${escapeHtml(shot.shot_id)}" class="clip hf-title-overlay ${positionClass}" data-start="${seconds(localStartMs)}" data-duration="${seconds(localDurationMs)}" data-track-index="${460 + (index % 2)}">${kicker}${title}</div>`;
  });
  const styles = subtitles.length || overlays.length ? `
  <style>
    html, body { width: ${timeline.settings.width}px; height: ${timeline.settings.height}px; margin: 0; overflow: hidden; }
    * { box-sizing: border-box; }
${localFontFaceCss([subtitles.length ? timeline.settings.style.subtitle.font_family : "", overlays.length ? timeline.settings.style.title.font_family : ""].filter(Boolean).join(","))}
${subtitles.length ? subtitleCss(timeline) : ""}
${overlays.length ? titleOverlayCss(timeline) : ""}
  </style>` : "";
  return `<!doctype html>
<html lang="en">
<body>
<template>
  <div id="${id}-root" data-composition-id="${id}" data-width="${timeline.settings.width}" data-height="${timeline.settings.height}" data-duration="${seconds(segment.duration_ms)}" data-no-timeline style="position:relative;width:${timeline.settings.width}px;height:${timeline.settings.height}px;overflow:hidden">
${subtitleLines.join("\n")}
${overlayLines.join("\n")}
  </div>${styles}
</template>
</body>
</html>
`;
}

function localFontFaceCss(fontFamily) {
  const genericFamilies = new Set([
    "serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui",
    "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "emoji",
    "math", "fangsong",
  ]);
  const families = String(fontFamily || "")
    .split(",")
    .map((family) => family.trim().replace(/^(?:'([^']*)'|\"([^\"]*)\")$/, "$1$2"))
    .filter((family) => family && !genericFamilies.has(family.toLowerCase()));
  return [...new Set(families)].map((family) => {
    const escaped = family.replace(/\\/g, "\\\\").replace(/\"/g, '\\"');
    return `    @font-face { font-family: "${escaped}"; src: local("${escaped}"); }`;
  }).join("\n");
}

function indexHtml(timeline) {
  const width = timeline.settings.width;
  const height = timeline.settings.height;
  const visualLines = timeline.visual_segments.map((segment, index) => {
    segment.order = index;
    const classes = ["clip", "hf-media"];
    if (segment.visual_fit === "contain") classes.push("hf-fit-contain");
    if (index === timeline.visual_segments.length - 1) classes.push("hf-final-shot");
    else if (segment.transition !== "cut") classes.push(`hf-transition-${segment.transition}`);
    const masterSource = segment.normalized_visual;
    const previewSource = segment.preview_visual || masterSource;
    return `  <video id="video-${escapeHtml(segment.segment_id)}" class="${classes.join(" ")}" src="${escapeHtml(masterSource)}" data-master-src="${escapeHtml(masterSource)}" data-preview-src="${escapeHtml(previewSource)}" data-start="${seconds(segment.start_ms)}" data-duration="${seconds(segment.visual_duration_ms)}" data-track-index="${segment.track_index}" style="${videoStyle(segment, index === timeline.visual_segments.length - 1, timeline)}" preload="metadata" muted playsinline disablepictureinpicture></video>`;
  });
  const audioLines = timeline.master_audio
    ? [`  <audio id="audio-master" src="${escapeHtml(timeline.master_audio.normalized_audio)}" data-start="0" data-duration="${seconds(timeline.master_audio.duration_ms)}" data-track-index="100" data-volume="1"></audio>`]
    : timeline.audio_clips.map((clip) => `  <audio id="audio-${escapeHtml(clip.shot_id)}" src="${escapeHtml(clip.normalized_audio)}" data-start="${seconds(clip.start_ms)}" data-duration="${seconds(clip.duration_ms)}" data-track-index="${clip.track_index}" data-volume="1"></audio>`);
  const overlayLines = timeline.visual_segments.map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => segmentSubtitleShots(segment, timeline).length > 0)
    .map(({ segment, index }) => `  <div id="host-${escapeHtml(segment.segment_id)}-overlay" class="clip" data-composition-id="${escapeHtml(segment.segment_id)}-overlay" data-composition-src="compositions/${escapeHtml(segment.segment_id)}.html" data-width="${width}" data-height="${height}" data-start="${seconds(segment.start_ms)}" data-duration="${seconds(segment.duration_ms)}" data-track-index="${20 + (index % 2)}" data-no-timeline style="position:absolute;inset:0;z-index:${100 + index}"></div>`);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=${width}, height=${height}">
  <title>Video editing compose preview</title>
  <link rel="stylesheet" href="assets/default_transition.css">
  <style>
    * { box-sizing: border-box; }
    html, body { width: ${width}px; height: ${height}px; margin: 0; overflow: hidden; background: #000; }
    #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
    #canvas-bg { position: absolute; inset: 0; background: #000; z-index: 0; }
    :root { --hf-transition-ease: ${timeline.settings.style.transition.easing}; }
  </style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${seconds(timeline.total_duration_ms)}" data-width="${width}" data-height="${height}" data-fps="${timeline.settings.fps}" data-no-timeline>
  <div id="canvas-bg" class="clip" data-start="0" data-duration="${seconds(timeline.total_duration_ms)}" data-track-index="90"></div>
${visualLines.join("\n")}
${audioLines.join("\n")}
${overlayLines.join("\n")}
</div>
${previewProxySwitchScript()}
</body>
</html>
`;
}

async function writeProject(timeline, options) {
  const outputRoot = resolveInsideRoot(options.root, options.output, "output path");
  const projectRoot = path.join(outputRoot, "project");
  const compositionsRoot = path.join(projectRoot, "compositions");
  const assetsRoot = path.join(projectRoot, "assets");
  await Promise.all([
    fsp.mkdir(compositionsRoot, { recursive: true }),
    fsp.mkdir(path.join(assetsRoot, "video"), { recursive: true }),
    fsp.mkdir(path.join(assetsRoot, "audio"), { recursive: true }),
    fsp.mkdir(path.join(assetsRoot, "proxy", "video"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, ".tmp"), { recursive: true }),
  ]);

  const encoder = await detectEncoder(options.encoder);
  for (const segment of timeline.visual_segments) {
    await normalizeVisual(segment, timeline, projectRoot, options, encoder);
    await normalizePreviewVisual(segment, timeline, projectRoot, options);
  }
  await writeCurrentPreviewProxyReport(timeline, projectRoot, options);
  for (const clip of timeline.audio_clips) {
    const shot = timeline.source_shots.find((item) => item.shot_id === clip.shot_id);
    await normalizeAudio(clip, shot, timeline, projectRoot, options);
  }
  await buildMasterAudio(timeline, projectRoot);

  const skillRoot = path.resolve(__dirname, "..");
  const transitionCssPath = path.join(assetsRoot, "default_transition.css");
  await fsp.copyFile(path.join(skillRoot, "assets", "default_transition.css"), transitionCssPath);
  const compositionPaths = [];
  for (const segment of timeline.visual_segments) {
    const compositionPath = path.join(compositionsRoot, `${segment.segment_id}.html`);
    await fsp.writeFile(compositionPath, compositionHtml(segment, timeline), "utf8");
    compositionPaths.push(compositionPath);
  }
  const indexPath = path.join(projectRoot, "index.html");
  const hyperframesConfigPath = path.join(projectRoot, "hyperframes.json");
  await fsp.writeFile(indexPath, indexHtml(timeline), "utf8");
  await fsp.writeFile(hyperframesConfigPath, `${JSON.stringify({
    $schema: "https://hyperframes.heygen.com/schema/hyperframes.json",
    registry: "https://raw.githubusercontent.com/heygen-com/hyperframes/main/registry",
    paths: { blocks: "compositions", components: "compositions/components", assets: "assets" },
  }, null, 2)}\n`, "utf8");

  timeline.input_hash = hashObject({
    settings: timeline.settings,
    shots: timeline.source_shots.map((shot) => ({ id: shot.shot_id, duration: shot.effective_duration_ms, audio: shot.audio_clip, visual: shot.visual_asset, visual_in_ms: shot.visual_in_ms, visual_out_ms: shot.visual_out_ms, subtitle: shot.subtitle, overlay_title: shot.overlay_title, overlay_kicker: shot.overlay_kicker, overlay_position: shot.overlay_position, overlay_start_ms: shot.overlay_start_ms, overlay_duration_ms: shot.overlay_duration_ms, sfx: shot.sound_effect, transition: shot.transition, style_id: shot.style_id })),
    background_music: timeline.background_music?.source || null,
    assets: [
      ...timeline.visual_segments.map((segment) => segment.cache === "hit" ? `${segment.segment_id}:hit` : `${segment.segment_id}:miss`),
      ...timeline.visual_segments.map((segment) => `proxy:${segment.segment_id}:${segment.preview_cache}`),
      ...timeline.audio_clips.map((clip) => clip.cache === "hit" ? `${clip.shot_id}:hit` : `${clip.shot_id}:miss`),
    ],
  });
  const timelinePath = path.join(projectRoot, "edit_timeline.json");
  const editPlanPath = path.join(projectRoot, "edit_plan.json");
  const editPlan = buildEditPlan(timeline);
  const portableTimeline = JSON.parse(JSON.stringify(timeline, (key, value) => key.endsWith("_absolute") ? undefined : value));
  await fsp.writeFile(timelinePath, `${JSON.stringify(portableTimeline, null, 2)}\n`, "utf8");
  await fsp.writeFile(editPlanPath, `${JSON.stringify(editPlan, null, 2)}\n`, "utf8");
  await writeComposeManifest(projectRoot, [indexPath, hyperframesConfigPath, transitionCssPath, timelinePath, editPlanPath, ...compositionPaths]);
  return {
    projectRoot,
    timelinePath: toPosix(path.relative(options.root, timelinePath)),
    editPlanPath: toPosix(path.relative(options.root, editPlanPath)),
  };
}

async function generatePreviewProxiesOnly(options) {
  configureMediaTools(options.root);
  const projectRoot = resolveInsideRoot(options.root, path.join(options.output, "project"), "project path");
  const timelinePath = path.join(projectRoot, "edit_timeline.json");
  const indexPath = path.join(projectRoot, "index.html");
  if (!(await fileExists(timelinePath)) || !(await fileExists(indexPath))) {
    throw new ComposeError("PROJECT_MISSING", "preview_proxy", "An existing HyperFrames project and edit timeline are required");
  }
  let timeline;
  try { timeline = JSON.parse(await fsp.readFile(timelinePath, "utf8")); }
  catch (error) { throw new ComposeError("TIMELINE_INVALID", "preview_proxy", "Cannot parse the existing edit timeline", error.message); }
  timeline.settings.preview = normalizePreviewSettings(timeline.settings);
  const files = [];
  let masterBytes = 0;
  let proxyBytes = 0;
  for (const segment of timeline.visual_segments || []) {
    if (!segment.normalized_visual) throw new ComposeError("PROJECT_INVALID", "preview_proxy", `Missing normalized visual path for ${segment.segment_id}`);
    await normalizePreviewVisual(segment, timeline, projectRoot, options);
    const masterPath = resolveInsideRoot(projectRoot, segment.normalized_visual, "normalized visual path");
    const proxyPath = resolveInsideRoot(projectRoot, segment.preview_visual, "preview proxy path");
    const [masterStat, proxyStat] = await Promise.all([fsp.stat(masterPath), fsp.stat(proxyPath)]);
    masterBytes += masterStat.size;
    proxyBytes += proxyStat.size;
    files.push({
      segment_id: segment.segment_id,
      master: segment.normalized_visual,
      proxy: segment.preview_visual,
      width: segment.preview_width,
      height: segment.preview_height,
      fps: segment.preview_fps,
      cache: segment.preview_cache,
      master_bytes: masterStat.size,
      proxy_bytes: proxyStat.size,
    });
  }
  if (!files.length) throw new ComposeError("PROJECT_INVALID", "preview_proxy", "The edit timeline has no visual segments");

  const backupPath = path.join(options.root, options.output, ".tmp", "index.before-preview-proxy.html");
  await fsp.mkdir(path.dirname(backupPath), { recursive: true });
  try { await fsp.copyFile(indexPath, backupPath, fs.constants.COPYFILE_EXCL); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const currentHtml = await fsp.readFile(indexPath, "utf8");
  const optimizedHtml = applyPreviewProxyMarkup(currentHtml, timeline);
  await fsp.writeFile(indexPath, optimizedHtml, "utf8");
  await fsp.writeFile(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");

  const report = {
    schema_version: SCHEMA_VERSION,
    status: "success",
    generated_at: new Date().toISOString(),
    preview: timeline.settings.preview,
    file_count: files.length,
    master_bytes: masterBytes,
    proxy_bytes: proxyBytes,
    byte_reduction_ratio: masterBytes ? Number((1 - proxyBytes / masterBytes).toFixed(4)) : 0,
    files,
  };
  const reportPath = path.join(options.root, options.output, "report", "preview_proxy_report.json");
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return {
    projectRoot,
    timelinePath: toPosix(path.relative(options.root, timelinePath)),
    reportPath: toPosix(path.relative(options.root, reportPath)),
    backupPath: toPosix(path.relative(options.root, backupPath)),
    report,
  };
}

async function composeProject(options) {
  await assertGeneratedProjectUnmodified(options);
  const report = await validateProject(options);
  const reportPath = await writeValidationReport(report, options);
  if (report.status !== "success") {
    throw new ComposeError(report.errors[0]?.code || "VALIDATION_FAILED", "validate", report.errors[0]?.message || "Input validation failed", { report_path: reportPath, errors: report.errors });
  }
  const mediaAnalysis = await analyzeValidationReport(report);
  const analysisPaths = await writeMediaAnalysisReport(mediaAnalysis, options);
  report.media_analysis = mediaAnalysis;
  const timeline = compileTimeline(report);
  timeline.media_analysis = { ...mediaAnalysis, analysis_path: analysisPaths.json_path, report_path: analysisPaths.report_path };
  const project = await writeProject(timeline, options);
  return { report, reportPath, analysisPath: analysisPaths.json_path, timeline, ...project };
}

async function main() {
  let options;
  try {
    options = parseComposeArgs(process.argv.slice(2));
    if (options.previewProxiesOnly) {
      const optimized = await generatePreviewProxiesOnly(options);
      process.stdout.write(`${JSON.stringify({
        schema_version: SCHEMA_VERSION,
        status: "success",
        operation: "preview_proxies",
        message: "Low-resolution Studio preview proxies generated without replacing the editable project",
        preview_url: null,
        output_path: null,
        timeline_path: optimized.timelinePath,
        edit_plan_path: toPosix(path.join(options.output, "project", "edit_plan.json")),
        analysis_path: toPosix(path.join(options.output, "report", "media_analysis.json")),
        report_path: optimized.reportPath,
        warning_list: [],
        error: null,
        details: { preview: optimized.report.preview, file_count: optimized.report.file_count, byte_reduction_ratio: optimized.report.byte_reduction_ratio, backup_path: optimized.backupPath },
      }, null, options.json ? 2 : 0)}\n`);
      return;
    }
    const composed = await composeProject(options);
    const result = {
      schema_version: SCHEMA_VERSION,
      status: "success",
      operation: "compose",
      message: "HyperFrames project and edit timeline generated",
      preview_url: null,
      output_path: null,
      timeline_path: composed.timelinePath,
      edit_plan_path: composed.editPlanPath,
      analysis_path: composed.analysisPath,
      report_path: composed.reportPath,
      warning_list: composed.timeline.warnings,
      error: null,
    };
    process.stdout.write(`${JSON.stringify(result, null, options.json ? 2 : 0)}\n`);
  } catch (error) {
    const details = errorObject(error);
    const result = {
      schema_version: SCHEMA_VERSION,
      status: "failed",
      operation: "compose",
      message: "Composition failed",
      preview_url: null,
      output_path: null,
      timeline_path: null,
      edit_plan_path: null,
      analysis_path: null,
      report_path: details.details?.report_path || null,
      warning_list: [],
      error: details,
    };
    process.stdout.write(`${JSON.stringify(result, null, options?.json ? 2 : 0)}\n`);
    if (options?.debug) console.error(error.stack);
    process.exitCode = 3;
  }
}

if (require.main === module) main();

module.exports = {
  assertGeneratedProjectUnmodified,
  ceilFrameMs,
  changedGeneratedFiles,
  compileTimeline,
  compositionHtml,
  composeProject,
  detectEncoder,
  generatePreviewProxiesOnly,
  hashObject,
  indexHtml,
  localFontFaceCss,
  parseComposeArgs,
  previewDimensions,
  applyPreviewProxyMarkup,
  buildEditPlan,
  buildBackgroundMusicFilter,
  buildSoundEffectFilter,
  dialogueFilterChain,
  refreshComposeManifest,
  roundFrameMs,
  writeComposeManifest,
};
