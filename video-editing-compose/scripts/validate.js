#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SCHEMA_VERSION = "1.0";
const AUDIO_EXTENSIONS = [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"];
const VISUAL_EXTENSIONS = [".mp4", ".mov", ".mkv", ".webm", ".png", ".jpg", ".jpeg", ".webp"];
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const TRANSITIONS = new Set(["cut", "fade", "slide", "zoom"]);
const AUTO_TRIM_STRATEGIES = new Set(["balanced", "action", "stable"]);
const DEFAULT_STYLE = {
  visual: { brightness: 0, contrast: 1, saturation: 1, gamma: 1, sharpness: 0, style_id: null, enforce_style_id: false },
  subtitle: { enabled: true, use_narration: true, font_family: "Microsoft YaHei, Noto Sans CJK SC, sans-serif", font_size_ratio: 0.045, font_weight: 700, color: "#FFFFFF", background: "rgba(0,0,0,0.42)", bottom_ratio: 0.07, max_width_ratio: 0.88 },
  title: { font_family: "Microsoft YaHei, Noto Sans CJK SC, sans-serif", title_size_ratio: 0.055, kicker_size_ratio: 0.021, color: "#FFFFFF", kicker_color: "#8EE7D8", accent_color: "#65D6C2", top_ratio: 0.1, side_ratio: 0.07, max_width_ratio: 0.56 },
  audio: {
    bgm: null,
    bgm_volume: 0.18,
    bgm_fade_in_ms: 0,
    bgm_fade_out_ms: 0,
    sfx_volume: 0.7,
    sfx_fade_ms: 0,
    ducking: true,
    ducking_threshold: 0.03,
    ducking_ratio: 8,
    ducking_attack_ms: 20,
    ducking_release_ms: 350,
    dialogue_profile: "none",
    require_texture: false,
    target_lufs: -16,
    true_peak_db: -1.5,
  },
  transition: { easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
};

function executableOnPath(name) {
  const pathValue = process.env.PATH || process.env.Path || "";
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory.replace(/^"|"$/g, ""), `${name}${extension}`);
      if (fs.existsSync(candidate)) return path.resolve(candidate);
    }
  }
  return null;
}

function findExecutableUnder(directory, name, maxDepth = 4) {
  if (!directory || !fs.existsSync(directory)) return null;
  const filename = process.platform === "win32" ? `${name}.exe` : name;
  const visit = (current, depth) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)); }
    catch { return null; }
    const direct = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase());
    if (direct) return path.join(current, direct.name);
    if (depth >= maxDepth) return null;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = visit(path.join(current, entry.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(directory, 0);
}

function resolveMediaExecutable(root, name) {
  const explicit = process.env[`HYPERFRAMES_${name.toUpperCase()}_PATH`];
  if (explicit && fs.existsSync(explicit)) return path.resolve(explicit);
  const toolRoots = [
    path.join(path.resolve(root), ".tools", "ffmpeg"),
  ];
  for (const toolRoot of [...new Set(toolRoots)]) {
    const found = findExecutableUnder(toolRoot, name);
    if (found) return path.resolve(found);
  }
  return executableOnPath(name);
}

function configureMediaTools(root) {
  const ffmpeg = resolveMediaExecutable(root, "ffmpeg");
  const ffprobe = resolveMediaExecutable(root, "ffprobe");
  if (ffmpeg) process.env.HYPERFRAMES_FFMPEG_PATH = ffmpeg;
  if (ffprobe) process.env.HYPERFRAMES_FFPROBE_PATH = ffprobe;
  const binaryDirectories = [...new Set([ffmpeg, ffprobe].filter(Boolean).map((file) => path.dirname(file)))];
  const inherited = process.env.PATH || process.env.Path || "";
  const pathParts = [...binaryDirectories, ...inherited.split(path.delimiter)].filter(Boolean);
  process.env.PATH = [...new Set(pathParts.map((entry) => path.resolve(entry)))].join(path.delimiter);
  return { ffmpeg, ffprobe, path: process.env.PATH };
}

function isImageAsset(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(filePath || "").toLowerCase());
}

class ComposeError extends Error {
  constructor(code, stage, message, details = null) {
    super(message);
    this.name = "ComposeError";
    this.code = code;
    this.stage = stage;
    this.details = details;
  }
}

function parseNumber(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function parseInputNumber(value, fallback) {
  const supplied = value !== undefined && value !== null && !(typeof value === "string" && !value.trim());
  if (!supplied) return { supplied: false, valid: true, value: fallback };
  const number = typeof value === "boolean" ? NaN : Number(value);
  return { supplied: true, valid: Number.isFinite(number), value: Number.isFinite(number) ? number : fallback };
}

function clampNumber(value, fallback, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, parseNumber(value, fallback)));
}

