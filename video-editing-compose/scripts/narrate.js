#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const {
  SCHEMA_VERSION,
  ComposeError,
  configureMediaTools,
  errorObject,
  fileExists,
  probeMedia,
  resolveInsideRoot,
  spawnCapture,
  toPosix,
} = require("./validate.js");

function parseNarrateArgs(argv) {
  const options = {
    root: process.cwd(),
    shotList: "input/shots/shot_list.json",
    output: "output",
    engine: "auto",
    voice: "zh-CN-XiaoxiaoNeural",
    rate: "+2%",
    pitch: "-2Hz",
    force: false,
    json: false,
    debug: false,
  };
  const valueFlags = new Set(["root", "shot-list", "output", "engine", "voice", "rate", "pitch", "python"]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (new Set(["force", "json", "debug"]).has(name)) {
      options[name] = true;
      continue;
    }
    if (!valueFlags.has(name) || argv[index + 1] === undefined) throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unknown or incomplete option: --${name}`);
    const key = name === "shot-list" ? "shotList" : name;
    options[key] = argv[index + 1];
    index += 1;
  }
  options.root = path.resolve(options.root);
  if (!new Set(["auto", "edge", "windows"]).has(options.engine)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--engine must be auto, edge, or windows");
  if (!/^[+-]\d+%$/.test(options.rate)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--rate must look like +2% or -8%");
  if (!/^[+-]\d+Hz$/i.test(options.pitch)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--pitch must look like -2Hz or +0Hz");
  return options;
}

async function readShots(options) {
  if (options.shotList === "-") throw new ComposeError("INVALID_ARGUMENT", "narrate", "Narration generation requires a file-backed shot list");
  const shotListPath = resolveInsideRoot(options.root, options.shotList, "shot list path");
  let payload;
  try { payload = JSON.parse(await fsp.readFile(shotListPath, "utf8")); }
  catch (error) { throw new ComposeError("INVALID_SHOT_LIST", "narrate", "Cannot parse the shot list", error.message); }
  const shots = Array.isArray(payload) ? payload : payload?.shots;
  if (!Array.isArray(shots) || !shots.length) throw new ComposeError("INVALID_SHOT_LIST", "narrate", "Shot list contains no shots");
  return shots;
}

function edgePythonPaths(options) {
  return [...new Set([
    process.env.VIDEO_EDITING_EDGE_TTS_PYTHONPATH,
    path.join(options.root, ".tools", "python", "edge-tts"),
    path.resolve(__dirname, "..", "..", ".tools", "python", "edge-tts"),
  ].filter((candidate) => candidate && fs.existsSync(candidate)))];
}

function pythonEnvironment(options) {
  const paths = edgePythonPaths(options);
  const inherited = process.env.PYTHONPATH || "";
  return { ...process.env, PYTHONPATH: [...paths, inherited].filter(Boolean).join(path.delimiter) };
}

async function edgeRuntime(options) {
  const python = options.python || process.env.PYTHON || "python";
  try {
    const result = await spawnCapture(python, ["-c", "import edge_tts"], { env: pythonEnvironment(options) });
    return result.code === 0 ? { available: true, python, env: pythonEnvironment(options) } : { available: false, python, error: result.stderr.trim() };
  } catch (error) {
    return { available: false, python, error: error.message };
  }
}

function edgeArguments(options, text, outputPath) {
  return [
    "-m", "edge_tts",
    "--voice", options.voice,
    `--rate=${options.rate}`,
    `--pitch=${options.pitch}`,
    "--text", text,
    "--write-media", outputPath,
  ];
}

function windowsSpeechScript() {
  return [
    "Add-Type -AssemblyName System.Speech",
    "$text=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:VIDEO_NARRATION_TEXT_BASE64))",
    "$speaker=New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "if($env:VIDEO_NARRATION_VOICE){$speaker.SelectVoice($env:VIDEO_NARRATION_VOICE)}",
    "$speaker.Rate=[Math]::Max(-10,[Math]::Min(10,[int]$env:VIDEO_NARRATION_RATE))",
    "$speaker.SetOutputToWaveFile($env:VIDEO_NARRATION_OUTPUT)",
    "$speaker.Speak($text)",
    "$speaker.Dispose()",
  ].join(";");
}

async function convertAudio(source, target) {
  if (path.extname(source).toLowerCase() === path.extname(target).toLowerCase()) {
    await fsp.rename(source, target);
    return;
  }
  const result = await spawnCapture("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", source, "-ar", "48000", "-ac", "2", target]);
  if (result.code !== 0) throw new ComposeError("FFMPEG_FAILED", "narrate", "Could not convert generated narration", result.stderr.slice(-1000));
  await fsp.rm(source, { force: true });
}

async function publishGeneratedAudio(generated, target) {
  const backup = `${target}.previous-${process.pid}`;
  const hadPrevious = await fileExists(target);
  await fsp.rm(backup, { force: true });
  if (hadPrevious) await fsp.rename(target, backup);
  try {
    await fsp.rename(generated, target);
  } catch (error) {
    if (hadPrevious && await fileExists(backup)) await fsp.rename(backup, target);
    throw error;
  }
  await fsp.rm(backup, { force: true });
}

async function generateEdgeNarration(runtime, options, text, target) {
  const temporary = `${target}.edge.mp3`;
  await fsp.rm(temporary, { force: true });
  try {
    const result = await spawnCapture(runtime.python, edgeArguments(options, text, temporary), { env: runtime.env });
    if (result.code !== 0 || !(await fileExists(temporary))) throw new ComposeError("NARRATION_GENERATION_FAILED", "narrate", "Edge neural narration failed", result.stderr.slice(-1200));
    await convertAudio(temporary, target);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

async function generateWindowsNarration(options, text, target) {
  if (process.platform !== "win32") throw new ComposeError("NARRATION_ENGINE_UNAVAILABLE", "narrate", "Windows speech fallback is only available on Windows");
  const temporary = `${target}.windows.wav`;
  const ratePercent = Number.parseInt(options.rate, 10) || 0;
  const sapiRate = Math.round(ratePercent / 10);
  const env = {
    ...process.env,
    VIDEO_NARRATION_TEXT_BASE64: Buffer.from(text, "utf8").toString("base64"),
    VIDEO_NARRATION_OUTPUT: temporary,
    VIDEO_NARRATION_VOICE: options.voice === "zh-CN-XiaoxiaoNeural" ? "Microsoft Huihui Desktop" : options.voice,
    VIDEO_NARRATION_RATE: String(sapiRate),
  };
  await fsp.rm(temporary, { force: true });
  try {
    const result = await spawnCapture("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsSpeechScript()], { env });
    if (result.code !== 0 || !(await fileExists(temporary))) throw new ComposeError("NARRATION_GENERATION_FAILED", "narrate", "Windows speech narration failed", result.stderr.slice(-1200));
    await convertAudio(temporary, target);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

async function generateNarration(options) {
  configureMediaTools(options.root);
  const shots = await readShots(options);
  const results = [];
  const pending = [];
  const orderById = new Map(shots.map((shot) => [String(shot.shot_id || "").trim(), Number(shot.order) || 0]));
  const orderedResults = () => [...results].sort((left, right) => (orderById.get(left.shot_id) || 0) - (orderById.get(right.shot_id) || 0));
  const seenIds = new Set();
  const seenTargets = new Set();
  for (const raw of [...shots].sort((left, right) => Number(left.order) - Number(right.order))) {
    const shotId = String(raw.shot_id || "").trim();
    if (!/^shot_\d{3,}$/.test(shotId) || seenIds.has(shotId)) throw new ComposeError("INVALID_SHOT_LIST", "narrate", `Invalid or duplicate shot_id: ${shotId || "(empty)"}`);
    seenIds.add(shotId);
    const text = typeof raw.narration === "string" ? raw.narration.trim() : "";
    if (!text) {
      results.push({ shot_id: shotId, status: "skipped", reason: "empty_narration", output_path: null });
      continue;
    }
    const relative = typeof raw.audio_clip === "string" && raw.audio_clip.trim() ? raw.audio_clip.trim() : `input/audio/${shotId}.mp3`;
    const target = resolveInsideRoot(options.root, relative, `${shotId} audio_clip`);
    const targetKey = target.toLowerCase();
    if (seenTargets.has(targetKey)) throw new ComposeError("INVALID_SHOT_LIST", "narrate", `Multiple shots resolve to the same audio_clip: ${relative}`);
    seenTargets.add(targetKey);
    if (!options.force && await fileExists(target)) {
      results.push({ shot_id: shotId, status: "skipped", reason: "output_exists", output_path: toPosix(path.relative(options.root, target)) });
      continue;
    }
    pending.push({ shotId, text, target });
  }

  if (!pending.length) return { engine: null, edge_available: null, requested_voice: options.voice, rate: options.rate, pitch: options.pitch, shots: orderedResults() };
  const edge = options.engine === "windows" ? { available: false, error: null } : await edgeRuntime(options);
  const engine = options.engine === "edge" || (options.engine === "auto" && edge.available) ? "edge" : "windows";
  if (options.engine === "edge" && !edge.available) {
    throw new ComposeError("NARRATION_ENGINE_UNAVAILABLE", "narrate", "edge-tts is unavailable; install it or set VIDEO_EDITING_EDGE_TTS_PYTHONPATH", edge.error);
  }

  const outputRoot = resolveInsideRoot(options.root, options.output, "output path");
  const stagingRoot = path.join(outputRoot, ".tmp", "narration");
  await fsp.mkdir(stagingRoot, { recursive: true });
  for (const item of pending) {
    const extension = path.extname(item.target).toLowerCase() || (engine === "edge" ? ".mp3" : ".wav");
    const staged = path.join(stagingRoot, `${item.shotId}.${process.pid}${extension}`);
    let probe;
    await fsp.rm(staged, { force: true });
    try {
      if (engine === "edge") await generateEdgeNarration(edge, options, item.text, staged);
      else await generateWindowsNarration(options, item.text, staged);
      const stat = await fsp.stat(staged);
      if (stat.size < 128) throw new ComposeError("NARRATION_GENERATION_FAILED", "narrate", `Generated narration is empty for ${item.shotId}`);
      probe = await probeMedia(staged, "audio");
      await fsp.mkdir(path.dirname(item.target), { recursive: true });
      await publishGeneratedAudio(staged, item.target);
    } finally {
      await fsp.rm(staged, { force: true });
    }
    results.push({ shot_id: item.shotId, status: "generated", engine, voice: engine === "edge" ? options.voice : (options.voice === "zh-CN-XiaoxiaoNeural" ? "Microsoft Huihui Desktop" : options.voice), output_path: toPosix(path.relative(options.root, item.target)), duration_s: probe.duration_s ?? null, sample_rate: probe.sample_rate ?? null, channels: probe.channels ?? null });
  }
  return { engine, edge_available: edge.available, requested_voice: options.voice, rate: options.rate, pitch: options.pitch, shots: orderedResults() };
}

async function writeNarrationReport(options, details) {
  const outputRoot = resolveInsideRoot(options.root, options.output, "output path");
  const reportPath = path.join(outputRoot, "report", "narration_report.json");
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(reportPath, `${JSON.stringify({ schema_version: SCHEMA_VERSION, generated_at: new Date().toISOString(), ...details }, null, 2)}\n`, "utf8");
  return toPosix(path.relative(options.root, reportPath));
}

async function main() {
  let options;
  try {
    options = parseNarrateArgs(process.argv.slice(2));
    const details = await generateNarration(options);
    const reportPath = await writeNarrationReport(options, details);
    const generated = details.shots.filter((shot) => shot.status === "generated").length;
    process.stdout.write(`${JSON.stringify({
      schema_version: SCHEMA_VERSION,
      status: "success",
      operation: "narrate",
      message: `Narration generated for ${generated} shot(s)`,
      report_path: reportPath,
      warning_list: options.engine === "auto" && details.engine === "windows" ? [{ code: "NEURAL_TTS_UNAVAILABLE", message: "Used Windows speech fallback because Edge neural TTS was unavailable" }] : [],
      error: null,
      details,
    }, null, options.json ? 2 : 0)}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ schema_version: SCHEMA_VERSION, status: "failed", operation: "narrate", message: "Narration generation failed", report_path: null, warning_list: [], error: errorObject(error) }, null, options?.json ? 2 : 0)}\n`);
    if (options?.debug) console.error(error.stack);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = {
  edgeArguments,
  edgePythonPaths,
  generateNarration,
  parseNarrateArgs,
  publishGeneratedAudio,
  pythonEnvironment,
  writeNarrationReport,
  windowsSpeechScript,
};
