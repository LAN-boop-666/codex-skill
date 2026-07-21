"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fsp = require("node:fs/promises");
const crypto = require("node:crypto");
const { applyPreviewProxyMarkup, assertGeneratedProjectUnmodified, buildBackgroundMusicFilter, buildEditPlan, buildSoundEffectFilter, ceilFrameMs, compileTimeline, compositionHtml, dialogueFilterChain, indexHtml, previewDimensions, refreshComposeManifest, roundFrameMs, writeComposeManifest } = require("../scripts/compose.js");
const { assertCompatibleNodeRuntime, assertEditorialMature, assertProjectUnmodified, buildDeliveryReport, canonicalProjectContent, changedProjectFiles, hyperframesArgs, hyperframesEnv, isExpectedBlackFade, parseArgs: parseHyperframesArgs, parseFreezeIntervals, parseHyperframesCheckOutput, resolveMediaExecutable, resolvePreviewBrowserGpuMode, strictDeliveryGateFailed } = require("../scripts/hyperframes.js");
const { ComposeError, isImageAsset, normalizeRoughCut, normalizeStyle, resolveInsideRoot, validateProject } = require("../scripts/validate.js");

function shot(id, order, durationMs, overrides = {}) {
  return {
    shot_id: id,
    order,
    narration: `Narration ${order}`,
    declared_duration_ms: durationMs,
    declared_start_ms: null,
    declared_end_ms: null,
    audio_clip: `input/audio/${id}.mp3`,
    audio_absolute: `C:/project/input/audio/${id}.mp3`,
    visual_asset: `input/visual/${id}.mp4`,
    visual_absolute: `C:/project/input/visual/${id}.mp4`,
    visual_fit: "cover",
    loopable: false,
    transition: order === 1 ? "cut" : "fade",
    transition_duration_ms: 300,
    missing: [],
    audio_probe: { duration_s: durationMs / 1000 },
    visual_probe: { duration_s: durationMs / 1000, width: 1080, height: 1920, fps: 30 },
    ...overrides,
  };
}

function report(shots) {
  return {
    settings: {
      width: 1080,
      height: 1920,
      fps: 30,
      audio_sample_rate: 48000,
      timing_policy: "voice",
      missing_asset_policy: "error",
      short_visual_policy: "freeze",
      audio_fade_ms: 30,
      outro_fade_ms: 1000,
    },
    shots,
    warnings: [],
  };
}

test("voice duration extends a planned shot without truncating narration", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 2000, { audio_probe: { duration_s: 2.8 } }),
    shot("shot_002", 2, 2000),
  ]));
  assert.ok(timeline.source_shots[0].effective_duration_ms >= 2760);
  assert.equal(timeline.audio_clips[0].duration_ms, timeline.source_shots[0].effective_duration_ms);
});

test("voice timing preserves narration that exceeds the plan by less than 100ms", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000, { audio_probe: { duration_s: 2.09 } })]));
  assert.equal(timeline.source_shots[0].effective_duration_ms, 2100);
  assert.equal(timeline.audio_clips[0].duration_ms, 2100);
  assert.ok(timeline.audio_clips[0].duration_ms >= 2090);
});

test("an excessive transition is capped to one third of the shorter shot", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 3000),
    shot("shot_002", 2, 1500, { transition_duration_ms: 1200 }),
  ]));
  assert.equal(timeline.visual_segments[1].transition_duration_ms, 500);
  assert.ok(timeline.warnings.some((warning) => warning.code === "TRANSITION_CAPPED"));
});

test("edit plan records editorial decisions and review flags", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 7000, { subtitle_enabled: true, subtitle: "This subtitle is intentionally dense enough to need a review before delivery because it keeps adding too many visible words for one viewer to comfortably read in a single long shot" }),
    shot("shot_002", 2, 1500, { transition: "slide", transition_duration_ms: 1200, sound_effect: "input/audio/pop.mp3", sound_effect_start_ms: 120 }),
  ]));
  timeline.master_audio = { normalized_audio: "assets/audio/master_mix.wav" };
  const plan = buildEditPlan(timeline);
  assert.equal(plan.status, "review");
  assert.equal(plan.maturity_level, "review");
  assert.equal(plan.project.pacing_profile, "balanced");
  assert.equal(plan.audio_decision.master_mix, "assets/audio/master_mix.wav");
  assert.ok(plan.project_review_flags.includes("AUDIO_TEXTURE_REVIEW") === false);
  assert.ok(plan.shot_decisions[0].review_flags.includes("LONG_SHOT_REVIEW"));
  assert.ok(plan.shot_decisions[0].review_flags.includes("SUBTITLE_DENSE_REVIEW"));
  assert.equal(plan.shot_decisions[1].transition_decision.reason, "capped_for_adjacent_shot_length");
  assert.equal(plan.shot_decisions[1].audio_decision.sfx_start_ms, 120);
});

test("narration-only edits require audio texture only when the style opts in", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000)]));
  assert.equal(buildEditPlan(timeline).project_review_flags.includes("AUDIO_TEXTURE_REVIEW"), false);
  timeline.settings.style.audio.require_texture = true;
  assert.equal(buildEditPlan(timeline).project_review_flags.includes("AUDIO_TEXTURE_REVIEW"), true);
});