function safeColor(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^(#[0-9a-f]{3,8}|rgba?\([0-9.,%\s]+\))$/i.test(text) ? text : fallback;
}

function safeFontFamily(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text && !/[;{}<>]/.test(text) ? text : DEFAULT_STYLE.subtitle.font_family;
}

function normalizeStyle(raw = {}) {
  const visual = raw.visual || {};
  const subtitle = raw.subtitle || {};
  const title = raw.title || {};
  const audio = raw.audio || {};
  const transition = raw.transition || {};
  const easing = typeof transition.easing === "string" && /^(linear|ease|ease-in|ease-out|ease-in-out|cubic-bezier\([0-9.,\s-]+\))$/.test(transition.easing.trim())
    ? transition.easing.trim()
    : DEFAULT_STYLE.transition.easing;
  return {
    visual: {
      brightness: clampNumber(visual.brightness, 0, -1, 1),
      contrast: clampNumber(visual.contrast, 1, 0.25, 3),
      saturation: clampNumber(visual.saturation, 1, 0, 3),
      gamma: clampNumber(visual.gamma, 1, 0.1, 10),
      sharpness: clampNumber(visual.sharpness, 0, 0, 1.5),
      style_id: typeof visual.style_id === "string" && visual.style_id.trim() ? visual.style_id.trim() : null,
      enforce_style_id: visual.enforce_style_id === true,
    },
    subtitle: {
      enabled: subtitle.enabled !== false,
      use_narration: subtitle.use_narration !== false,
      font_family: safeFontFamily(subtitle.font_family),
      font_size_ratio: clampNumber(subtitle.font_size_ratio, DEFAULT_STYLE.subtitle.font_size_ratio, 0.02, 0.1),
      font_weight: Math.round(clampNumber(subtitle.font_weight, DEFAULT_STYLE.subtitle.font_weight, 100, 900)),
      color: safeColor(subtitle.color, DEFAULT_STYLE.subtitle.color),
      background: safeColor(subtitle.background, DEFAULT_STYLE.subtitle.background),
      bottom_ratio: clampNumber(subtitle.bottom_ratio, DEFAULT_STYLE.subtitle.bottom_ratio, 0.02, 0.35),
      max_width_ratio: clampNumber(subtitle.max_width_ratio, DEFAULT_STYLE.subtitle.max_width_ratio, 0.5, 0.98),
    },
    title: {
      font_family: safeFontFamily(title.font_family || subtitle.font_family),
      title_size_ratio: clampNumber(title.title_size_ratio, DEFAULT_STYLE.title.title_size_ratio, 0.025, 0.1),
      kicker_size_ratio: clampNumber(title.kicker_size_ratio, DEFAULT_STYLE.title.kicker_size_ratio, 0.012, 0.04),
      color: safeColor(title.color, DEFAULT_STYLE.title.color),
      kicker_color: safeColor(title.kicker_color, DEFAULT_STYLE.title.kicker_color),
      accent_color: safeColor(title.accent_color, DEFAULT_STYLE.title.accent_color),
      top_ratio: clampNumber(title.top_ratio, DEFAULT_STYLE.title.top_ratio, 0.04, 0.25),
      side_ratio: clampNumber(title.side_ratio, DEFAULT_STYLE.title.side_ratio, 0.03, 0.2),
      max_width_ratio: clampNumber(title.max_width_ratio, DEFAULT_STYLE.title.max_width_ratio, 0.3, 0.9),
    },
    audio: {
      bgm: typeof audio.bgm === "string" && audio.bgm.trim() ? audio.bgm.trim() : null,
      bgm_volume: clampNumber(audio.bgm_volume, DEFAULT_STYLE.audio.bgm_volume, 0, 2),
      bgm_fade_in_ms: Math.round(clampNumber(audio.bgm_fade_in_ms, DEFAULT_STYLE.audio.bgm_fade_in_ms, 0, 10000)),
      bgm_fade_out_ms: Math.round(clampNumber(audio.bgm_fade_out_ms, DEFAULT_STYLE.audio.bgm_fade_out_ms, 0, 10000)),
      sfx_volume: clampNumber(audio.sfx_volume, DEFAULT_STYLE.audio.sfx_volume, 0, 2),
      sfx_fade_ms: Math.round(clampNumber(audio.sfx_fade_ms, DEFAULT_STYLE.audio.sfx_fade_ms, 0, 100)),
      ducking: audio.ducking !== false,
      ducking_threshold: clampNumber(audio.ducking_threshold, DEFAULT_STYLE.audio.ducking_threshold, 0.001, 1),
      ducking_ratio: clampNumber(audio.ducking_ratio, DEFAULT_STYLE.audio.ducking_ratio, 1, 20),
      ducking_attack_ms: clampNumber(audio.ducking_attack_ms, DEFAULT_STYLE.audio.ducking_attack_ms, 1, 500),
      ducking_release_ms: clampNumber(audio.ducking_release_ms, DEFAULT_STYLE.audio.ducking_release_ms, 20, 3000),
      dialogue_profile: new Set(["none", "natural", "clean"]).has(audio.dialogue_profile) ? audio.dialogue_profile : DEFAULT_STYLE.audio.dialogue_profile,
      require_texture: audio.require_texture === true,
      target_lufs: clampNumber(audio.target_lufs, DEFAULT_STYLE.audio.target_lufs, -24, -8),
      true_peak_db: clampNumber(audio.true_peak_db, DEFAULT_STYLE.audio.true_peak_db, -6, -0.1),
    },
    transition: { easing },
  };
}

async function readStyleProfile(payload, options) {
  const supplied = payload && !Array.isArray(payload) && payload.settings ? payload.settings : {};
  const explicitPath = typeof supplied.style_profile === "string" && supplied.style_profile.trim() ? supplied.style_profile.trim() : null;
  const defaultPath = "input/style/style_profile.json";
  const relativePath = explicitPath || defaultPath;
  const absolutePath = resolveInsideRoot(options.root, relativePath, "style profile path");
  let fileProfile = {};
  if (await fileExists(absolutePath)) {
    try { fileProfile = JSON.parse(await fsp.readFile(absolutePath, "utf8")); }
    catch (error) { throw new ComposeError("INVALID_STYLE_PROFILE", "validate", `Cannot parse style profile: ${relativePath}`, error.message); }
  } else if (explicitPath) {
    throw new ComposeError("INVALID_STYLE_PROFILE", "validate", `Style profile does not exist: ${relativePath}`);
  }
  const inline = supplied.style && typeof supplied.style === "object" && !Array.isArray(supplied.style) ? supplied.style : {};
  const merged = {
    ...fileProfile,
    ...inline,
    visual: { ...(fileProfile.visual || {}), ...(inline.visual || {}) },
    subtitle: { ...(fileProfile.subtitle || {}), ...(inline.subtitle || {}) },
    title: { ...(fileProfile.title || {}), ...(inline.title || {}) },
    audio: { ...(fileProfile.audio || {}), ...(inline.audio || {}) },
    transition: { ...(fileProfile.transition || {}), ...(inline.transition || {}) },
  };
  return { path: await fileExists(absolutePath) ? toPosix(path.relative(options.root, absolutePath)) : null, profile: normalizeStyle(merged) };
}

function optionalSecondsToMs(value, clampToZero = false) {
  if (value === null || value === undefined || typeof value === "boolean" || (typeof value === "string" && !value.trim())) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const milliseconds = Math.round(number * 1000);
  return clampToZero ? Math.max(0, milliseconds) : milliseconds;
}

function normalizeRoughCut(raw = {}) {
  const beatMarkersMs = [...new Set((Array.isArray(raw.beat_markers) ? raw.beat_markers : [])
    .map((value) => optionalSecondsToMs(value, true))
    .filter((value) => value !== null))].sort((left, right) => left - right);
  const shots = [];
  const shotsById = {};
  for (const entry of Array.isArray(raw.shots) ? raw.shots : []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const shotId = typeof entry.shot_id === "string" ? entry.shot_id.trim() : "";
    if (!shotId) continue;
    const normalized = {
      shot_id: shotId,
      keep: entry.keep !== false,
      note: typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : "",
      priority: Math.max(0, Math.min(3, Math.round(parseNumber(entry.priority, 1)))),
      transition: typeof entry.transition === "string" && TRANSITIONS.has(entry.transition.toLowerCase()) ? entry.transition.toLowerCase() : null,
      start_time_ms: optionalSecondsToMs(entry.start_time, true),
      end_time_ms: optionalSecondsToMs(entry.end_time, true),
      beat_marker_ms: optionalSecondsToMs(entry.beat_marker, true),
    };
    shots.push(normalized);
    shotsById[shotId] = normalized;
  }
  return {
    notes: typeof raw.notes === "string" && raw.notes.trim() ? raw.notes.trim() : "",
    beat_markers_ms: beatMarkersMs,
    shots,
    shots_by_id: shotsById,
  };
}

async function readRoughCutProfile(payload, options) {
  const supplied = payload && !Array.isArray(payload) && payload.settings ? payload.settings : {};
  const explicitPath = typeof supplied.rough_cut === "string" && supplied.rough_cut.trim() ? supplied.rough_cut.trim() : null;
  const defaultPath = "input/rough_cut/rough_cut.json";
  const relativePath = explicitPath || defaultPath;
  const absolutePath = resolveInsideRoot(options.root, relativePath, "rough cut path");
  if (!(await fileExists(absolutePath))) {
    if (explicitPath) throw new ComposeError("INVALID_ROUGH_CUT", "validate", `Rough cut does not exist: ${relativePath}`);
    return { path: null, profile: null };
  }
  let raw;
  try { raw = JSON.parse(await fsp.readFile(absolutePath, "utf8")); }
  catch (error) { throw new ComposeError("INVALID_ROUGH_CUT", "validate", `Cannot parse rough cut: ${relativePath}`, error.message); }
  return { path: toPosix(path.relative(options.root, absolutePath)), profile: normalizeRoughCut(raw) };
}

function parseArgs(argv) {
  const options = {
    root: process.cwd(),
    shotList: "input/shots/shot_list.json",
    output: "output",
    mode: "strict",
    timingPolicy: "voice",
    shortVisualPolicy: "freeze",
    width: undefined,
    height: undefined,
    fps: undefined,
    json: false,
    debug: false,
    skipProbe: false,
  };
  const valueFlags = new Set([
    "root", "shot-list", "output", "mode", "timing-policy",
    "short-visual-policy", "width", "height", "fps",
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (name === "json" || name === "debug" || name === "skip-probe") {
      options[name === "skip-probe" ? "skipProbe" : name] = true;
      continue;
    }
    if (!valueFlags.has(name)) {
      throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unknown option: --${name}`);
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw new ComposeError("INVALID_ARGUMENT", "arguments", `Missing value for --${name}`);
    }
    index += 1;
    const key = {
      "shot-list": "shotList",
      "timing-policy": "timingPolicy",
      "short-visual-policy": "shortVisualPolicy",
    }[name] || name;
    options[key] = ["width", "height", "fps"].includes(key) ? Number(value) : value;
  }

  options.root = path.resolve(options.root);
  if (!new Set(["strict", "lenient"]).has(options.mode)) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", "--mode must be strict or lenient");
  }
  if (!new Set(["voice", "storyboard"]).has(options.timingPolicy)) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", "--timing-policy must be voice or storyboard");
  }
  if (!new Set(["freeze", "loop", "error"]).has(options.shortVisualPolicy)) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", "--short-visual-policy must be freeze, loop, or error");
  }
  return options;
}

function toPosix(relativePath) {
  return relativePath.split(path.sep).join("/");
}

function resolveInsideRoot(root, inputPath, label) {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new ComposeError("INVALID_SHOT_LIST", "validate", `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(inputPath)) {
    throw new ComposeError("PATH_OUTSIDE_ROOT", "validate", `${label} must be relative to the project root`, inputPath);
  }
  const resolved = path.resolve(root, inputPath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ComposeError("PATH_OUTSIDE_ROOT", "validate", `${label} escapes the project root`, inputPath);
  }
  return resolved;
}

async function fileExists(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function readShotPayload(options) {
  let text;
  if (options.shotList === "-") {
    text = await readStdin();
  } else {
    const filePath = resolveInsideRoot(options.root, options.shotList, "shot list path");
    try {
      text = await fsp.readFile(filePath, "utf8");
    } catch (error) {
      throw new ComposeError("INVALID_SHOT_LIST", "validate", `Cannot read shot list: ${options.shotList}`, error.message);
    }
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ComposeError("INVALID_SHOT_LIST", "validate", "shot_list.json is not valid JSON", error.message);
  }
}

function spawnCapture(command, args, spawnOptions = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, shell: false, ...spawnOptions });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function checkCommand(command) {
  try {
    const result = await spawnCapture(command, ["-version"]);
    return result.code === 0;
  } catch {
    return false;
  }
}

function parseRate(rate) {
  if (!rate || rate === "0/0") return null;
  const [numerator, denominator = "1"] = String(rate).split("/").map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

async function probeMedia(filePath, kind) {
  const result = await spawnCapture("ffprobe", [
    "-v", "error",
    "-show_streams",
    "-show_format",
    "-of", "json",
    filePath,
  ]);
  if (result.code !== 0) {
    throw new ComposeError("MEDIA_INVALID", "probe", `ffprobe failed for ${path.basename(filePath)}`, result.stderr.trim());
  }
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch (error) {
    throw new ComposeError("MEDIA_INVALID", "probe", `ffprobe returned invalid JSON for ${path.basename(filePath)}`, error.message);
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const primary = streams.find((stream) => stream.codec_type === kind);
  if (!primary) {
    throw new ComposeError("MEDIA_INVALID", "probe", `${path.basename(filePath)} has no ${kind} stream`);
  }
  const durationCandidates = [primary.duration, data.format?.duration].map(Number).filter(Number.isFinite);
  return {
    kind,
    codec: primary.codec_name || null,
    duration_s: durationCandidates.length ? Math.max(...durationCandidates) : null,
    width: Number(primary.width) || null,
    height: Number(primary.height) || null,
    fps: parseRate(primary.avg_frame_rate || primary.r_frame_rate),
    pixel_format: primary.pix_fmt || null,
    sample_rate: Number(primary.sample_rate) || null,
    channels: Number(primary.channels) || null,
    bit_rate: Number(primary.bit_rate || data.format?.bit_rate) || null,
  };
}

async function findDefaultAsset(root, directory, shotId, extensions) {
  for (const extension of extensions) {
    const relative = path.join(directory, `${shotId}${extension}`);
    const absolute = resolveInsideRoot(root, relative, `${shotId} asset`);
    if (await fileExists(absolute)) return { absolute, relative: toPosix(relative) };
  }
  return { absolute: resolveInsideRoot(root, path.join(directory, `${shotId}${extensions[0]}`), `${shotId} asset`), relative: toPosix(path.join(directory, `${shotId}${extensions[0]}`)) };
}

async function resolveAsset(root, explicitPath, fallbackDir, shotId, extensions, label) {
  if (explicitPath) {
    const absolute = resolveInsideRoot(root, explicitPath, label);
    return { absolute, relative: toPosix(path.relative(root, absolute)) };
  }
  return findDefaultAsset(root, fallbackDir, shotId, extensions);
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, worker));
  return results;
}

function makeIssue(code, message, shotId = null, details = null) {
  return { code, message, shot_id: shotId, details };
}

function effectiveSettings(payload, options, styleProfile) {
  const supplied = payload && !Array.isArray(payload) && payload.settings ? payload.settings : {};
  const preview = supplied.preview && typeof supplied.preview === "object" && !Array.isArray(supplied.preview) ? supplied.preview : {};
  const fps = options.fps || parseNumber(supplied.fps, 30);
  return {
    width: options.width || parseNumber(supplied.width, 1080),
    height: options.height || parseNumber(supplied.height, 1920),
    fps,
    audio_sample_rate: parseNumber(supplied.audio_sample_rate, 48000),
    timing_policy: options.timingPolicy || supplied.timing_policy || "voice",
    missing_asset_policy: options.mode === "lenient" ? "placeholder" : "error",
    short_visual_policy: options.shortVisualPolicy || supplied.short_visual_policy || "freeze",
    audio_fade_ms: parseNumber(supplied.audio_fade_ms, 30),
    outro_fade_ms: parseNumber(supplied.outro_fade_ms, 1000),
    style_profile_path: styleProfile.path,
    style: styleProfile.profile,
    preview: {
      enabled: preview.enabled !== false,
      max_dimension: Math.round(clampNumber(preview.max_dimension, 960, 360, 1280)),
      fps: Math.round(clampNumber(preview.fps, Math.min(fps, 24), 1, Math.min(fps, 30))),
    },
  };
}

async function validateProject(options) {
  configureMediaTools(options.root);
  const payload = await readShotPayload(options);
  const styleProfile = await readStyleProfile(payload, options);
  const roughCut = await readRoughCutProfile(payload, options);
  const sourceShots = Array.isArray(payload) ? payload : payload?.shots;
  if (!Array.isArray(sourceShots) || sourceShots.length === 0) {
    throw new ComposeError("INVALID_SHOT_LIST", "validate", "Shot list must contain at least one shot");
  }

  const report = {
    schema_version: SCHEMA_VERSION,
    status: "success",
    generated_at: new Date().toISOString(),
    project_root: options.root,
    source: options.shotList,
    settings: effectiveSettings(payload, options, styleProfile),
    rough_cut: roughCut,
    full_audio_probe: null,
    background_music: null,
    summary: { shot_count: sourceShots.length, valid_shots: 0, missing_shots: 0, warning_count: 0, error_count: 0 },
    shots: [],
    warnings: [],
    errors: [],
  };

  if (!Number.isInteger(report.settings.width) || !Number.isInteger(report.settings.height) || report.settings.width < 16 || report.settings.height < 16) {
    report.errors.push(makeIssue("INVALID_SETTINGS", "width and height must be integers of at least 16"));
  }
  if (!Number.isInteger(report.settings.fps) || report.settings.fps < 1 || report.settings.fps > 120) {
    report.errors.push(makeIssue("INVALID_SETTINGS", "fps must be an integer from 1 to 120"));
  }

  if (report.settings.style.audio.bgm) {
    try {
      const absolute = resolveInsideRoot(options.root, report.settings.style.audio.bgm, "background music path");
      report.background_music = { source: toPosix(path.relative(options.root, absolute)), absolute, missing: !(await fileExists(absolute)), probe: null };
      if (report.background_music.missing) report.errors.push(makeIssue("ASSET_MISSING", "Configured background music does not exist", null, report.settings.style.audio.bgm));
    } catch (error) {
      if (error instanceof ComposeError) report.errors.push(makeIssue(error.code, error.message, null, error.details));
      else throw error;
    }
  }

  if (!options.skipProbe) {
    const [ffmpegOk, ffprobeOk] = await Promise.all([checkCommand("ffmpeg"), checkCommand("ffprobe")]);
    if (!ffmpegOk || !ffprobeOk) {
      report.errors.push(makeIssue("DEPENDENCY_MISSING", "FFmpeg and ffprobe must both be available on PATH", null, { ffmpeg: ffmpegOk, ffprobe: ffprobeOk }));
    }
  }

  const seenIds = new Set();
  const sorted = [...sourceShots].sort((left, right) => Number(left.order) - Number(right.order));
  for (let index = 0; index < sorted.length; index += 1) {
    const raw = sorted[index] || {};
    const shotId = typeof raw.shot_id === "string" ? raw.shot_id.trim() : "";
    const order = Number(raw.order);
    const duration = Number(raw.duration);
    if (!/^shot_\d{3,}$/.test(shotId)) report.errors.push(makeIssue("INVALID_SHOT_ID", "shot_id must match shot_ followed by at least three digits", shotId || null));
    if (seenIds.has(shotId)) report.errors.push(makeIssue("DUPLICATE_SHOT_ID", "shot_id must be unique", shotId));
    seenIds.add(shotId);
    if (!Number.isInteger(order) || order !== index + 1) report.errors.push(makeIssue("INVALID_ORDER", `Expected order ${index + 1}`, shotId, raw.order));
    if (!Number.isFinite(duration) || duration <= 0) report.errors.push(makeIssue("INVALID_DURATION", "duration must be greater than zero", shotId, raw.duration));

    let transition = String(raw.transition || "cut").toLowerCase();
    if (transition === "none") transition = "cut";
    if (!TRANSITIONS.has(transition)) report.errors.push(makeIssue("INVALID_TRANSITION", "transition must be cut, fade, slide, or zoom", shotId, raw.transition));
    let transitionDuration = transition === "cut" ? 0 : parseNumber(raw.transition_duration, 0.3);
    if (transitionDuration < 0) report.errors.push(makeIssue("INVALID_TRANSITION_DURATION", "transition_duration cannot be negative", shotId));

    const startTime = parseNumber(raw.start_time, null);
    const endTime = parseNumber(raw.end_time, null);
    const visualInInput = parseInputNumber(raw.visual_in, 0);
    const visualOutInput = parseInputNumber(raw.visual_out, null);
    const autoTrimSearchInInput = parseInputNumber(raw.auto_trim_search_in, 0);
    const autoTrimSearchOutInput = parseInputNumber(raw.auto_trim_search_out, null);
    const overlayStartInput = parseInputNumber(raw.overlay_start, 0);
    const overlayDurationInput = parseInputNumber(raw.overlay_duration, Math.min(Number.isFinite(duration) ? duration : 2.2, 2.2));
    const visualIn = visualInInput.value;
    const visualOut = visualOutInput.value;
    const autoTrimRequested = raw.auto_trim === true;
    const autoTrimStrategy = typeof raw.auto_trim_strategy === "string" ? raw.auto_trim_strategy.trim().toLowerCase() : "balanced";
    const autoTrimSearchIn = autoTrimSearchInInput.value;
    const autoTrimSearchOut = autoTrimSearchOutInput.value;
    const visualTrimExplicit = visualInInput.supplied || visualOutInput.supplied;
    const overlayTitle = typeof raw.overlay_title === "string" ? raw.overlay_title.trim() : "";
    const overlayKicker = typeof raw.overlay_kicker === "string" ? raw.overlay_kicker.trim() : "";
    const overlayStart = overlayStartInput.value;
    const overlayDuration = overlayDurationInput.value;
    if (!visualInInput.valid || visualIn < 0) report.errors.push(makeIssue("INVALID_VISUAL_TRIM", "visual_in must be zero or a positive number", shotId, raw.visual_in));
    if (!visualOutInput.valid || (visualOut !== null && visualOut <= visualIn)) {
      report.errors.push(makeIssue("INVALID_VISUAL_TRIM", "visual_out must be greater than visual_in", shotId, { visual_in: raw.visual_in, visual_out: raw.visual_out }));
    }
    if (raw.auto_trim !== undefined && typeof raw.auto_trim !== "boolean") {
      report.errors.push(makeIssue("INVALID_AUTO_TRIM", "auto_trim must be true or false", shotId, raw.auto_trim));
    }
    if (!AUTO_TRIM_STRATEGIES.has(autoTrimStrategy)) {
      report.errors.push(makeIssue("INVALID_AUTO_TRIM", "auto_trim_strategy must be balanced, action, or stable", shotId, raw.auto_trim_strategy));
    }
    if (!autoTrimSearchInInput.valid || autoTrimSearchIn < 0 || !autoTrimSearchOutInput.valid || (autoTrimSearchOut !== null && autoTrimSearchOut <= autoTrimSearchIn)) {
      report.errors.push(makeIssue("INVALID_AUTO_TRIM_RANGE", "auto_trim_search_out must be after a non-negative auto_trim_search_in", shotId, { auto_trim_search_in: raw.auto_trim_search_in, auto_trim_search_out: raw.auto_trim_search_out }));
    }
    if (autoTrimRequested && visualTrimExplicit) {
      report.warnings.push(makeIssue("AUTO_TRIM_SKIPPED_MANUAL_RANGE", "Explicit visual_in or visual_out takes precedence over auto_trim", shotId));
    }
    if (!overlayStartInput.valid || !overlayDurationInput.valid || overlayStart < 0 || overlayDuration <= 0) {
      report.errors.push(makeIssue("INVALID_OVERLAY_TIMING", "overlay_start must be non-negative and overlay_duration must be positive", shotId));
    }
    if (Number.isFinite(duration) && overlayStart >= duration && (overlayTitle || overlayKicker)) {
      report.errors.push(makeIssue("INVALID_OVERLAY_TIMING", "overlay_start must occur before the planned shot ends", shotId));
    }
    if (overlayTitle.length > 80 || overlayKicker.length > 40) {
      report.errors.push(makeIssue("INVALID_OVERLAY_TEXT", "overlay_title is limited to 80 characters and overlay_kicker to 40", shotId));
    }
    const overlayPositions = new Set(["top_left", "top_center", "center"]);
    if (raw.overlay_position !== undefined && !overlayPositions.has(raw.overlay_position)) {
      report.errors.push(makeIssue("INVALID_OVERLAY_POSITION", "overlay_position must be top_left, top_center, or center", shotId, raw.overlay_position));
    }
    if (startTime !== null && endTime !== null && Number.isFinite(duration) && Math.abs((endTime - startTime) - duration) > 0.1) {
      report.warnings.push(makeIssue("UPSTREAM_TIMING_MISMATCH", "start_time/end_time disagree with duration; final timing will be recomputed", shotId));
    }

    let audioAsset;
    let visualAsset;
    let soundEffect;
    try {
      audioAsset = await resolveAsset(options.root, raw.audio_clip, "input/audio", shotId, AUDIO_EXTENSIONS, `${shotId} audio_clip`);
      visualAsset = await resolveAsset(options.root, raw.visual_asset, "input/visual", shotId, VISUAL_EXTENSIONS, `${shotId} visual_asset`);
      if (typeof raw.sound_effect === "string" && raw.sound_effect.trim()) {
        const absolute = resolveInsideRoot(options.root, raw.sound_effect, `${shotId} sound_effect`);
        soundEffect = { absolute, relative: toPosix(path.relative(options.root, absolute)) };
      }
    } catch (error) {
      if (error instanceof ComposeError) report.errors.push(makeIssue(error.code, error.message, shotId, error.details));
      else throw error;
    }

    const audioExists = audioAsset ? await fileExists(audioAsset.absolute) : false;
    const visualExists = visualAsset ? await fileExists(visualAsset.absolute) : false;
    const missing = [];
    if (!audioExists) missing.push("audio");
    if (!visualExists) missing.push("visual");
    const soundEffectExists = soundEffect ? await fileExists(soundEffect.absolute) : false;
    if (soundEffect && !soundEffectExists) report.errors.push(makeIssue("ASSET_MISSING", "Configured sound effect does not exist", shotId, soundEffect.relative));

    const normalized = {
      shot_id: shotId,
      order,
      narration: typeof raw.narration === "string" ? raw.narration : "",
      subtitle: typeof raw.subtitle === "string" ? raw.subtitle : (report.settings.style.subtitle.use_narration && typeof raw.narration === "string" ? raw.narration : ""),
      subtitle_enabled: raw.subtitle_enabled !== false && report.settings.style.subtitle.enabled,
      overlay_title: overlayTitle,
      overlay_kicker: overlayKicker,
      overlay_position: overlayPositions.has(raw.overlay_position) ? raw.overlay_position : "top_left",
      overlay_start_ms: Math.round(Math.max(0, overlayStart) * 1000),
      overlay_duration_ms: Math.round(Math.max(0, overlayDuration) * 1000),
      style_id: typeof raw.style_id === "string" && raw.style_id.trim() ? raw.style_id.trim() : null,
      character_id: typeof raw.character_id === "string" && raw.character_id.trim() ? raw.character_id.trim() : null,
      declared_duration_ms: Number.isFinite(duration) ? Math.round(duration * 1000) : 0,
      declared_start_ms: startTime === null ? null : Math.round(startTime * 1000),
      declared_end_ms: endTime === null ? null : Math.round(endTime * 1000),
      audio_clip: audioAsset?.relative || null,
      audio_absolute: audioAsset?.absolute || null,
      visual_asset: visualAsset?.relative || null,
      visual_absolute: visualAsset?.absolute || null,
      visual_in_ms: Number.isFinite(visualIn) ? Math.round(Math.max(0, visualIn) * 1000) : 0,
      visual_out_ms: Number.isFinite(visualOut) ? Math.round(visualOut * 1000) : null,
      visual_trim_explicit: visualTrimExplicit,
      auto_trim_requested: autoTrimRequested,
      auto_trim_enabled: autoTrimRequested && !visualTrimExplicit,
      auto_trim_strategy: AUTO_TRIM_STRATEGIES.has(autoTrimStrategy) ? autoTrimStrategy : "balanced",
      auto_trim_search_in_ms: Number.isFinite(autoTrimSearchIn) ? Math.round(Math.max(0, autoTrimSearchIn) * 1000) : 0,
      auto_trim_search_out_ms: Number.isFinite(autoTrimSearchOut) ? Math.round(autoTrimSearchOut * 1000) : null,
      auto_trim_result: null,
      visual_fit: raw.visual_fit === "contain" ? "contain" : "cover",
      loopable: raw.loopable === true,
      transition,
      transition_duration_ms: Math.round(Math.max(0, transitionDuration) * 1000),
      missing,
      audio_probe: null,
      visual_probe: null,
      sound_effect: soundEffect?.relative || null,
      sound_effect_absolute: soundEffect?.absolute || null,
      sound_effect_start_ms: Math.max(0, Math.round(parseNumber(raw.sound_effect_start, 0) * 1000)),
      sound_effect_volume: clampNumber(raw.sound_effect_volume, report.settings.style.audio.sfx_volume, 0, 2),
      sound_effect_probe: null,
    };
    if (report.settings.style.visual.enforce_style_id && report.settings.style.visual.style_id && normalized.style_id !== report.settings.style.visual.style_id) {
      report.warnings.push(makeIssue("STYLE_ID_MISMATCH", "Shot style_id does not match the enforced project style", shotId, { expected: report.settings.style.visual.style_id, actual: normalized.style_id }));
    }
    report.shots.push(normalized);
  }

  if (!options.skipProbe && !report.errors.some((issue) => issue.code === "DEPENDENCY_MISSING")) {
    await mapLimit(report.shots, 4, async (shot) => {
      if (!shot.missing.includes("audio")) {
        try { shot.audio_probe = await probeMedia(shot.audio_absolute, "audio"); }
        catch (error) { report.errors.push(makeIssue(error.code || "MEDIA_INVALID", error.message, shot.shot_id, error.details)); }
      }
      if (!shot.missing.includes("visual")) {
        const extension = path.extname(shot.visual_absolute).toLowerCase();
        try { shot.visual_probe = await probeMedia(shot.visual_absolute, "video"); }
        catch (error) {
          if (IMAGE_EXTENSIONS.has(extension)) {
            try { shot.visual_probe = await probeMedia(shot.visual_absolute, "video"); }
            catch (imageError) { report.errors.push(makeIssue(imageError.code || "MEDIA_INVALID", imageError.message, shot.shot_id, imageError.details)); }
          } else {
            report.errors.push(makeIssue(error.code || "MEDIA_INVALID", error.message, shot.shot_id, error.details));
          }
        }
        if (shot.visual_probe && IMAGE_EXTENSIONS.has(extension) && (shot.visual_in_ms > 0 || shot.visual_out_ms !== null)) {
          report.errors.push(makeIssue("INVALID_VISUAL_TRIM", "visual_in and visual_out are only valid for video assets", shot.shot_id));
        } else if (shot.visual_probe && IMAGE_EXTENSIONS.has(extension) && shot.auto_trim_enabled) {
          shot.auto_trim_enabled = false;
          report.warnings.push(makeIssue("AUTO_TRIM_SKIPPED_STILL_IMAGE", "auto_trim applies only to video assets", shot.shot_id));
        } else if (shot.visual_probe?.duration_s) {
          const sourceDurationMs = Math.round(shot.visual_probe.duration_s * 1000);
          if (shot.visual_in_ms >= sourceDurationMs) {
            report.errors.push(makeIssue("INVALID_VISUAL_TRIM", "visual_in must be before the end of the source video", shot.shot_id, { visual_in_ms: shot.visual_in_ms, source_duration_ms: sourceDurationMs }));
          }
          if (shot.visual_out_ms !== null && shot.visual_out_ms > sourceDurationMs + 100) {
            report.errors.push(makeIssue("INVALID_VISUAL_TRIM", "visual_out exceeds the source video duration", shot.shot_id, { visual_out_ms: shot.visual_out_ms, source_duration_ms: sourceDurationMs }));
          } else if (shot.visual_out_ms !== null && shot.visual_out_ms > sourceDurationMs) {
            shot.visual_out_ms = sourceDurationMs;
          }
          if (shot.auto_trim_enabled) {
            if (shot.auto_trim_search_in_ms >= sourceDurationMs) {
              report.errors.push(makeIssue("INVALID_AUTO_TRIM_RANGE", "auto_trim_search_in must be before the end of the source video", shot.shot_id, { search_in_ms: shot.auto_trim_search_in_ms, source_duration_ms: sourceDurationMs }));
            }
            if (shot.auto_trim_search_out_ms !== null && shot.auto_trim_search_out_ms > sourceDurationMs + 100) {
              report.errors.push(makeIssue("INVALID_AUTO_TRIM_RANGE", "auto_trim_search_out exceeds the source video duration", shot.shot_id, { search_out_ms: shot.auto_trim_search_out_ms, source_duration_ms: sourceDurationMs }));
            } else if (shot.auto_trim_search_out_ms !== null && shot.auto_trim_search_out_ms > sourceDurationMs) {
              shot.auto_trim_search_out_ms = sourceDurationMs;
            }
          }
        }
      }
      if (shot.sound_effect_absolute) {
        try { shot.sound_effect_probe = await probeMedia(shot.sound_effect_absolute, "audio"); }
        catch (error) { report.errors.push(makeIssue(error.code || "MEDIA_INVALID", error.message, shot.shot_id, error.details)); }
      }
    });

    if (report.background_music && !report.background_music.missing) {
      try { report.background_music.probe = await probeMedia(report.background_music.absolute, "audio"); }
      catch (error) { report.errors.push(makeIssue(error.code || "MEDIA_INVALID", error.message, null, { file: report.background_music.source, details: error.details })); }
    }

    const fullAudioPath = path.join(options.root, "input", "audio", "full_audio.mp3");
    if (await fileExists(fullAudioPath)) {
      try {
        report.full_audio_probe = await probeMedia(fullAudioPath, "audio");
        const plannedMs = report.shots.reduce((sum, shot) => sum + shot.declared_duration_ms, 0);
        const fullMs = report.full_audio_probe.duration_s ? Math.round(report.full_audio_probe.duration_s * 1000) : 0;
        if (fullMs && Math.abs(fullMs - plannedMs) > 100) {
          report.warnings.push(makeIssue("FULL_AUDIO_TIMING_MISMATCH", "full_audio.mp3 duration differs from the planned shot total", null, { planned_ms: plannedMs, full_audio_ms: fullMs }));
        }
      } catch (error) {
        report.errors.push(makeIssue(error.code || "MEDIA_INVALID", error.message, null, { file: "input/audio/full_audio.mp3", details: error.details }));
      }
    }
  }

  for (const shot of report.shots) {
    if (shot.missing.length) {
      report.summary.missing_shots += 1;
      report.warnings.push(makeIssue("ASSET_MISSING", `Missing ${shot.missing.join(" and ")} asset`, shot.shot_id, shot.missing));
    }
    const audioDurationMs = shot.audio_probe?.duration_s ? Math.round(shot.audio_probe.duration_s * 1000) : null;
    if (audioDurationMs && audioDurationMs > shot.declared_duration_ms + 100) {
      report.warnings.push(makeIssue("AUDIO_LONGER_THAN_PLAN", "Narration is longer than the planned shot", shot.shot_id, { planned_ms: shot.declared_duration_ms, audio_ms: audioDurationMs }));
    }
    const visualDurationMs = shot.visual_probe?.duration_s ? Math.round(shot.visual_probe.duration_s * 1000) : null;
    if (!isImageAsset(shot.visual_asset) && visualDurationMs && visualDurationMs + 100 < shot.declared_duration_ms) {
      report.warnings.push(makeIssue("VISUAL_SHORTER_THAN_PLAN", "Visual media is shorter than the planned shot", shot.shot_id, { planned_ms: shot.declared_duration_ms, visual_ms: visualDurationMs }));
    }
  }

  const missingRatio = report.summary.missing_shots / report.summary.shot_count;
  if (report.summary.missing_shots > 0 && options.mode === "strict") {
    report.errors.push(makeIssue("ASSET_MISSING", "Strict mode requires every shot to have audio and visual assets"));
  } else if (missingRatio > 0.3) {
    report.errors.push(makeIssue("ASSET_MISSING", "More than 30 percent of shots require placeholders", null, { missing_ratio: missingRatio }));
  }

  report.summary.valid_shots = report.shots.filter((shot) => shot.missing.length === 0).length;
  report.summary.warning_count = report.warnings.length;
  report.summary.error_count = report.errors.length;
  report.status = report.errors.length ? "failed" : "success";
  return report;
}

function markdownReport(report) {
  const lines = [
    "# Media validation report",
    "",
    `- Status: ${report.status}`,
    `- Generated: ${report.generated_at}`,
    `- Shots: ${report.summary.shot_count}`,
    `- Valid shots: ${report.summary.valid_shots}`,
    `- Warnings: ${report.summary.warning_count}`,
    `- Errors: ${report.summary.error_count}`,
    `- Style profile: ${report.settings.style_profile_path || "defaults"}`,
    `- Background music: ${report.background_music?.source || "none"}`,
    "",
    "## Shots",
    "",
    "| Shot | Order | Planned | Audio | Visual | Subtitle | SFX | Missing |",
    "| --- | ---: | ---: | ---: | ---: | --- | --- | --- |",
  ];
  for (const shot of report.shots) {
    const visualDuration = isImageAsset(shot.visual_asset) ? "still" : shot.visual_probe?.duration_s?.toFixed(3) || "-";
    lines.push(`| ${shot.shot_id} | ${shot.order} | ${(shot.declared_duration_ms / 1000).toFixed(3)}s | ${shot.audio_probe?.duration_s?.toFixed(3) || "-"} | ${visualDuration} | ${shot.subtitle_enabled && shot.subtitle ? "yes" : "-"} | ${shot.sound_effect || "-"} | ${shot.missing.join(", ") || "-"} |`);
  }
  for (const [heading, issues] of [["Warnings", report.warnings], ["Errors", report.errors]]) {
    lines.push("", `## ${heading}`, "");
    if (!issues.length) lines.push("None.");
    else for (const issue of issues) lines.push(`- \`${issue.code}\`${issue.shot_id ? ` ${issue.shot_id}:` : ":"} ${issue.message}`);
  }
  return `${lines.join("\n")}\n`;
}

async function writeValidationReport(report, options) {
  const outputRoot = resolveInsideRoot(options.root, options.output, "output path");
  const reportPath = path.join(outputRoot, "report", "validate_report.md");
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(reportPath, markdownReport(report), "utf8");
  return toPosix(path.relative(options.root, reportPath));
}

function errorObject(error) {
  if (error instanceof ComposeError) {
    return { code: error.code, stage: error.stage, message: error.message, details: error.details };
  }
  return { code: "UNEXPECTED_ERROR", stage: "validate", message: error.message || String(error), details: null };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    const report = await validateProject(options);
    const reportPath = await writeValidationReport(report, options);
    const result = {
      schema_version: SCHEMA_VERSION,
      status: report.status,
      operation: "validate",
      message: report.status === "success" ? "Input validation passed" : "Input validation failed",
      preview_url: null,
      output_path: null,
      timeline_path: null,
      report_path: reportPath,
      warning_list: report.warnings,
      error: report.errors.length ? { code: report.errors[0].code, stage: "validate", message: report.errors[0].message, details: report.errors } : null,
    };
    process.stdout.write(`${JSON.stringify(result, null, options.json ? 2 : 0)}\n`);
    if (report.status !== "success") process.exitCode = 2;
  } catch (error) {
    const result = {
      schema_version: SCHEMA_VERSION,
      status: "failed",
      operation: "validate",
      message: "Input validation failed",
      preview_url: null,
      output_path: null,
      timeline_path: null,
      report_path: null,
      warning_list: [],
      error: errorObject(error),
    };
    process.stdout.write(`${JSON.stringify(result, null, options?.json ? 2 : 0)}\n`);
    if (options?.debug) console.error(error.stack);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = {
  AUTO_TRIM_STRATEGIES,
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  SCHEMA_VERSION,
  VISUAL_EXTENSIONS,
  ComposeError,
  checkCommand,
  configureMediaTools,
  errorObject,
  executableOnPath,
  findExecutableUnder,
  fileExists,
  isImageAsset,
  normalizeRoughCut,
  normalizeStyle,
  parseArgs,
  probeMedia,
  resolveMediaExecutable,
  resolveInsideRoot,
  spawnCapture,
  toPosix,
  validateProject,
  writeValidationReport,
};
