"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildEditorialActions,
  classifyMotion,
  parseAudioMetrics,
  parseMotionMetadata,
  parseSceneTimes,
  parseVisualSignalSamples,
  rankAutoTrimCandidates,
  recommendDurations,
} = require("../scripts/analyze.js");

function analyzedShot(id, duration = 4000, overrides = {}) {
  return {
    shot_id: id,
    declared_duration_ms: duration,
    audio_duration_ms: 3000,
    narration_expected: true,
    subtitle_characters: 12,
    visual: { motion_band: "medium", scene_changes_ms: [] },
    audio: { signal_present: true, crest_factor_db: 19, silence_ratio: 0.35 },
    ...overrides,
  };
}

test("motion metadata is normalized and classified", () => {
  const parsed = parseMotionMetadata([
    "lavfi.signalstats.YAVG=5.1",
    "lavfi.signalstats.YAVG=10.2",
  ].join("\n"));
  assert.deepEqual(parsed, { sample_count: 2, mean_difference: 0.03, peak_difference: 0.04 });
  assert.equal(classifyMotion(parsed.mean_difference), "medium");
  assert.equal(classifyMotion(0, true), "still");
});

test("scene and audio metadata parsers preserve useful measurements", () => {
  assert.deepEqual(parseSceneTimes("pts_time:1.25\npts_time:1.25\npts_time:2.5"), [1250, 2500]);
  assert.deepEqual(parseAudioMetrics("mean_volume: -24.5 dB\nmax_volume: -3.0 dB\nsilence_duration: 0.5", 2000), {
    mean_volume_db: -24.5,
    peak_volume_db: -3,
    crest_factor_db: 21.5,
    silence_ms: 500,
    silence_ratio: 0.25,
    signal_present: true,
  });
});

test("visual signal metadata preserves time, exposure, contrast, and motion", () => {
  const parsed = parseVisualSignalSamples([
    "frame:0    pts:0       pts_time:0",
    "lavfi.signalstats.YLOW=25",
    "lavfi.signalstats.YAVG=127.5",
    "lavfi.signalstats.YHIGH=229",
    "lavfi.signalstats.YDIF=5.1",
    "lavfi.signalstats.SATAVG=25.5",
    "frame:1    pts:1       pts_time:0.5",
    "lavfi.signalstats.YLOW=51",
    "lavfi.signalstats.YAVG=153",
    "lavfi.signalstats.YHIGH=204",
    "lavfi.signalstats.YDIF=10.2",
  ].join("\n"), 1000);
  assert.deepEqual(parsed, [
    { time_ms: 1000, luma: 0.5, contrast: 0.8, motion: 0.02, saturation: 0.1 },
    { time_ms: 1500, luma: 0.6, contrast: 0.6, motion: 0.04, saturation: null },
  ]);
});

test("auto trim strategy selects a visually suitable non-overlapping window", () => {
  const samples = Array.from({ length: 32 }, (_, index) => ({
    time_ms: index * 500,
    luma: index < 16 ? 0.08 : 0.5,
    contrast: index < 16 ? 0.04 : 0.42,
    motion: index < 16 ? 0.003 : 0.028,
    saturation: 0.1,
  }));
  const candidates = rankAutoTrimCandidates(samples, [12000], 0, 16000, 4000, "balanced");
  assert.ok(candidates.length > 0 && candidates.length <= 3);
  assert.ok(candidates[0].start_ms >= 7800);
  assert.equal(candidates[0].internal_cut_count, 0);
  assert.ok(candidates[0].score > 0.7);
});

test("stable and action auto trim strategies prefer different motion ranges", () => {
  const samples = Array.from({ length: 24 }, (_, index) => ({
    time_ms: index * 500,
    luma: 0.5,
    contrast: 0.4,
    motion: index < 12 ? 0.004 : 0.06,
    saturation: 0.1,
  }));
  const stable = rankAutoTrimCandidates(samples, [], 0, 12000, 3000, "stable")[0];
  const action = rankAutoTrimCandidates(samples, [], 0, 12000, 3000, "action")[0];
  assert.ok(stable.start_ms < 6000);
  assert.ok(action.start_ms >= 6000);
});

test("action auto trim reports low confidence when every candidate is static", () => {
  const samples = Array.from({ length: 16 }, (_, index) => ({
    time_ms: index * 500,
    luma: 0.5,
    contrast: 0.4,
    motion: 0,
    saturation: 0.1,
  }));
  const candidate = rankAutoTrimCandidates(samples, [], 0, 8000, 3000, "action")[0];
  assert.ok(candidate.score < 0.55);
});

test("duration recommendations stay positive and preserve the exact target", () => {
  const shots = Array.from({ length: 5 }, (_, index) => analyzedShot(`shot_${index + 1}`, 100));
  const recommended = recommendDurations(shots, 500);
  assert.equal(recommended.reduce((sum, value) => sum + value, 0), 500);
  assert.ok(recommended.every((value) => value > 0));
});

test("editorial actions catch uniform timing without misclassifying speech pauses", () => {
  const shots = Array.from({ length: 5 }, (_, index) => analyzedShot(`shot_${index + 1}`));
  const result = buildEditorialActions(shots, 20000);
  assert.ok(result.actions.some((action) => action.code === "VARY_SHOT_DURATIONS"));
  assert.equal(result.actions.some((action) => action.code === "COMPRESS_DIALOGUE_DYNAMICS"), false);
  assert.equal(shots.reduce((sum, shot) => sum + shot.recommended_duration_ms, 0), 20000);
});

test("missing narration signal remains a critical editorial action", () => {
  const shot = analyzedShot("shot_001", 3000, { audio: { signal_present: false, crest_factor_db: null, silence_ratio: 1 } });
  const result = buildEditorialActions([shot], 3000);
  assert.deepEqual(result.actions.find((action) => action.code === "RESTORE_NARRATION_SIGNAL").shot_ids, ["shot_001"]);
});

test("low-confidence automatic trims remain an editorial review action", () => {
  const shot = analyzedShot("shot_001", 3000, {
    visual: {
      motion_band: "low",
      scene_changes_ms: [],
      auto_trim: { requested: true, applied: true, confidence: 0.42 },
    },
  });
  const result = buildEditorialActions([shot], 3000);
  assert.deepEqual(result.actions.find((action) => action.code === "REVIEW_AUTO_TRIM_SELECTION").shot_ids, ["shot_001"]);
});