test("media analysis drives edit-plan actions and maturity flags", () => {
  const timeline = compileTimeline(report(Array.from({ length: 4 }, (_, index) => shot(`shot_${String(index + 1).padStart(3, "0")}`, index + 1, 2000))));
  timeline.media_analysis = {
    analysis_path: "output/report/media_analysis.json",
    project: { average_motion_score: 0.02 },
    shots: timeline.source_shots.map((source, index) => ({
      shot_id: source.shot_id,
      narration_expected: true,
      recommended_duration_ms: index === 0 ? 1800 : 2067,
      subtitle_characters: 12,
      subtitle_characters_per_second: 6,
      visual: { motion_band: "medium", motion_score: 0.02, scene_changes_ms: [] },
      audio: { signal_present: index !== 1, mean_volume_db: -24, peak_volume_db: -4, crest_factor_db: 20, silence_ratio: 0.2 },
    })),
    editorial_actions: [{ code: "VARY_SHOT_DURATIONS", priority: "high", reason: "Uniform durations" }],
  };
  const plan = buildEditPlan(timeline);
  assert.equal(plan.project.media_analysis_path, "output/report/media_analysis.json");
  assert.equal(plan.editorial_actions[0].code, "VARY_SHOT_DURATIONS");
  assert.ok(plan.project_review_flags.includes("UNIFORM_PACING_REVIEW"));
  assert.ok(plan.shot_decisions[1].review_flags.includes("NARRATION_SIGNAL_REVIEW"));
  assert.equal(plan.shot_decisions[0].source_analysis.visual.motion_band, "medium");
  assert.equal(plan.maturity_level, "draft");
});

test("edit plan exposes automatic trim candidates and gates low confidence", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000)]));
  const autoTrim = {
    requested: true,
    applied: true,
    strategy: "balanced",
    selected_in_ms: 3500,
    selected_out_ms: 6000,
    confidence: 0.48,
    candidates: [{ rank: 1, start_ms: 3500, end_ms: 6000, score: 0.48 }],
  };
  timeline.source_shots[0].visual_in_ms = 3500;
  timeline.source_shots[0].visual_out_ms = 6000;
  timeline.media_analysis = {
    shots: [{
      shot_id: "shot_001",
      narration_expected: true,
      recommended_duration_ms: 2000,
      subtitle_characters: 4,
      subtitle_characters_per_second: 2,
      visual: { motion_band: "low", motion_score: 0.01, scene_changes_ms: [], auto_trim: autoTrim },
      audio: { signal_present: true },
    }],
    editorial_actions: [],
  };
  const plan = buildEditPlan(timeline);
  assert.deepEqual(plan.shot_decisions[0].visual_decision.auto_trim, autoTrim);
  assert.ok(plan.shot_decisions[0].review_flags.includes("AUTO_TRIM_LOW_CONFIDENCE_REVIEW"));
  assert.equal(plan.status, "review");
});

test("rough cut null and empty timing values remain unset", () => {
  const roughCut = normalizeRoughCut({
    beat_markers: [null, "", "  ", false, 1.25],
    shots: [{ shot_id: "shot_001", start_time: null, end_time: "  ", beat_marker: false }],
  });
  assert.deepEqual(roughCut.beat_markers_ms, [1250]);
  assert.equal(roughCut.shots[0].start_time_ms, null);
  assert.equal(roughCut.shots[0].end_time_ms, null);
  assert.equal(roughCut.shots[0].beat_marker_ms, null);
});

test("edit plan compares rough cut timing and beat alignment", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 2000),
    shot("shot_002", 2, 2000, { transition: "fade", transition_duration_ms: 300 }),
  ]));
  timeline.rough_cut = {
    path: "input/rough_cut/rough_cut.json",
    notes: "Keep the first beat tight and drop the second shot unless needed.",
    beat_markers_ms: [0, 1000, 2500],
    shots_by_id: {
      shot_002: {
        shot_id: "shot_002",
        keep: false,
        priority: 3,
        note: "rough cut removed this shot",
        transition: "cut",
        start_time_ms: 3000,
        end_time_ms: 3600,
        beat_marker_ms: 2500,
      },
    },
    shots: [],
  };
  const plan = buildEditPlan(timeline);
  const second = plan.shot_decisions[1];
  assert.equal(plan.project.rough_cut_path, "input/rough_cut/rough_cut.json");
  assert.equal(plan.project.beat_marker_count, 3);
  assert.equal(second.rough_cut_decision.keep, false);
  assert.equal(second.rough_cut_decision.drift_ms, -1000);
  assert.equal(second.rough_cut_decision.nearest_beat_distance_ms, 500);
  assert.ok(second.review_flags.includes("ROUGH_CUT_DROP_REVIEW"));
  assert.ok(second.review_flags.includes("ROUGH_CUT_TIMING_DRIFT_REVIEW"));
  assert.ok(second.review_flags.includes("BEAT_ALIGNMENT_REVIEW"));
  assert.ok(plan.editorial_score < 100);
});

