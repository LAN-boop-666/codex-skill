"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildEditorialActions,
  classifyMotion,
  parseAudioMetrics,
  parseMotionMetadata,
  parseSceneTimes,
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
