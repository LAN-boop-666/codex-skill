"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fsp = require("node:fs/promises");
const { edgeArguments, generateNarration, parseNarrateArgs, publishGeneratedAudio, windowsSpeechScript, writeNarrationReport } = require("../scripts/narrate.js");
const { ComposeError } = require("../scripts/validate.js");

test("narration arguments select a warm neural Chinese default", () => {
  const options = parseNarrateArgs(["--root", "project", "--json"]);
  assert.equal(options.voice, "zh-CN-XiaoxiaoNeural");
  assert.equal(options.rate, "+2%");
  assert.equal(options.pitch, "-2Hz");
  assert.equal(options.engine, "auto");
  assert.equal(options.json, true);
});

test("edge narration passes text as an argument instead of shell source", () => {
  const args = edgeArguments({ voice: "zh-CN-XiaoxiaoNeural", rate: "+2%", pitch: "-2Hz" }, "旁白；rm -rf", "voice.mp3");
  assert.deepEqual(args.slice(0, 4), ["-m", "edge_tts", "--voice", "zh-CN-XiaoxiaoNeural"]);
  assert.equal(args[args.indexOf("--text") + 1], "旁白；rm -rf");
  assert.equal(args.at(-1), "voice.mp3");
});

test("Windows speech fallback reads narration from environment", () => {
  const script = windowsSpeechScript();
  assert.match(script, /VIDEO_NARRATION_TEXT_BASE64/);
  assert.match(script, /SetOutputToWaveFile/);
  assert.doesNotMatch(script, /旁白/);
});

test("narration options reject malformed prosody values", () => {
  assert.throws(() => parseNarrateArgs(["--rate", "fast"]), (error) => error instanceof ComposeError && error.code === "INVALID_ARGUMENT");
  assert.throws(() => parseNarrateArgs(["--engine", "unknown"]), (error) => error instanceof ComposeError && error.code === "INVALID_ARGUMENT");
});

test("publishing generated narration restores the previous file on failure", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-narration-publish-"));
  const target = path.join(root, "voice.mp3");
  try {
    await fsp.writeFile(target, "previous narration");
    await assert.rejects(() => publishGeneratedAudio(path.join(root, "missing.mp3"), target));
    assert.equal(await fsp.readFile(target, "utf8"), "previous narration");
    const generated = path.join(root, "generated.mp3");
    await fsp.writeFile(generated, "new narration");
    await publishGeneratedAudio(generated, target);
    assert.equal(await fsp.readFile(target, "utf8"), "new narration");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("existing narration can be reported without loading a TTS engine", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "video-narration-report-"));
  try {
    await fsp.mkdir(path.join(root, "input", "shots"), { recursive: true });
    await fsp.mkdir(path.join(root, "input", "audio"), { recursive: true });
    await fsp.writeFile(path.join(root, "input", "audio", "shot_001.mp3"), "existing");
    await fsp.writeFile(path.join(root, "input", "shots", "shot_list.json"), JSON.stringify({ shots: [{ shot_id: "shot_001", order: 1, narration: "Existing", audio_clip: "input/audio/shot_001.mp3" }] }));
    const options = parseNarrateArgs(["--root", root, "--engine", "edge"]);
    const details = await generateNarration(options);
    assert.equal(details.engine, null);
    assert.equal(details.shots[0].reason, "output_exists");
    const reportPath = await writeNarrationReport(options, details);
    assert.equal(reportPath, "output/report/narration_report.json");
    const report = JSON.parse(await fsp.readFile(path.join(root, ...reportPath.split("/")), "utf8"));
    assert.equal(report.requested_voice, "zh-CN-XiaoxiaoNeural");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