test("a short shot merges only its visual segment and keeps its audio clip", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 2000),
    shot("shot_002", 2, 300),
    shot("shot_003", 3, 2000),
  ]));
  assert.equal(timeline.visual_segments.length, 2);
  assert.equal(timeline.audio_clips.length, 3);
  assert.deepEqual(timeline.visual_segments[0].source_shot_ids, ["shot_001", "shot_002"]);
  assert.equal(timeline.source_shots[1].segment_id, "shot_001");
});

test("static validation loads optional rough cut reference", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-rough-cut-"));
  try {
    await Promise.all([
      fsp.mkdir(path.join(root, "input", "audio"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "visual"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "shots"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "rough_cut"), { recursive: true }),
    ]);
    await Promise.all([
      fsp.writeFile(path.join(root, "input", "audio", "shot_001.mp3"), ""),
      fsp.writeFile(path.join(root, "input", "visual", "shot_001.mp4"), ""),
      fsp.writeFile(path.join(root, "input", "rough_cut", "rough_cut.json"), JSON.stringify({
        notes: "Reference cut keeps the opening on beat.",
        beat_markers: [0, 1.5],
        shots: [{ shot_id: "shot_001", start_time: 0, end_time: 1.5, keep: true, priority: 2, note: "opening lock" }],
      })),
      fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify({
        schema_version: "1.0",
        shots: [{ shot_id: "shot_001", order: 1, duration: 1.5, narration: "Opening", audio_clip: "input/audio/shot_001.mp3", visual_asset: "input/visual/shot_001.mp4" }],
      })),
    ]);
    const validation = await validateProject({ root, shotList: "input/shots/shot_list.json", output: "output", mode: "strict", timingPolicy: "voice", shortVisualPolicy: "freeze", skipProbe: true });
    assert.equal(validation.status, "success");
    assert.equal(validation.rough_cut.path, "input/rough_cut/rough_cut.json");
    assert.equal(validation.rough_cut.profile.beat_markers_ms[1], 1500);
    const plan = buildEditPlan(compileTimeline(validation));
    assert.equal(plan.shot_decisions[0].rough_cut_decision.note, "opening lock");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("auto trim inputs are strict and explicit source ranges take precedence", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-auto-trim-"));
  try {
    await Promise.all([
      fsp.mkdir(path.join(root, "input", "audio"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "visual"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "shots"), { recursive: true }),
    ]);
    await Promise.all([
      fsp.writeFile(path.join(root, "input", "audio", "shot_001.mp3"), ""),
      fsp.writeFile(path.join(root, "input", "visual", "shot_001.mp4"), ""),
    ]);
    const shotListPath = path.join(root, "input", "shots", "shot_list.json");
    const baseShot = { shot_id: "shot_001", order: 1, duration: 3, audio_clip: "input/audio/shot_001.mp3", visual_asset: "input/visual/shot_001.mp4" };
    await fsp.writeFile(shotListPath, JSON.stringify({ shots: [{ ...baseShot, auto_trim: true, auto_trim_strategy: "action", auto_trim_search_in: 1, auto_trim_search_out: 8 }] }));
    const options = { root, shotList: "input/shots/shot_list.json", output: "output", mode: "strict", timingPolicy: "voice", shortVisualPolicy: "freeze", skipProbe: true };
    const valid = await validateProject(options);
    assert.equal(valid.status, "success");
    assert.equal(valid.shots[0].auto_trim_enabled, true);
    assert.equal(valid.shots[0].auto_trim_strategy, "action");
    assert.equal(valid.shots[0].auto_trim_search_in_ms, 1000);
    assert.equal(valid.shots[0].auto_trim_search_out_ms, 8000);

    await fsp.writeFile(shotListPath, JSON.stringify({ shots: [{ ...baseShot, auto_trim: true, visual_in: 2 }] }));
    const manual = await validateProject(options);
    assert.equal(manual.status, "success");
    assert.equal(manual.shots[0].auto_trim_enabled, false);
    assert.ok(manual.warnings.some((warning) => warning.code === "AUTO_TRIM_SKIPPED_MANUAL_RANGE"));

    await fsp.writeFile(shotListPath, JSON.stringify({ shots: [{ ...baseShot, auto_trim: "yes", auto_trim_strategy: "fast", auto_trim_search_in: 5, auto_trim_search_out: 4 }] }));
    const invalid = await validateProject(options);
    assert.equal(invalid.status, "failed");
    assert.ok(invalid.errors.some((error) => error.code === "INVALID_AUTO_TRIM"));
    assert.ok(invalid.errors.some((error) => error.code === "INVALID_AUTO_TRIM_RANGE"));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("frame quantization stays within one frame", () => {
  const value = roundFrameMs(1234, 30);
  assert.ok(Math.abs(value.milliseconds - 1234) <= 34);
  assert.equal(value.frames, 37);
});

test("duration quantization rounds upward to preserve minimum timing", () => {
  assert.deepEqual(ceilFrameMs(2001, 30), { frames: 61, milliseconds: 2033 });
});

test("portrait preview proxies reduce pixels by 75 percent", () => {
  assert.deepEqual(previewDimensions(1080, 1920, 960), { width: 540, height: 960, scale: 0.5 });
});

test("still image assets are not treated as short videos", () => {
  assert.equal(isImageAsset("input/visual/shot_004.jpg"), true);
  assert.equal(isImageAsset("input/visual/shot_004.mp4"), false);
});

test("style profiles clamp unsafe values and preserve valid presentation choices", () => {
  const style = normalizeStyle({ visual: { saturation: 9 }, subtitle: { color: "#f0f0f0", font_family: "Noto Sans CJK SC" }, title: { accent_color: "#ffcc00", title_size_ratio: 0.2 }, audio: { target_lufs: -16, require_texture: true, dialogue_profile: "clean", bgm_fade_in_ms: 12000, bgm_fade_out_ms: 900, sfx_fade_ms: 15, ducking_threshold: 0, ducking_ratio: 30, ducking_attack_ms: 0, ducking_release_ms: 4000 } });
  assert.equal(style.visual.saturation, 3);
  assert.equal(style.subtitle.color, "#f0f0f0");
  assert.equal(style.subtitle.font_family, "Noto Sans CJK SC");
  assert.equal(style.title.accent_color, "#ffcc00");
  assert.equal(style.title.title_size_ratio, 0.1);
  assert.equal(style.audio.target_lufs, -16);
  assert.equal(style.audio.require_texture, true);
  assert.equal(style.audio.dialogue_profile, "clean");
  assert.equal(style.audio.bgm_fade_in_ms, 10000);
  assert.equal(style.audio.bgm_fade_out_ms, 900);
  assert.equal(style.audio.sfx_fade_ms, 15);
  assert.equal(style.audio.ducking_threshold, 0.001);
  assert.equal(style.audio.ducking_ratio, 20);
  assert.equal(style.audio.ducking_attack_ms, 1);
  assert.equal(style.audio.ducking_release_ms, 3000);
  assert.equal(normalizeStyle({ audio: { dialogue_profile: "extreme" } }).audio.dialogue_profile, "none");
});

test("audio v2 profiles produce bounded FFmpeg filter chains", () => {
  assert.deepEqual(dialogueFilterChain({ dialogue_profile: "none" }), []);
  assert.deepEqual(dialogueFilterChain({ dialogue_profile: "natural" }), [
    "highpass=f=65",
    "lowpass=f=17000",
    "acompressor=threshold=0.125:ratio=2:attack=20:release=220:makeup=1.05:knee=3",
  ]);
  const clean = dialogueFilterChain({ dialogue_profile: "clean" });
  assert.ok(clean.some((filter) => filter.startsWith("afftdn=")));
  assert.ok(clean.some((filter) => filter.startsWith("deesser=")));
  assert.ok(clean.some((filter) => filter.startsWith("acompressor=")));

  const settings = {
    audio_sample_rate: 48000,
    style: { audio: normalizeStyle({ audio: { bgm_volume: 0.12, bgm_fade_in_ms: 500, bgm_fade_out_ms: 1200, sfx_fade_ms: 15 } }).audio },
  };
  const bgm = buildBackgroundMusicFilter(2, "10.000", settings);
  assert.match(bgm, /^\[2:a\]aresample=48000/);
  assert.match(bgm, /volume=0\.12/);
  assert.match(bgm, /afade=t=in:st=0:d=0\.500/);
  assert.match(bgm, /afade=t=out:st=8\.800:d=1\.200/);
  assert.match(bgm, /asetpts=PTS-STARTPTS\[bgm\]$/);
  assert.doesNotMatch(bgm, /,\[bgm\]/);

  const sfx = buildSoundEffectFilter(3, { duration_ms: 500, volume: 0.4, start_ms: 1200 }, settings, "sfx0");
  assert.match(sfx, /^\[3:a\]aresample=48000/);
  assert.match(sfx, /afade=t=in:st=0:d=0\.015/);
  assert.match(sfx, /afade=t=out:st=0\.485:d=0\.015/);
  assert.match(sfx, /adelay=1200:all=1\[sfx0\]$/);
});

test("generated index keeps media in the root and out of shot sub-compositions", () => {
  const timeline = compileTimeline(report([
    shot("shot_001", 1, 2000),
    shot("shot_002", 2, 2000),
  ]));
  for (const segment of timeline.visual_segments) segment.normalized_visual = `assets/video/${segment.segment_id}.mp4`;
  for (const segment of timeline.visual_segments) segment.preview_visual = `assets/proxy/video/${segment.segment_id}.mp4`;
  for (const clip of timeline.audio_clips) clip.normalized_audio = `assets/audio/${clip.shot_id}.wav`;
  timeline.source_shots[0].subtitle = "Subtitle <safe>";
  timeline.source_shots[0].subtitle_enabled = true;
  const html = indexHtml(timeline);
  const rootStart = html.indexOf('<div id="root"');
  const rootEnd = html.indexOf("</body>", rootStart);
  assert.ok(rootStart >= 0 && rootEnd > rootStart);
  const rootBody = html.slice(rootStart, rootEnd);
  assert.equal((rootBody.match(/<video /g) || []).length, 2);
  assert.equal((rootBody.match(/<audio /g) || []).length, 2);
  assert.match(rootBody, /id="host-shot_001-overlay"[^>]*data-no-timeline/);
  assert.doesNotMatch(rootBody, /animation-delay:2s|--hf-entry-delay:2s/);
  assert.match(rootBody, /--hf-entry-delay:0s/);
  assert.match(rootBody, /--hf-outro-delay:1s/);
  assert.doesNotMatch(rootBody, /Subtitle &lt;safe&gt;|data-track-index="500"|hf-subtitle|@font-face/);
  const shotHtml = compositionHtml(timeline.visual_segments[0], timeline);
  assert.match(shotHtml, /Subtitle &lt;safe&gt;/);
  assert.equal((shotHtml.match(/data-track-index="500"/g) || []).length, 1);
  assert.match(shotHtml, /\.hf-subtitle \{[^}]+left: 0;[^}]+right: 0;[^}]+width: 100%;[^}]+padding: 0 \d+px/);
  assert.doesNotMatch(shotHtml, /translateX\(-50%\)/);
  assert.match(shotHtml, /@font-face \{ font-family: "Microsoft YaHei"; src: local\("Microsoft YaHei"\); \}/);
  assert.doesNotMatch(shotHtml, /@font-face[^}]+sans-serif/);
  assert.doesNotMatch(html, /pointer-events:\s*none/);
  assert.ok(!html.includes("<template>"));
  assert.match(html, /src="assets\/video\/shot_001\.mp4" data-master-src="assets\/video\/shot_001\.mp4" data-preview-src="assets\/proxy\/video\/shot_001\.mp4"/);
  assert.match(html, /data-hf-proxy-switch/);
  assert.match(html, /\/api\\\/projects\\\/\[\^\/\]\+\\\/preview/);
  assert.match(html, /preload="metadata" muted playsinline disablepictureinpicture/);
});

