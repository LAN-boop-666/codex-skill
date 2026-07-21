"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fsp = require("node:fs/promises");
const { spawnSync } = require("node:child_process");

const enabled = process.env.RUN_VIDEO_INTEGRATION === "1";
const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const ffprobeAvailable = spawnSync("ffprobe", ["-version"], { windowsHide: true }).status === 0;

function run(command, args, cwd, timeout = 180000) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout });
  if (result.status !== 0) throw new Error(`${command} failed: ${(result.stderr || result.stdout || "").slice(-2000)}`);
  return result.stdout.trim();
}

function runResult(command, args, cwd, timeout = 180000) {
  return spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout });
}

function sampleRgb(filePath, time, cwd) {
  const result = spawnSync("ffmpeg", ["-v", "error", "-ss", String(time), "-i", filePath, "-vf", "scale=1:1", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { cwd, encoding: null, windowsHide: true, timeout: 30000 });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.length < 3) throw new Error(`Could not sample RGB from ${filePath}`);
  return [...result.stdout.subarray(0, 3)];
}

async function waitFor(predicate, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Condition was not met within ${timeoutMs}ms`);
}

async function waitForStudioOutcome(root, jobId, timeoutMs = 90000) {
  const resultPath = path.join(root, "output", "report", "studio_export_result.json");
  const metadataPath = path.join(root, "output", "project", "renders", `${jobId}.meta.json`);
  return waitFor(async () => {
    try {
      const parsed = JSON.parse(await fsp.readFile(resultPath, "utf8"));
      if (parsed.source_path?.includes(jobId)) return { result: parsed, failed: false };
    } catch {}
    try {
      const metadata = JSON.parse(await fsp.readFile(metadataPath, "utf8"));
      if (metadata.status === "failed") return { result: null, failed: true };
    } catch {}
    return null;
  }, timeoutMs);
}

test("three-shot HyperFrames preview and render pipeline", { skip: !enabled || !ffmpegAvailable || !ffprobeAvailable, timeout: 600000 }, async () => {
  const skillRoot = path.resolve(__dirname, "..");
  const runsRoot = path.join(skillRoot, "tests", ".runs");
  await fsp.mkdir(runsRoot, { recursive: true });
  const root = await fsp.mkdtemp(path.join(runsRoot, "video-compose-integration-"));
  let passed = false;
  try {
    await Promise.all([
      fsp.mkdir(path.join(root, "input", "shots"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "audio"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "visual"), { recursive: true }),
      fsp.mkdir(path.join(root, "input", "style"), { recursive: true }),
    ]);
    const colors = ["red", "green", "blue"];
    const transitions = ["none", "fade", "slide"];
    const shots = [];
    let cursor = 0;
    for (let index = 0; index < 3; index += 1) {
      const shotId = `shot_${String(index + 1).padStart(3, "0")}`;
      const duration = 1.2 + index * 0.1;
      const sourceDuration = duration + (index === 0 ? 0.5 : 0);
      run("ffmpeg", ["-y", "-f", "lavfi", "-i", `color=c=${colors[index]}:s=360x640:r=30:d=${sourceDuration}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(root, "input", "visual", `${shotId}.mp4`)], root);
      run("ffmpeg", ["-y", "-f", "lavfi", "-i", `sine=frequency=${440 + index * 110}:sample_rate=44100:duration=${duration}`, "-c:a", "libmp3lame", "-b:a", "128k", path.join(root, "input", "audio", `${shotId}.mp3`)], root);
      shots.push({ shot_id: shotId, order: index + 1, duration, start_time: cursor, end_time: cursor + duration, narration: `Test shot ${index + 1}`, subtitle: `Caption ${index + 1}`, audio_clip: `input/audio/${shotId}.mp3`, visual_asset: `input/visual/${shotId}.mp4`, transition: transitions[index], transition_duration: 0.3, ...(index === 0 ? { visual_in: 0.2, visual_out: 0.2 + duration, overlay_kicker: "TEST", overlay_title: "Trimmed source", overlay_duration: 0.8 } : {}), ...(index === 1 ? { sound_effect: "input/audio/shot_002_sfx.mp3", sound_effect_volume: 0.35 } : {}) });
      cursor += duration;
    }
    run("ffmpeg", ["-y", "-f", "lavfi", "-i", `sine=frequency=180:sample_rate=44100:duration=${cursor}`, "-c:a", "libmp3lame", "-b:a", "128k", path.join(root, "input", "audio", "bgm.mp3")], root);
    run("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=1200:sample_rate=44100:duration=0.25", "-c:a", "libmp3lame", "-b:a", "128k", path.join(root, "input", "audio", "shot_002_sfx.mp3")], root);
    await Promise.all([
      fsp.writeFile(path.join(root, "input", "style", "style_profile.json"), JSON.stringify({ visual: { saturation: 0.9, contrast: 1.05 }, subtitle: { font_family: "Arial", color: "#FFFFFF" }, audio: { bgm: "input/audio/bgm.mp3", bgm_volume: 0.08, bgm_fade_in_ms: 250, bgm_fade_out_ms: 400, sfx_fade_ms: 15, dialogue_profile: "clean", ducking_threshold: 0.025, ducking_ratio: 6, ducking_attack_ms: 15, ducking_release_ms: 300, target_lufs: -16 } }, null, 2)),
      fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify({ schema_version: "1.0", settings: { width: 360, height: 640, fps: 30, preview: { enabled: true, max_dimension: 320, fps: 24 }, style_profile: "input/style/style_profile.json" }, shots }, null, 2)),
    ]);

    const renderOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--encoder", "libx264", "--json"], root, 600000);
    const renderResult = JSON.parse(renderOutput);
    assert.equal(renderResult.status, "success");
    assert.equal(renderResult.warning_list.some((warning) => warning.code === "clip_media_fit"), false);
    assert.equal(renderResult.output_format, "mp4");
    assert.match(renderResult.details.rendered.actual_encoder, /libx264/i);
    assert.ok(renderResult.output_path);
    assert.ok(renderResult.qc_report_path);
    assert.ok(renderResult.delivery_report_path);
    assert.equal(renderResult.analysis_path, "output/report/media_analysis.json");
    assert.notEqual(renderResult.details.delivery.status, "blocked");
    assert.notEqual(renderResult.details.rendered.qc.status, "failed");
    assert.equal(renderResult.warning_list.some((warning) => warning.code === "BLACK_FRAME_DETECTED"), false);
    assert.equal(await fsp.stat(path.join(root, "output", "report", "qc_report.json")).then(() => true), true);
    assert.equal(await fsp.stat(path.join(root, "output", "report", "delivery_report.json")).then(() => true), true);
    assert.equal(await fsp.stat(path.join(root, "output", "report", "media_analysis.json")).then(() => true), true);
    const generatedHtml = await fsp.readFile(path.join(root, "output", "project", "index.html"), "utf8");
    assert.match(generatedHtml, /id="audio-master"/);
    assert.doesNotMatch(generatedHtml, /Caption 1|data-track-index="500"/);
    const firstShotHtml = await fsp.readFile(path.join(root, "output", "project", "compositions", "shot_001.html"), "utf8");
    assert.match(firstShotHtml, /Caption 1/);
    assert.match(firstShotHtml, /data-track-index="500"/);
    assert.match(firstShotHtml, /id="title-shot_001"/);
    assert.match(firstShotHtml, /Trimmed source/);
    assert.match(generatedHtml, /src="assets\/video\/shot_001\.mp4"/);
    assert.match(generatedHtml, /data-preview-src="assets\/proxy\/video\/shot_001\.[a-f0-9]{12}\.mp4"/);
    assert.match(generatedHtml, /data-master-src="assets\/video\/shot_001\.mp4"/);
    assert.equal((await fsp.readdir(path.join(root, "output", "project", "assets", "proxy", "video"))).some((name) => /^shot_001\.[a-f0-9]{12}\.mp4$/.test(name)), true);
    const proxyReport = JSON.parse(await fsp.readFile(path.join(root, "output", "report", "preview_proxy_report.json"), "utf8"));
    assert.equal(proxyReport.preview.max_dimension, 360);
    assert.equal(proxyReport.preview.fps, 24);
    assert.equal(proxyReport.file_count, 3);
    const editPlan = JSON.parse(await fsp.readFile(path.join(root, "output", "project", "edit_plan.json"), "utf8"));
    assert.equal(editPlan.project.source_shot_count, 3);
    assert.equal(editPlan.audio_decision.background_music, "input/audio/bgm.mp3");
    assert.equal(editPlan.audio_decision.dialogue_profile, "clean");
    assert.equal(editPlan.audio_decision.background_music_fade_in_ms, 250);
    assert.equal(editPlan.audio_decision.ducking, true);
    assert.equal(editPlan.audio_decision.ducking_parameters.ratio, 6);
    assert.equal(editPlan.audio_decision.sound_effect_count, 1);
    assert.equal(editPlan.shot_decisions[0].source_analysis.visual.motion_band, "very_low");
    assert.equal(editPlan.shot_decisions[1].audio_decision.sfx_source, "input/audio/shot_002_sfx.mp3");
    assert.equal(editPlan.shot_decisions[0].visual_decision.source_in_ms, 200);
    assert.equal(editPlan.shot_decisions[0].visual_decision.source_out_ms, 1400);
    assert.equal(editPlan.shot_decisions[0].title_decision.enabled, true);
    assert.equal(await fsp.stat(path.join(root, "output", "project", ".compose-manifest.json")).then(() => true), true);
    const audioMixReport = JSON.parse(await fsp.readFile(path.join(root, "output", "report", "audio_mix_report.json"), "utf8"));
    assert.equal(audioMixReport.dialogue_profile, "clean");
    assert.ok(audioMixReport.dialogue_filters.some((filter) => filter.startsWith("afftdn=")));
    assert.equal(audioMixReport.background_music.fade_in_ms, 250);
    assert.equal(audioMixReport.background_music.fade_out_ms, 400);
    assert.equal(audioMixReport.background_music.ducking_ratio, 6);
    assert.equal(audioMixReport.sfx_fade_ms, 15);
    assert.equal(audioMixReport.sound_effects[0].applied_fade_ms, 15);

    const rerunOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "check", "--root", root, "--encoder", "libx264", "--json"], root, 180000);
    assert.equal(JSON.parse(rerunOutput).status, "success");

    await fsp.appendFile(path.join(root, "output", "project", "index.html"), "\n<!-- manual studio edit -->\n", "utf8");
    const protectedRun = runResult(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--encoder", "libx264", "--json"], root, 180000);
    assert.notEqual(protectedRun.status, 0);
    const protectedResult = JSON.parse(protectedRun.stdout.trim());
    assert.equal(protectedResult.error.code, "PROJECT_HAS_MANUAL_EDITS");

    const webmOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--skip-compose", "--encoder", "libx264", "--format", "webm", "--output-file", "output/preview/preview_draft.webm", "--json"], root, 600000);
    const webmResult = JSON.parse(webmOutput);
    assert.equal(webmResult.status, "success");
    assert.equal(webmResult.output_format, "webm");
    assert.equal(webmResult.details.rendered.qc.media.video_codec, "vp9");
    assert.ok(webmResult.details.rendered.audio);

    const movOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--skip-compose", "--encoder", "libx264", "--format", "mov", "--output-file", "output/preview/preview_draft.mov", "--json"], root, 600000);
    const movResult = JSON.parse(movOutput);
    assert.equal(movResult.status, "success");
    assert.equal(movResult.output_format, "mov");
    assert.equal(movResult.details.rendered.qc.media.video_codec, "prores");
    assert.ok(movResult.details.rendered.audio);

    const gifOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--skip-compose", "--encoder", "libx264", "--format", "gif", "--output-file", "output/preview/preview_draft.gif", "--json"], root, 600000);
    const gifResult = JSON.parse(gifOutput);
    assert.equal(gifResult.status, "success");
    assert.equal(gifResult.output_format, "gif");
    assert.equal(gifResult.details.rendered.qc.media.video_codec, "gif");
    assert.equal(gifResult.details.rendered.audio, false);

    const pngOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "render", "--root", root, "--skip-compose", "--encoder", "libx264", "--format", "png-sequence", "--output-file", "output/preview/frames", "--json"], root, 600000);
    const pngResult = JSON.parse(pngOutput);
    assert.equal(pngResult.status, "success");
    assert.equal(pngResult.output_format, "png-sequence");
    assert.equal(pngResult.details.rendered.frame_count, Math.round(cursor * 30));
    assert.equal(pngResult.details.rendered.audio, false);

    const narrationOnlyShots = shots.map(({ sound_effect, sound_effect_volume, ...shot }) => shot);
    await Promise.all([
      fsp.writeFile(path.join(root, "input", "style", "style_profile.json"), JSON.stringify({ visual: { saturation: 0.9, contrast: 1.05 }, subtitle: { font_family: "Arial", color: "#FFFFFF" }, audio: { target_lufs: -16 } }, null, 2)),
      fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify({ schema_version: "1.0", settings: { width: 360, height: 640, fps: 30, preview: { enabled: true, max_dimension: 320, fps: 24 }, style_profile: "input/style/style_profile.json" }, shots: narrationOnlyShots }, null, 2)),
    ]);
    const narrationOnlyCompose = run(process.execPath, [path.join(skillRoot, "scripts", "compose.js"), "--root", root, "--encoder", "libx264", "--force", "--json"], root, 180000);
    assert.equal(JSON.parse(narrationOnlyCompose).status, "success");
    const narrationOnlyHtml = await fsp.readFile(path.join(root, "output", "project", "index.html"), "utf8");
    assert.match(narrationOnlyHtml, /id="audio-master"/);
    assert.equal(await fsp.stat(path.join(root, "output", "project", "assets", "audio", "master_mix.wav")).then(() => true), true);
    const narrationTimeline = JSON.parse(await fsp.readFile(path.join(root, "output", "project", "edit_timeline.json"), "utf8"));
    const firstProxy = path.join(root, "output", "project", ...narrationTimeline.visual_segments[0].preview_visual.split("/"));
    run("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=magenta:s=180x320:r=24:d=1.5", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", firstProxy], root);

    const previewOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "preview", "--root", root, "--skip-compose", "--json"], root, 180000);
    const previewResult = JSON.parse(previewOutput);
    assert.equal(previewResult.status, "success");
    assert.match(previewResult.preview_url, /^http:\/\/localhost:300[234]$/);
    await new Promise((resolve) => setTimeout(resolve, 1750));
    const response = await fetch(previewResult.preview_url, { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    const studioPreviewResponse = await fetch(`${previewResult.preview_url}/api/projects/project/preview`, { signal: AbortSignal.timeout(10000) });
    assert.equal(studioPreviewResponse.status, 200);
    const studioPreviewHtml = await studioPreviewResponse.text();
    assert.match(studioPreviewHtml, /src="assets\/video\/shot_001\.mp4"/);
    assert.match(studioPreviewHtml, /data-preview-src="assets\/proxy\/video\/shot_001\.[a-f0-9]{12}\.mp4"/);
    assert.match(studioPreviewHtml, /data-master-src="assets\/video\/shot_001\.mp4"/);
    const reusedPreview = JSON.parse(run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "preview", "--root", root, "--skip-compose", "--json"], root, 180000));
    assert.equal(reusedPreview.details.preview.reused, true);
    assert.equal(reusedPreview.details.preview.pid, previewResult.details.preview.pid);
    assert.equal(reusedPreview.preview_url, previewResult.preview_url);
    const responseAfterReuse = await fetch(reusedPreview.preview_url, { signal: AbortSignal.timeout(10000) });
    assert.equal(responseAfterReuse.status, 200);
    const requestStudioExport = async () => {
      const response = await fetch(`${previewResult.preview_url}/api/projects/project/render`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fps: 30, quality: "draft", format: "mp4" }),
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 200);
      const job = await response.json();
      assert.ok(job.jobId);
      return job;
    };
    let studioJob = await requestStudioExport();
    let studioOutcome = await waitForStudioOutcome(root, studioJob.jobId);
    if (studioOutcome.failed) {
      studioJob = await requestStudioExport();
      studioOutcome = await waitForStudioOutcome(root, studioJob.jobId, 180000);
    }
    assert.equal(studioOutcome.failed, false);
    const studioResult = studioOutcome.result;
    assert.equal(studioResult.status, "success");
    assert.equal(studioResult.output_path, "output/preview/preview_draft.mp4");
    assert.equal(studioResult.details.rendered.width, 360);
    assert.equal(studioResult.details.rendered.height, 640);
    assert.equal(await fsp.stat(path.join(root, studioResult.output_path)).then(() => true), true);
    const [red, green, blue] = sampleRgb(path.join(root, studioResult.output_path), 0.8, root);
    assert.ok(red > 150 && green < 80 && blue < 80, `Studio export used the preview proxy instead of the master: rgb(${red},${green},${blue})`);
    const previewLog = await fsp.readFile(path.join(root, "output", "log", "preview.log"), "utf8");
    assert.match(previewLog, /Low-memory render profile active|\(1 workers\)/);
    const stopOutput = run(process.execPath, [path.join(skillRoot, "scripts", "hyperframes.js"), "stop", "--root", root, "--json"], root);
    assert.equal(JSON.parse(stopOutput).status, "success");
    passed = true;
  } finally {
    if (passed) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    else process.stderr.write(`Integration artifacts preserved at ${root}\n`);
  }
});