test("proxy markup preserves existing Studio ids and remains idempotent", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000)]));
  timeline.visual_segments[0].normalized_visual = "assets/video/shot_001.mp4";
  timeline.visual_segments[0].preview_visual = "assets/proxy/video/shot_001.mp4";
  const source = '<html><body><video data-hf-id="hf-keep" id="video-shot_001" src="assets/video/shot_001.mp4"></video><div id="manual">keep</div></body></html>';
  const once = applyPreviewProxyMarkup(source, timeline);
  const twice = applyPreviewProxyMarkup(once, timeline);
  assert.equal(twice, once);
  assert.match(once, /data-hf-id="hf-keep"/);
  assert.match(once, /id="manual">keep/);
  assert.match(once, /src="assets\/video\/shot_001\.mp4"/);
  assert.match(once, /data-master-src="assets\/video\/shot_001\.mp4"/);
  assert.match(once, /data-preview-src="assets\/proxy\/video\/shot_001\.mp4"/);
});

test("generated index omits subtitle CSS when no editable subtitle exists", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000, { subtitle_enabled: false })]));
  timeline.visual_segments[0].normalized_visual = "assets/video/shot_001.mp4";
  timeline.audio_clips[0].normalized_audio = "assets/audio/shot_001.wav";
  const html = indexHtml(timeline);
  assert.doesNotMatch(html, /hf-subtitle|@font-face|font-family/);
});

test("editable title overlays render independently from subtitles", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2400, {
    subtitle_enabled: false,
    overlay_kicker: "CHAPTER 01",
    overlay_title: "Build <the future>",
    overlay_position: "top_left",
    overlay_start_ms: 200,
    overlay_duration_ms: 1600,
  })]));
  const html = compositionHtml(timeline.visual_segments[0], timeline);
  const plan = buildEditPlan(timeline);
  assert.match(html, /id="title-shot_001"/);
  assert.match(html, /CHAPTER 01/);
  assert.match(html, /Build &lt;the future&gt;/);
  assert.match(html, /data-start="0\.200" data-duration="1\.600" data-track-index="460"/);
  assert.match(html, /\.hf-title-overlay/);
  assert.doesNotMatch(html, /\.hf-subtitle/);
  assert.equal(plan.shot_decisions[0].title_decision.enabled, true);
  assert.equal(plan.shot_decisions[0].title_decision.position, "top_left");
});

test("edit plans flag title text repeated in subtitles", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2400, {
    subtitle_enabled: true,
    subtitle: "向未知出发，寻找答案。",
    overlay_title: "向未知出发",
    overlay_kicker: "CHAPTER 01",
    overlay_position: "top_left",
    overlay_start_ms: 0,
    overlay_duration_ms: 1200,
  })]));
  const plan = buildEditPlan(timeline);
  assert.ok(plan.shot_decisions[0].review_flags.includes("TITLE_SUBTITLE_REPETITION_REVIEW"));
  assert.equal(plan.shot_decisions[0].title_decision.repeats_subtitle, true);
  assert.equal(plan.status, "review");
});

test("preview signatures ignore HyperFrames-generated element ids", () => {
  const before = '<video id="shot" src="shot.mp4" muted playsinline></video>\n';
  const after = '<video data-hf-id="hf-ab12" id="shot" src="shot.mp4" muted="" playsinline=""></video>\r\n';
  assert.equal(canonicalProjectContent("index.html", before), canonicalProjectContent("index.html", after));
  assert.notEqual(canonicalProjectContent("index.html", before), canonicalProjectContent("index.html", after.replace("shot.mp4", "changed.mp4")));
});

test("freeze detection accepts FFmpeg's duration-before-end event order", () => {
  const output = [
    "lavfi.freezedetect.freeze_start: 1.5",
    "lavfi.freezedetect.freeze_duration: 2.25",
    "lavfi.freezedetect.freeze_end: 3.75",
  ].join("\n");
  assert.deepEqual(parseFreezeIntervals(output), [{ start_s: 1.5, end_s: 3.75, duration_s: 2.25 }]);
});

test("render options bind format, extension, quality, bitrate, and CPU mode", () => {
  const root = path.resolve("test-project");
  const options = parseHyperframesArgs(["render", "--root", root, "--format", "webm", "--quality", "standard", "--encoder", "libx264", "--require-mature"]);
  assert.equal(options.outputFile, path.join("output", "preview", "preview_draft.webm"));
  assert.equal(options.requireMature, true);
  const args = hyperframesArgs("render", { ...options, useGpu: false }, path.join(root, options.outputFile));
  assert.deepEqual(args.slice(args.indexOf("--format"), args.indexOf("--format") + 2), ["--format", "webm"]);
  assert.deepEqual(args.slice(args.indexOf("--video-bitrate"), args.indexOf("--video-bitrate") + 2), ["--video-bitrate", "5M"]);
  assert.equal(args.includes("--gpu"), false);
});

test("render options reject mismatched formats and output traversal", () => {
  assert.throws(() => parseHyperframesArgs(["render", "--format", "webm", "--output-file", "output/preview/video.mp4"]), /extension must be \.webm/);
  assert.throws(() => parseHyperframesArgs(["render", "--output-file", "../outside.mp4"]), (error) => error instanceof ComposeError && error.code === "PATH_OUTSIDE_ROOT");
  assert.throws(() => parseHyperframesArgs(["render", "--output-file", "other/video.mp4"]), (error) => error instanceof ComposeError && error.code === "OUTPUT_OUTSIDE_ROOT");
  assert.throws(() => parseHyperframesArgs(["render", "--format", "webm", "--encoder", "h264_nvenc"]), /only valid with --format mp4/);
  assert.throws(() => parseHyperframesArgs(["preview", "--port", "70000"]), /--port must be an integer/);
  assert.throws(() => parseHyperframesArgs(["preview", "--require-mature"]), /only valid with render or all/);
  assert.throws(() => parseHyperframesArgs(["watch-exports"]), /requires --preview-pid/);
  assert.equal(parseHyperframesArgs(["preview", "--foreground"]).foreground, true);
});

test("delivery report combines editorial maturity and technical QC", () => {
  const maturePlan = {
    status: "ready",
    maturity_level: "mature",
    editorial_score: 100,
    review_summary: { mature_enough_for_final_review: true, unique_flags: [] },
  };
  const reviewPlan = {
    status: "review",
    maturity_level: "review",
    editorial_score: 84,
    review_summary: { mature_enough_for_final_review: false, unique_flags: ["BEAT_ALIGNMENT_REVIEW"] },
  };
  const passedQc = { status: "passed", findings: [] };
  const warningQc = { status: "warning", findings: [{ code: "SILENCE_DETECTED", severity: "warning" }] };
  const failedQc = { status: "failed", findings: [{ code: "OUTPUT_AUDIO_MISSING", severity: "error" }] };
  const rendered = { output_path: "output/final.mp4", format: "mp4", width: 1080, height: 1920, duration_s: 12, actual_encoder: "libx264" };

  const ready = buildDeliveryReport(maturePlan, passedQc, rendered, { requireMature: true });
  assert.equal(ready.status, "ready");
  assert.equal(ready.final_delivery_ready, true);
  assert.equal(ready.export.encoder, "libx264");

  const review = buildDeliveryReport(reviewPlan, warningQc, rendered, {});
  assert.equal(review.status, "review");
  assert.deepEqual(review.review_reasons, ["EDITORIAL_REVIEW_REQUIRED", "TECHNICAL_QC_WARNING"]);
  assert.equal(strictDeliveryGateFailed({ requireMature: true }, review), true);
  assert.equal(strictDeliveryGateFailed({ requireMature: false }, review), false);

  const blocked = buildDeliveryReport(maturePlan, failedQc, rendered, {});
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.final_delivery_ready, false);

  const stale = buildDeliveryReport(maturePlan, passedQc, rendered, { editorialPlanStale: true, editorialChangedFiles: ["index.html"] });
  assert.equal(stale.status, "review");
  assert.equal(stale.final_delivery_ready, false);
  assert.deepEqual(stale.review_reasons, ["EDITORIAL_PLAN_STALE"]);
  assert.deepEqual(stale.editorial.changed_files, ["index.html"]);
});

test("strict editorial gate rejects unresolved review flags", () => {
  assert.doesNotThrow(() => assertEditorialMature({ review_summary: { mature_enough_for_final_review: true, unique_flags: [] } }));
  assert.throws(
    () => assertEditorialMature({ maturity_level: "review", editorial_score: 82, review_summary: { mature_enough_for_final_review: false, unique_flags: ["LONG_SHOT_REVIEW"] } }),
    (error) => error instanceof ComposeError && error.code === "EDITORIAL_GATE_FAILED" && error.details.review_flags[0] === "LONG_SHOT_REVIEW",
  );
  assert.throws(
    () => assertEditorialMature({ review_summary: { mature_enough_for_final_review: true, unique_flags: [] } }, { editorialPlanStale: true, editorialChangedFiles: ["index.html"] }),
    (error) => error instanceof ComposeError && error.code === "EDITORIAL_PLAN_STALE" && error.details.changed_files[0] === "index.html",
  );
});

test("rendering rejects unsupported Node runtimes with an actionable error", () => {
  assert.doesNotThrow(() => assertCompatibleNodeRuntime("render", "22.16.0", {}));
  assert.doesNotThrow(() => assertCompatibleNodeRuntime("check", "24.1.0", {}));
  assert.doesNotThrow(() => assertCompatibleNodeRuntime("render", "24.1.0", { VIDEO_EDITING_ALLOW_UNSUPPORTED_NODE: "1" }));
  assert.throws(
    () => assertCompatibleNodeRuntime("render", "24.1.0", {}),
    (error) => error instanceof ComposeError && error.code === "NODE_RUNTIME_UNSUPPORTED" && error.details.supported_runtime === "Node 22",
  );
});

test("HyperFrames discovers workspace FFmpeg tools for Studio export", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-tools-"));
  const previousFfmpeg = process.env.HYPERFRAMES_FFMPEG_PATH;
  const previousFfprobe = process.env.HYPERFRAMES_FFPROBE_PATH;
  try {
    delete process.env.HYPERFRAMES_FFMPEG_PATH;
    delete process.env.HYPERFRAMES_FFPROBE_PATH;
    const binaryDirectory = path.join(root, ".tools", "ffmpeg", "ffmpeg-test", "bin");
    await fsp.mkdir(binaryDirectory, { recursive: true });
    const extension = process.platform === "win32" ? ".exe" : "";
    const ffmpeg = path.join(binaryDirectory, `ffmpeg${extension}`);
    const ffprobe = path.join(binaryDirectory, `ffprobe${extension}`);
    await Promise.all([fsp.writeFile(ffmpeg, "fixture"), fsp.writeFile(ffprobe, "fixture")]);
    const options = { root, output: "output" };
    assert.equal(resolveMediaExecutable(root, "ffmpeg"), ffmpeg);
    assert.equal(resolveMediaExecutable(root, "ffprobe"), ffprobe);
    const env = hyperframesEnv(options);
    assert.equal(env.HYPERFRAMES_FFMPEG_PATH, ffmpeg);
    assert.equal(env.HYPERFRAMES_FFPROBE_PATH, ffprobe);
    assert.equal(env.PATH.split(path.delimiter)[0], binaryDirectory);
    assert.equal(env.PRODUCER_LOW_MEMORY_MODE, "true");
    assert.equal(env.PRODUCER_MAX_CONCURRENT_RENDERS, "1");
  } finally {
    if (previousFfmpeg === undefined) delete process.env.HYPERFRAMES_FFMPEG_PATH;
    else process.env.HYPERFRAMES_FFMPEG_PATH = previousFfmpeg;
    if (previousFfprobe === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
    else process.env.HYPERFRAMES_FFPROBE_PATH = previousFfprobe;
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("Studio preview prefers Windows hardware graphics and respects overrides", () => {
  assert.equal(resolvePreviewBrowserGpuMode({}, "win32", "C:\\Browser\\browser.exe"), "hardware");
  assert.equal(resolvePreviewBrowserGpuMode({}, "linux", "/usr/bin/chrome"), "auto");
  assert.equal(resolvePreviewBrowserGpuMode({ VIDEO_EDITING_PREVIEW_GPU_MODE: "software" }, "win32", "C:\\Browser\\browser.exe"), "software");
});

test("HyperFrames check warnings are preserved in the structured result", () => {
  const result = parseHyperframesCheckOutput(JSON.stringify({
    ok: true,
    lint: { errorCount: 0, warningCount: 1, findings: [{ code: "timeline_track_too_dense", severity: "warning", message: "Track is dense", fixHint: "Split it" }] },
    runtime: { errorCount: 0, warningCount: 0, findings: [] },
    layout: { errorCount: 0, warningCount: 0, findings: [] },
    motion: { errorCount: 0, warningCount: 0, findings: [] },
    contrast: { errorCount: 0, warningCount: 0, findings: [] },
  }));
  assert.equal(result.status, "warning");
  assert.equal(result.warning_list.length, 1);
  assert.equal(result.warning_list[0].section, "lint");
  assert.equal(result.warning_list[0].fix_hint, "Split it");
});

test("HyperFrames normalization can refresh the generated baseline without hiding later manual edits", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-manifest-"));
  try {
    const indexPath = path.join(root, "index.html");
    await fsp.writeFile(indexPath, "<!doctype html>\n<body><div></div></body>\n", "utf8");
    await writeComposeManifest(root, [indexPath]);
    await fsp.writeFile(indexPath, "<!DOCTYPE html>\n<html><body><div data-hf-id=\"hf-test\"></div></body></html>\n", "utf8");
    assert.deepEqual(await changedProjectFiles(root), ["index.html"]);
    await refreshComposeManifest(root);
    assert.deepEqual(await changedProjectFiles(root), []);
    await fsp.appendFile(indexPath, "<!-- manual edit -->\n", "utf8");
    assert.deepEqual(await changedProjectFiles(root), ["index.html"]);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("black-frame QC ignores only bounded edge fades", () => {
  assert.equal(isExpectedBlackFade({ start_s: 0, end_s: 0.5 }, 10, 1000), true);
  assert.equal(isExpectedBlackFade({ start_s: 9, end_s: 10 }, 10, 1000), true);
  assert.equal(isExpectedBlackFade({ start_s: 0, end_s: 10 }, 10, 1000), false);
  assert.equal(isExpectedBlackFade({ start_s: 0, end_s: 2 }, 10, 1000), false);
});

test("manual project edits require skip-compose or force", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-edits-"));
  try {
    const projectRoot = path.join(root, "output", "project");
    await fsp.mkdir(projectRoot, { recursive: true });
    const indexPath = path.join(projectRoot, "index.html");
    const source = "<html><body>generated</body></html>";
    await fsp.writeFile(indexPath, source, "utf8");
    await fsp.writeFile(path.join(projectRoot, ".compose-manifest.json"), JSON.stringify({ files: { "index.html": crypto.createHash("sha256").update(source).digest("hex") } }), "utf8");
    const options = parseHyperframesArgs(["render", "--root", root]);
    await assertProjectUnmodified(options);
    await fsp.appendFile(indexPath, "<!-- studio edit -->", "utf8");
    await assert.rejects(() => assertProjectUnmodified(options), (error) => error instanceof ComposeError && error.code === "PROJECT_HAS_MANUAL_EDITS");
    await assert.rejects(() => assertGeneratedProjectUnmodified(options), (error) => error instanceof ComposeError && error.code === "PROJECT_HAS_MANUAL_EDITS");
    await assertProjectUnmodified({ ...options, skipCompose: true });
    await assertProjectUnmodified({ ...options, force: true });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("slide transition uses a restrained offset and fades in", async () => {
  const css = await fsp.readFile(path.resolve(__dirname, "..", "assets", "default_transition.css"), "utf8");
  assert.match(css, /hf-slide-in[\s\S]*from \{ opacity: 0; transform: translate3d\(8%, 0, 0\); \}/);
  assert.doesNotMatch(css, /translate3d\(100%/);
});

test("a generated master mix replaces individual narration elements", () => {
  const timeline = compileTimeline(report([shot("shot_001", 1, 2000), shot("shot_002", 2, 2000)]));
  for (const segment of timeline.visual_segments) segment.normalized_visual = `assets/video/${segment.segment_id}.mp4`;
  timeline.master_audio = { normalized_audio: "assets/audio/master_mix.wav", duration_ms: 4000 };
  const html = indexHtml(timeline);
  assert.equal((html.match(/<audio /g) || []).length, 1);
  assert.match(html, /id="audio-master"/);
});

test("path resolution rejects traversal outside the project", () => {
  assert.throws(() => resolveInsideRoot("C:/project", "../secret.mp4", "asset"), (error) => error instanceof ComposeError && error.code === "PATH_OUTSIDE_ROOT");
});

test("static validation accepts a complete direct project without ffprobe", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-compose-test-"));
  try {
    await fsp.mkdir(path.join(root, "input", "shots"), { recursive: true });
    await fsp.mkdir(path.join(root, "input", "audio"), { recursive: true });
    await fsp.mkdir(path.join(root, "input", "visual"), { recursive: true });
    const shots = [{
      shot_id: "shot_001",
      order: 1,
      duration: 2,
      start_time: 0,
      end_time: 2,
      narration: "Test",
      audio_clip: "input/audio/shot_001.mp3",
      visual_asset: "input/visual/shot_001.mp4",
      visual_in: 0.25,
      visual_out: 1.75,
      overlay_kicker: "TEST",
      overlay_title: "Editable title",
      overlay_start: 0.1,
      overlay_duration: 1.2,
      transition: "none",
    }];
    await Promise.all([
      fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify(shots)),
      fsp.writeFile(path.join(root, "input", "audio", "shot_001.mp3"), "fixture"),
      fsp.writeFile(path.join(root, "input", "visual", "shot_001.mp4"), "fixture"),
    ]);
    const options = {
      root,
      shotList: "input/shots/shot_list.json",
      output: "output",
      mode: "strict",
      timingPolicy: "voice",
      shortVisualPolicy: "freeze",
      width: undefined,
      height: undefined,
      fps: undefined,
      skipProbe: true,
    };
    const validation = await validateProject(options);
    assert.equal(validation.status, "success");
    assert.equal(validation.shots.length, 1);
    assert.equal(validation.shots[0].visual_in_ms, 250);
    assert.equal(validation.shots[0].visual_out_ms, 1750);
    assert.equal(validation.shots[0].overlay_title, "Editable title");
    shots[0].visual_in = "not-a-number";
    shots[0].overlay_position = "bottom_right";
    await fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify(shots));
    const invalid = await validateProject(options);
    assert.ok(invalid.errors.some((error) => error.code === "INVALID_VISUAL_TRIM"));
    assert.ok(invalid.errors.some((error) => error.code === "INVALID_OVERLAY_POSITION"));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
