#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const {
  SCHEMA_VERSION,
  ComposeError,
  configureMediaTools,
  errorObject,
  fileExists,
  findExecutableUnder,
  probeMedia,
  resolveMediaExecutable,
  resolveInsideRoot,
  spawnCapture,
  toPosix,
} = require("./validate.js");
const { refreshComposeManifest } = require("./compose.js");

const HYPERFRAMES_VERSION = process.env.HYPERFRAMES_VERSION || "0.7.64";
const OUTPUT_FORMATS = new Set(["mp4", "webm", "mov", "gif", "png-sequence"]);
const OUTPUT_EXTENSIONS = { mp4: ".mp4", webm: ".webm", mov: ".mov", gif: ".gif" };
const QUALITY_BITRATES = { draft: "3M", standard: "5M", high: "8M" };

function assertCompatibleNodeRuntime(command, version = process.versions.node, env = process.env) {
  if (!new Set(["preview", "render", "all"]).has(command) || env.VIDEO_EDITING_ALLOW_UNSUPPORTED_NODE === "1") return;
  const major = Number(String(version || "").split(".")[0]);
  if (Number.isFinite(major) && major >= 24) {
    throw new ComposeError(
      "NODE_RUNTIME_UNSUPPORTED",
      "dependencies",
      `HyperFrames ${HYPERFRAMES_VERSION} rendering is not compatible with Node ${major}; use Node 22`,
      { detected_version: version, supported_runtime: "Node 22", override: "VIDEO_EDITING_ALLOW_UNSUPPORTED_NODE=1" },
    );
  }
}

function parseArgs(argv) {
  const command = argv[0] || "all";
  if (!new Set(["preview", "render", "all", "check", "stop", "sync", "watch-exports"]).has(command)) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unknown HyperFrames operation: ${command}`);
  }
  const options = {
    command,
    root: process.cwd(),
    output: "output",
    shotList: "input/shots/shot_list.json",
    mode: "strict",
    timingPolicy: "voice",
    shortVisualPolicy: "freeze",
    encoder: "auto",
    port: null,
    quality: "draft",
    format: "mp4",
    videoBitrate: null,
    outputFile: null,
    requireMature: false,
    force: false,
    skipCompose: false,
    foreground: false,
    previewPid: null,
    json: false,
    debug: false,
  };
  const valueFlags = new Set(["root", "output", "shot-list", "mode", "timing-policy", "short-visual-policy", "encoder", "port", "quality", "format", "video-bitrate", "output-file", "preview-pid"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json" || token === "--debug" || token === "--force" || token === "--skip-compose" || token === "--foreground" || token === "--require-mature") {
      options[{ "--json": "json", "--debug": "debug", "--force": "force", "--skip-compose": "skipCompose", "--foreground": "foreground", "--require-mature": "requireMature" }[token]] = true;
      continue;
    }
    if (!token.startsWith("--") || !valueFlags.has(token.slice(2))) {
      throw new ComposeError("INVALID_ARGUMENT", "arguments", `Unknown option: ${token}`);
    }
    const name = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined) throw new ComposeError("INVALID_ARGUMENT", "arguments", `Missing value for ${token}`);
    index += 1;
    const key = { "shot-list": "shotList", "timing-policy": "timingPolicy", "short-visual-policy": "shortVisualPolicy", "video-bitrate": "videoBitrate", "output-file": "outputFile", "preview-pid": "previewPid" }[name] || name;
    options[key] = ["port", "previewPid"].includes(key) ? Number(value) : value;
  }
  options.root = path.resolve(options.root);
  if (!new Set(["strict", "lenient"]).has(options.mode)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--mode must be strict or lenient");
  if (!new Set(["voice", "storyboard"]).has(options.timingPolicy)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--timing-policy must be voice or storyboard");
  if (!new Set(["freeze", "loop", "error"]).has(options.shortVisualPolicy)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--short-visual-policy must be freeze, loop, or error");
  if (!new Set(["auto", "h264_nvenc", "libx264"]).has(options.encoder)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--encoder must be auto, h264_nvenc, or libx264");
  if (options.port !== null && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--port must be an integer from 1 to 65535");
  if (options.previewPid !== null && (!Number.isInteger(options.previewPid) || options.previewPid < 1)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--preview-pid must be a positive integer");
  if (options.command === "watch-exports" && !options.previewPid) throw new ComposeError("INVALID_ARGUMENT", "arguments", "watch-exports requires --preview-pid");
  if (options.requireMature && !new Set(["render", "all"]).has(options.command)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--require-mature is only valid with render or all");
  if (!new Set(["draft", "standard", "high"]).has(options.quality)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--quality must be draft, standard, or high");
  if (!OUTPUT_FORMATS.has(options.format)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--format must be mp4, webm, mov, gif, or png-sequence");
  if (options.encoder === "h264_nvenc" && options.format !== "mp4") throw new ComposeError("INVALID_ARGUMENT", "arguments", "--encoder h264_nvenc is only valid with --format mp4");
  if (options.videoBitrate && !/^\d+(?:\.\d+)?[KMG]$/i.test(options.videoBitrate)) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--video-bitrate must look like 8000K, 8M, or 1G");
  if (!options.outputFile) options.outputFile = options.format === "png-sequence"
    ? path.join(options.output, "preview", "frames")
    : path.join(options.output, "preview", `preview_draft${OUTPUT_EXTENSIONS[options.format]}`);
  const extension = path.extname(options.outputFile).toLowerCase();
  if (options.format === "png-sequence" && extension) throw new ComposeError("INVALID_ARGUMENT", "arguments", "--output-file must be a directory without an extension for png-sequence");
  if (options.format !== "png-sequence" && extension !== OUTPUT_EXTENSIONS[options.format]) {
    throw new ComposeError("INVALID_ARGUMENT", "arguments", `--output-file extension must be ${OUTPUT_EXTENSIONS[options.format]} for --format ${options.format}`);
  }
  resolveOutputPath(options);
  return options;
}

function resolveOutputPath(options) {
  const outputRoot = resolveInsideRoot(options.root, options.output, "output path");
  const outputPath = resolveInsideRoot(options.root, options.outputFile, "render output path");
  const insideOutput = path.relative(outputRoot, outputPath);
  if (!insideOutput || insideOutput.startsWith("..") || path.isAbsolute(insideOutput)) {
    throw new ComposeError("OUTPUT_OUTSIDE_ROOT", "arguments", "--output-file must resolve below the configured output directory", options.outputFile);
  }
  return outputPath;
}

function hyperframesCommand(options) {
  return localHyperframesCli(options) || npxCliPath() ? process.execPath : "npx";
}

function npxCliPath() {
  const candidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"),
    path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function relative(root, filePath) {
  return toPosix(path.relative(root, filePath));
}

function npmCacheCandidates(options) {
  return [...new Set([
    process.env.HYPERFRAMES_NPM_CACHE ? path.resolve(process.env.HYPERFRAMES_NPM_CACHE) : null,
    path.resolve(options.root, ".cache", "npm"),
    path.resolve(__dirname, "..", "..", ".cache", "npm"),
  ].filter(Boolean))];
}

function npmCachePath(options) {
  return npmCacheCandidates(options).find((candidate) => fs.existsSync(candidate)) || npmCacheCandidates(options)[0];
}

function isPinnedHyperframesCli(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return false;
  try {
    const packagePath = path.join(path.dirname(path.dirname(candidate)), "package.json");
    return JSON.parse(fs.readFileSync(packagePath, "utf8")).version === HYPERFRAMES_VERSION;
  } catch {
    return false;
  }
}

function localHyperframesCli(options) {
  const directCandidates = [
    process.env.HYPERFRAMES_CLI_PATH,
    path.join(options.root, ".tools", "hyperframes", "node_modules", "hyperframes", "dist", "cli.js"),
    path.resolve(__dirname, "..", "..", ".tools", "hyperframes", "node_modules", "hyperframes", "dist", "cli.js"),
  ];
  for (const candidate of directCandidates) if (isPinnedHyperframesCli(candidate)) return path.resolve(candidate);
  for (const cacheRoot of npmCacheCandidates(options)) {
    const npxRoot = path.join(cacheRoot, "_npx");
    try {
      for (const entry of fs.readdirSync(npxRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(npxRoot, entry.name, "node_modules", "hyperframes", "dist", "cli.js");
        if (isPinnedHyperframesCli(candidate)) return candidate;
      }
    } catch {}
  }
  return null;
}

function browserPath() {
  const candidates = [
    process.env.HYPERFRAMES_BROWSER_PATH,
    process.platform === "win32" ? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" : null,
    process.platform === "win32" ? "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" : null,
    process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : null,
    process.platform === "win32" ? "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" : null,
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function resolvePreviewBrowserGpuMode(env = process.env, platform = process.platform, executable = browserPath()) {
  const override = env.VIDEO_EDITING_PREVIEW_GPU_MODE || env.PRODUCER_BROWSER_GPU_MODE;
  if (new Set(["hardware", "software", "auto"]).has(override)) return override;
  return platform === "win32" && executable ? "hardware" : "auto";
}

function hyperframesEnv(options) {
  const mediaTools = configureMediaTools(options.root);
  const localStateRoot = path.join(options.root, options.output);
  const env = {
    npm_config_cache: npmCachePath(options),
    NPM_CONFIG_CACHE: npmCachePath(options),
    XDG_STATE_HOME: path.join(localStateRoot, ".state"),
    XDG_CONFIG_HOME: path.join(localStateRoot, ".config"),
    XDG_CACHE_HOME: path.join(localStateRoot, ".cache"),
    HYPERFRAMES_EXTRACT_CACHE_DIR: path.join(localStateRoot, ".cache", "frames"),
    HYPERFRAMES_FONT_CACHE_DIR: path.join(localStateRoot, ".cache", "fonts"),
    PRODUCER_LOW_MEMORY_MODE: "true",
    PRODUCER_MAX_CONCURRENT_RENDERS: "1",
    HYPERFRAMES_PROXY_MAX_CONCURRENCY: "1",
    CI: "1",
  };
  const executable = browserPath();
  if (executable) env.HYPERFRAMES_BROWSER_PATH = executable;
  const ffmpeg = mediaTools.ffmpeg;
  const ffprobe = mediaTools.ffprobe;
  if (ffmpeg) env.HYPERFRAMES_FFMPEG_PATH = ffmpeg;
  if (ffprobe) env.HYPERFRAMES_FFPROBE_PATH = ffprobe;
  const binaryDirectories = [...new Set([ffmpeg, ffprobe].filter(Boolean).map((file) => path.dirname(file)))];
  if (binaryDirectories.length) {
    env.PATH = mediaTools.path;
  }
  return env;
}

async function ensureDirs(root, output) {
  const outputRoot = resolveInsideRoot(root, output, "output path");
  await Promise.all([
    fsp.mkdir(path.join(outputRoot, "log"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, "preview"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, ".tmp"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, ".state"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, ".config"), { recursive: true }),
    fsp.mkdir(path.join(outputRoot, ".cache", "fonts"), { recursive: true }),
    fsp.mkdir(path.resolve(process.env.HYPERFRAMES_NPM_CACHE || path.join(root, ".cache", "npm")), { recursive: true }),
  ]);
  return outputRoot;
}

async function runLogged(command, args, cwd, logPath, env = {}, capture = false) {
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  const log = fs.createWriteStream(logPath, { flags: "a" });
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    child.stdout.on("data", (chunk) => { log.write(chunk); if (capture) stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { log.write(chunk); if (capture) stderr += chunk.toString(); });
    child.on("error", async (error) => {
      log.end();
      reject(error);
    });
    child.on("close", async (code) => {
      log.end();
      resolve({ code, pid: child.pid, stdout, stderr });
    });
  });
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function choosePort(root, requested) {
  if (requested) {
    if (await isPortFree(requested)) return requested;
    throw new ComposeError("PORT_IN_USE", "preview", `Requested port ${requested} is already in use`);
  }
  for (const port of [3002, 3003, 3004]) if (await isPortFree(port)) return port;
  throw new ComposeError("PORT_IN_USE", "preview", "Ports 3002, 3003, and 3004 are all in use");
}

function waitForPort(port, timeoutMs = 60000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new ComposeError("PREVIEW_START_FAILED", "preview", `Preview did not listen on port ${port}`));
        else setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

function waitForPortClosed(port, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new ComposeError("PREVIEW_STOP_FAILED", "preview", `Preview still listens on port ${port}`));
        else setTimeout(attempt, 100);
      });
      socket.once("error", () => { socket.destroy(); resolve(true); });
    };
    attempt();
  });
}

function hyperframesArgs(command, options, outputFile = null) {
  const args = [];
  const localCli = localHyperframesCli(options);
  if (localCli) args.push(localCli);
  else {
    const npxCli = npxCliPath();
    if (npxCli) args.push(npxCli);
    args.push("--yes", `hyperframes@${HYPERFRAMES_VERSION}`);
  }
  args.push(command);
  if (command === "preview") args.push("--port", String(options.port), "--force-new", "--no-open");
  if (command === "render") {
    args.push(
      "--quality", options.quality,
      "--format", options.format,
      "--output", outputFile,
      "--workers", "1",
      "--max-concurrent-renders", "1",
      "--low-memory-mode",
      "--strict",
      "--no-best-effort",
      "--frames-cache-dir", path.join(options.root, options.output, ".cache", "frames"),
    );
    if (options.format === "mp4" || options.format === "webm") args.push("--video-bitrate", options.videoBitrate || QUALITY_BITRATES[options.quality]);
    if (options.useGpu) args.push("--gpu");
  }
  if (command === "check") args.push("--json", "--at-transitions", "--snapshots");
  return args;
}

async function runCompose(options) {
  const scriptPath = path.join(__dirname, "compose.js");
  const args = [scriptPath, "--root", options.root, "--output", options.output, "--shot-list", options.shotList, "--mode", options.mode, "--timing-policy", options.timingPolicy, "--short-visual-policy", options.shortVisualPolicy, "--encoder", options.encoder, "--json"];
  if (options.force) args.push("--force");
  const child = spawn(process.execPath, args, { cwd: options.root, shell: false, windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (stderr.trim()) console.error(stderr.trim());
  let result;
  try { result = JSON.parse(stdout.trim() || "{}"); }
  catch { result = { status: "failed", error: { code: "COMPOSE_OUTPUT_INVALID", stage: "compose", message: stdout.slice(-1000) } }; }
  if (code !== 0 || result.status !== "success") throw new ComposeError(result.error?.code || "COMPOSE_FAILED", result.error?.stage || "compose", result.error?.message || "Composition failed", result);
  return result;
}

function parseHyperframesCheckOutput(stdout) {
  let payload;
  try { payload = JSON.parse(String(stdout || "").trim()); }
  catch (error) { throw new ComposeError("HYPERFRAMES_CHECK_OUTPUT_INVALID", "check", "HyperFrames check did not return valid JSON", error.message); }
  const sections = ["lint", "runtime", "layout", "motion", "contrast"];
  const findings = sections.flatMap((section) => (payload[section]?.findings || []).map((finding) => ({
    code: finding.code || "HYPERFRAMES_FINDING",
    severity: finding.severity || "warning",
    message: finding.message || "HyperFrames check finding",
    section,
    file: finding.file || finding.sourceFile || null,
    selector: finding.selector || null,
    time: Number.isFinite(finding.time) ? finding.time : null,
    fix_hint: finding.fixHint || null,
  })));
  const errors = findings.filter((finding) => finding.severity === "error");
  const warnings = findings.filter((finding) => finding.severity === "warning");
  return {
    status: payload.ok !== false && errors.length === 0 ? (warnings.length ? "warning" : "passed") : "failed",
    ok: payload.ok !== false && errors.length === 0,
    warning_list: warnings,
    findings,
    snapshots: payload.snapshots || null,
    sections: Object.fromEntries(sections.map((section) => [section, {
      error_count: payload[section]?.errorCount || 0,
      warning_count: payload[section]?.warningCount || 0,
    }])),
  };
}

async function runCheck(options, projectRoot, outputRoot) {
  const logPath = path.join(outputRoot, "log", "check.log");
  await fsp.mkdir(path.join(projectRoot, "snapshots"), { recursive: true });
  const result = await runLogged(hyperframesCommand(options), hyperframesArgs("check", options), projectRoot, logPath, hyperframesEnv(options), true);
  const report = parseHyperframesCheckOutput(result.stdout);
  report.log_path = relative(options.root, logPath);
  const reportPath = path.join(outputRoot, "report", "hyperframes_check.json");
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });
  await fsp.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  report.report_path = relative(options.root, reportPath);
  if (result.code !== 0 || !report.ok) throw new ComposeError("HYPERFRAMES_CHECK_FAILED", "check", "HyperFrames check failed", report);
  return report;
}

async function readSavedCheckReport(options, outputRoot) {
  const reportPath = path.join(outputRoot, "report", "hyperframes_check.json");
  let report;
  try { report = JSON.parse(await fsp.readFile(reportPath, "utf8")); }
  catch { return null; }
  if (!report || report.ok !== true || report.status !== "passed") return null;
  report.report_path = relative(options.root, reportPath);
  return report;
}

function canonicalProjectContent(filePath, content) {
  if (!filePath.toLowerCase().endsWith(".html")) return content;
  return content.toString("utf8")
    .replace(/\r\n?/g, "\n")
    .replace(/\sdata-hf-id="[^"]*"/gi, "")
    .replace(/\s([A-Za-z_:][-A-Za-z0-9_:.]*)=""/g, " $1");
}

async function projectContentSignature(projectRoot) {
  const candidates = [
    path.join(projectRoot, "index.html"),
    path.join(projectRoot, "hyperframes.json"),
    path.join(projectRoot, "assets", "default_transition.css"),
    path.join(projectRoot, ".hyperframes", "studio-manual-edits.json"),
    path.join(projectRoot, ".hyperframes", "motion.json"),
  ];
  const compositionsRoot = path.join(projectRoot, "compositions");
  try {
    for (const entry of await fsp.readdir(compositionsRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) candidates.push(path.join(compositionsRoot, entry.name));
    }
  } catch {}
  const hash = crypto.createHash("sha256");
  for (const filePath of candidates.sort((left, right) => left.localeCompare(right))) {
    if (!(await fileExists(filePath))) continue;
    hash.update(toPosix(path.relative(projectRoot, filePath)));
    hash.update("\0");
    hash.update(canonicalProjectContent(filePath, await fsp.readFile(filePath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function readProjectRoot(options) {
  const projectRoot = path.resolve(options.root, options.output, "project");
  if (!(await fileExists(path.join(projectRoot, "index.html")))) throw new ComposeError("PROJECT_MISSING", "hyperframes", "Generated HyperFrames index.html is missing");
  return projectRoot;
}

function digestBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function changedProjectFiles(projectRoot) {
  const manifestPath = path.join(projectRoot, ".compose-manifest.json");
  if (!(await fileExists(manifestPath))) {
    const indexPath = path.join(projectRoot, "index.html");
    if (!(await fileExists(indexPath))) return [];
    const html = await fsp.readFile(indexPath, "utf8");
    return html.includes("data-hf-id=") ? ["index.html"] : [];
  }
  let manifest;
  try { manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")); }
  catch { return [".compose-manifest.json"]; }
  const changed = [];
  for (const [relativePath, expected] of Object.entries(manifest.files || {})) {
    const absolutePath = resolveInsideRoot(projectRoot, relativePath, "manifest file");
    if (!(await fileExists(absolutePath))) {
      changed.push(relativePath);
      continue;
    }
    const actual = digestBuffer(await fsp.readFile(absolutePath));
    if (actual !== expected) changed.push(relativePath);
  }
  return changed;
}

async function assertProjectUnmodified(options) {
  if (options.force || options.skipCompose) return [];
  const projectRoot = path.resolve(options.root, options.output, "project");
  if (!(await fileExists(path.join(projectRoot, "index.html")))) return [];
  const changed = await changedProjectFiles(projectRoot);
  if (changed.length) {
    throw new ComposeError(
      "PROJECT_HAS_MANUAL_EDITS",
      "compose",
      "Generated project has edits that would be overwritten; render with --skip-compose to preserve them or --force to rebuild",
      { changed_files: changed },
    );
  }
  return changed;
}

function processIsRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function waitForProcessClosed(pid, timeoutMs = 5000) {
  if (!Number.isInteger(pid)) return true;
  const deadline = Date.now() + timeoutMs;
  while (processIsRunning(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

function holdManagedProcess(pid) {
  const timer = setInterval(() => {
    if (!processIsRunning(pid)) clearInterval(timer);
  }, 1000);
}

async function waitForPreviewStable(child, port, stableMs = 1500) {
  const deadline = Date.now() + stableMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || !processIsRunning(child.pid) || await isPortFree(port)) {
      throw new ComposeError("PREVIEW_EXITED_EARLY", "preview", `Preview process exited shortly after opening port ${port}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function warmPreviewServer(port, projectRoot) {
  const projectName = encodeURIComponent(path.basename(projectRoot));
  const url = `http://127.0.0.1:${port}/api/projects/${projectName}/preview`;
  let response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(15000) }); }
  catch (error) {
    throw new ComposeError("PREVIEW_WARMUP_FAILED", "preview", "Studio preview route did not become ready", error.message);
  }
  if (!response.ok) {
    throw new ComposeError("PREVIEW_WARMUP_FAILED", "preview", `Studio preview route returned HTTP ${response.status}`, url);
  }
  await response.text();
}

function previewResult(options, state, logPath, env, reused = false) {
  return {
    port: state.port,
    pid: state.pid,
    watcher_pid: state.watcher_pid || null,
    url: `http://localhost:${state.port}`,
    log_path: relative(options.root, logPath),
    studio_export_ready: true,
    low_memory_mode: true,
    browser_gpu_mode: env.PRODUCER_BROWSER_GPU_MODE,
    max_concurrent_renders: 1,
    foreground: options.foreground,
    studio_export_sync: state.watcher_pid ? {
      enabled: true,
      output_pattern: relative(options.root, path.join(options.root, options.output, "preview", "preview_draft.*")),
      result_path: relative(options.root, path.join(options.root, options.output, "report", "studio_export_result.json")),
    } : { enabled: false },
    reused,
    ffmpeg_path: relative(options.root, env.HYPERFRAMES_FFMPEG_PATH),
    ffprobe_path: relative(options.root, env.HYPERFRAMES_FFPROBE_PATH),
  };
}

async function readManagedPreview(statePath, projectRoot) {
  let state;
  try { state = JSON.parse(await fsp.readFile(statePath, "utf8")); }
  catch { return null; }
  const sameProject = path.resolve(state.project_root || "") === path.resolve(projectRoot);
  const live = sameProject && Number.isInteger(state.pid) && Number.isInteger(state.port)
    && processIsRunning(state.pid) && !(await isPortFree(state.port));
  if (live) return state;
  await fsp.rm(statePath, { force: true });
  return null;
}

const STUDIO_EXPORT_EXTENSIONS = new Map([[".mp4", "mp4"], [".webm", "webm"], [".mov", "mov"]]);

async function studioRenderFiles(projectRoot) {
  const rendersRoot = path.join(projectRoot, "renders");
  let entries;
  try { entries = await fsp.readdir(rendersRoot, { withFileTypes: true }); }
  catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !STUDIO_EXPORT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    const absolute = path.join(rendersRoot, entry.name);
    const stat = await fsp.stat(absolute);
    files.push({ absolute, name: entry.name, size: stat.size, mtime_ms: stat.mtimeMs, signature: `${stat.size}:${stat.mtimeMs}` });
  }
  return files.sort((left, right) => right.mtime_ms - left.mtime_ms);
}

async function writeStudioExportResult(options, outputRoot, result) {
  const resultPath = path.join(outputRoot, "report", "studio_export_result.json");
  await fsp.mkdir(path.dirname(resultPath), { recursive: true });
  await fsp.writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return relative(options.root, resultPath);
}

async function syncStudioExport(options, projectRoot, outputRoot, sourcePath = null) {
  let source = sourcePath;
  if (!source) source = (await studioRenderFiles(projectRoot))[0]?.absolute || null;
  if (!source) throw new ComposeError("STUDIO_EXPORT_MISSING", "studio_sync", "No completed Studio export was found in output/project/renders");
  const extension = path.extname(source).toLowerCase();
  const format = STUDIO_EXPORT_EXTENSIONS.get(extension);
  if (!format) throw new ComposeError("STUDIO_EXPORT_FORMAT_UNSUPPORTED", "studio_sync", `Unsupported Studio export format: ${extension}`);
  const firstStat = await fsp.stat(source);
  await new Promise((resolve) => setTimeout(resolve, 750));
  const secondStat = await fsp.stat(source);
  if (firstStat.size !== secondStat.size || firstStat.mtimeMs !== secondStat.mtimeMs) {
    throw new ComposeError("STUDIO_EXPORT_BUSY", "studio_sync", "Studio export is still being written; retry after it completes", path.basename(source));
  }

  const outputPath = path.join(outputRoot, "preview", `preview_draft${extension}`);
  const temporaryPath = `${outputPath}.partial`;
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  await fsp.copyFile(source, temporaryPath);
  await fsp.rm(outputPath, { force: true });
  await fsp.rename(temporaryPath, outputPath);

  const videoProbe = await probeMedia(outputPath, "video");
  const audioProbe = await probeMedia(outputPath, "audio").catch(() => null);
  const actualEncoder = await probeOutputEncoder(outputPath) || videoProbe.codec;
  const editorialChangedFiles = await changedProjectFiles(projectRoot);
  const syncOptions = { ...options, format, editorialPlanStale: editorialChangedFiles.length > 0, editorialChangedFiles };
  const qc = await runQualityChecks(syncOptions, outputPath, outputRoot, videoProbe, audioProbe, actualEncoder);
  const editPlan = await readEditPlan(projectRoot, false);
  const rendered = { output_path: relative(options.root, outputPath), format, duration_s: videoProbe.duration_s, width: videoProbe.width, height: videoProbe.height, actual_encoder: actualEncoder };
  const delivery = await writeDeliveryReport(syncOptions, outputRoot, editPlan, qc, rendered);
  const qcFailed = qc.status === "failed";
  const editorialWarnings = editorialDeliveryWarnings(delivery);
  const result = {
    schema_version: SCHEMA_VERSION,
    status: qcFailed ? "failed" : "success",
    operation: "studio_export_sync",
    message: qcFailed ? "Studio export synchronized but failed final quality checks" : "Studio export synchronized and quality checked",
    preview_url: null,
    output_path: relative(options.root, outputPath),
    output_format: format,
    source_path: relative(options.root, source),
    timeline_path: relative(options.root, path.join(projectRoot, "edit_timeline.json")),
    edit_plan_path: editPlan ? relative(options.root, path.join(projectRoot, "edit_plan.json")) : null,
    analysis_path: relative(options.root, path.join(outputRoot, "report", "media_analysis.json")),
    report_path: qc.report_path,
    qc_report_path: qc.report_path,
    delivery_report_path: delivery.report_path,
    warning_list: [...qc.warning_list, ...editorialWarnings],
    error: qcFailed ? { code: "QUALITY_CHECK_FAILED", stage: "quality_check", message: "Studio export failed structural quality checks", details: qc.findings } : null,
    details: { rendered: { duration_s: videoProbe.duration_s, width: videoProbe.width, height: videoProbe.height, audio: Boolean(audioProbe), actual_encoder: actualEncoder }, delivery },
  };
  result.result_path = relative(options.root, path.join(outputRoot, "report", "studio_export_result.json"));
  await writeStudioExportResult(options, outputRoot, result);
  return result;
}

async function watchStudioExports(options, projectRoot, outputRoot) {
  const watcherStatePath = path.join(outputRoot, ".state", "studio-export-watcher.json");
  let processed = {};
  try { processed = JSON.parse(await fsp.readFile(watcherStatePath, "utf8")).processed || {}; }
  catch {
    for (const file of await studioRenderFiles(projectRoot)) processed[file.name] = file.signature;
    await fsp.writeFile(watcherStatePath, `${JSON.stringify({ processed }, null, 2)}\n`, "utf8");
  }
  const pending = new Map();
  while (processIsRunning(options.previewPid)) {
    for (const file of await studioRenderFiles(projectRoot)) {
      if (processed[file.name] === file.signature) continue;
      if (pending.get(file.name) !== file.signature) {
        pending.set(file.name, file.signature);
        continue;
      }
      try {
        const result = await syncStudioExport(options, projectRoot, outputRoot, file.absolute);
        console.error(`[studio-export] ${result.status}: ${result.output_path}`);
      } catch (error) {
        const failure = { schema_version: SCHEMA_VERSION, status: "failed", operation: "studio_export_sync", message: "Studio export synchronization failed", output_path: null, warning_list: [], error: errorObject(error) };
        await writeStudioExportResult(options, outputRoot, failure);
        console.error(`[studio-export] failed: ${failure.error.message}`);
      }
      processed[file.name] = file.signature;
      pending.delete(file.name);
      await fsp.writeFile(watcherStatePath, `${JSON.stringify({ processed, updated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function startStudioExportWatcher(options, projectRoot, outputRoot, previewPid) {
  const logPath = path.join(outputRoot, "log", "studio-export.log");
  const logFd = fs.openSync(logPath, "a");
  let watcher;
  try {
    watcher = spawn(process.execPath, [__filename, "watch-exports", "--root", options.root, "--output", options.output, "--preview-pid", String(previewPid), "--json"], {
      cwd: options.root,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, ...hyperframesEnv(options) },
    });
    await new Promise((resolve, reject) => {
      watcher.once("spawn", resolve);
      watcher.once("error", reject);
    });
  } finally {
    fs.closeSync(logFd);
  }
  if (!options.foreground) watcher.unref();
  return { pid: watcher.pid, log_path: relative(options.root, logPath) };
}

async function startPreview(options, projectRoot, outputRoot) {
  const logPath = path.join(outputRoot, "log", "preview.log");
  const env = {
    ...hyperframesEnv(options),
    BROWSER: "none",
    PRODUCER_BROWSER_GPU_MODE: resolvePreviewBrowserGpuMode(),
  };
  if (!env.HYPERFRAMES_FFMPEG_PATH || !env.HYPERFRAMES_FFPROBE_PATH) {
    throw new ComposeError(
      "DEPENDENCY_MISSING",
      "preview",
      "Studio export requires both FFmpeg and ffprobe; install them on PATH or place them below .tools/ffmpeg",
    );
  }
  const statePath = path.join(outputRoot, ".state", "video-editing-compose-preview.json");
  const existing = await readManagedPreview(statePath, projectRoot);
  if (existing && (!options.port || options.port === existing.port)) {
    if (!processIsRunning(existing.watcher_pid)) {
      const watcher = await startStudioExportWatcher(options, projectRoot, outputRoot, existing.pid);
      existing.watcher_pid = watcher.pid;
      existing.watcher_log_path = watcher.log_path;
      await fsp.writeFile(statePath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
    }
    if (options.foreground) holdManagedProcess(existing.pid);
    return previewResult(options, existing, logPath, env, true);
  }
  if (existing) await stopPreview(options, projectRoot, outputRoot);
  const port = await choosePort(options.root, options.port);
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  let child;
  try {
    child = spawn(hyperframesCommand(options), hyperframesArgs("preview", { ...options, port }), {
      cwd: projectRoot,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, ...env },
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } finally {
    fs.closeSync(logFd);
  }
  try {
    await waitForPort(port);
    await waitForPreviewStable(child, port);
    await warmPreviewServer(port, projectRoot);
  } catch (error) {
    try { process.kill(child.pid); } catch {}
    throw error;
  }
  if (!options.foreground) child.unref();
  const watcher = await startStudioExportWatcher(options, projectRoot, outputRoot, child.pid);
  const state = {
    pid: child.pid,
    port,
    project_root: projectRoot,
    project_signature: await projectContentSignature(projectRoot),
    watcher_pid: watcher.pid,
    watcher_log_path: watcher.log_path,
    started_at: new Date().toISOString(),
  };
  await fsp.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return previewResult(options, state, logPath, env, false);
}

async function stopPreview(options, projectRoot, outputRoot) {
  const logPath = path.join(outputRoot, "log", "preview.log");
  const statePath = path.join(outputRoot, ".state", "video-editing-compose-preview.json");
  let state;
  try { state = JSON.parse(await fsp.readFile(statePath, "utf8")); }
  catch { return { stopped: false, message: "No managed preview process was running" }; }
  const watcherPid = Number.isInteger(state.watcher_pid) ? state.watcher_pid : null;
  if (watcherPid) {
    try { process.kill(state.watcher_pid); } catch {}
  }
  try { process.kill(state.pid); }
  catch (error) {
    if (error.code !== "ESRCH") throw new ComposeError("PREVIEW_STOP_FAILED", "preview", `Could not stop preview process ${state.pid}`, relative(options.root, logPath));
  }
  const [previewClosed, watcherClosed] = await Promise.all([
    waitForProcessClosed(state.pid),
    waitForProcessClosed(watcherPid),
    waitForPortClosed(state.port),
  ]);
  if (!previewClosed || !watcherClosed) {
    throw new ComposeError("PREVIEW_STOP_FAILED", "preview", "Preview background processes did not exit cleanly", { preview_pid: state.pid, watcher_pid: watcherPid });
  }
  await fsp.rm(statePath, { force: true });
  return { stopped: true, pid: state.pid, port: state.port };
}

async function renderProject(options, projectRoot, outputRoot) {
  const outputPath = resolveOutputPath(options);
  if (options.format === "png-sequence" && await fileExists(outputPath)) {
    if (!options.force) throw new ComposeError("OUTPUT_EXISTS", "render", "PNG sequence output directory already exists; choose another destination or use --force to replace it", relative(options.root, outputPath));
    await fsp.rm(outputPath, { recursive: true, force: true });
  }
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  const logPath = path.join(outputRoot, "log", "render.log");
  let useGpu = options.encoder === "auto";
  if (options.encoder === "h264_nvenc") {
    const probe = await spawnCapture("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=320x240:rate=1:duration=1", "-frames:v", "1", "-an", "-c:v", "h264_nvenc", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"]);
    if (probe.code !== 0) throw new ComposeError("ENCODER_UNAVAILABLE", "render", "h264_nvenc was requested but failed its capability probe", (probe.stderr || probe.stdout).slice(-1200));
    useGpu = true;
  }
  const result = await runLogged(hyperframesCommand(options), hyperframesArgs("render", { ...options, useGpu }, outputPath), projectRoot, logPath, hyperframesEnv(options));
  if (result.code !== 0) throw new ComposeError("HYPERFRAMES_RENDER_FAILED", "render", "HyperFrames render failed", relative(options.root, logPath));
  if (options.format === "png-sequence") {
    const qc = await runSequenceQualityChecks(options, outputPath, outputRoot);
    return { output_path: relative(options.root, outputPath), format: options.format, frame_count: qc.media.frame_count, width: qc.media.width, height: qc.media.height, audio: false, actual_encoder: "png", log_path: relative(options.root, logPath), qc_report_path: qc.report_path, qc };
  }
  if (!(await fileExists(outputPath))) throw new ComposeError("OUTPUT_MISSING", "verify", "Render reported success but output video is missing", relative(options.root, logPath));
  const stat = await fsp.stat(outputPath);
  if (stat.size < 1024) throw new ComposeError("OUTPUT_EMPTY", "verify", "Rendered video is empty or implausibly small", stat.size);
  let probe;
  try { probe = await probeMedia(outputPath, "video"); }
  catch (error) { throw new ComposeError(error.code || "OUTPUT_INVALID", "verify", error.message, error.details); }
  const audioProbe = await probeMedia(outputPath, "audio").catch(() => null);
  if (!probe.duration_s || !probe.width || !probe.height) throw new ComposeError("OUTPUT_INVALID", "verify", "Rendered video has no usable duration or dimensions", probe);
  const actualEncoder = await probeOutputEncoder(outputPath) || probe.codec;
  if (options.format === "mp4" && options.encoder === "libx264" && !/libx264/i.test(actualEncoder)) throw new ComposeError("ENCODER_MISMATCH", "verify", `CPU render was requested but output reports ${actualEncoder}`, actualEncoder);
  if (options.format === "mp4" && options.encoder === "h264_nvenc" && !/nvenc/i.test(actualEncoder)) throw new ComposeError("ENCODER_MISMATCH", "verify", `NVENC render was requested but output reports ${actualEncoder}`, actualEncoder);
  const qc = await runQualityChecks(options, outputPath, outputRoot, probe, audioProbe, actualEncoder);
  return { output_path: relative(options.root, outputPath), format: options.format, duration_s: probe.duration_s, width: probe.width, height: probe.height, audio: Boolean(audioProbe), actual_encoder: actualEncoder, log_path: relative(options.root, logPath), qc_report_path: qc.report_path, qc };
}

async function readEditPlan(projectRoot, required = false) {
  const editPlanPath = path.join(projectRoot, "edit_plan.json");
  let plan;
  try { plan = JSON.parse(await fsp.readFile(editPlanPath, "utf8")); }
  catch (error) {
    if (!required && error.code === "ENOENT") return null;
    throw new ComposeError("EDIT_PLAN_INVALID", "editorial_gate", "A valid edit_plan.json is required for editorial delivery checks", error.message);
  }
  if (!plan || typeof plan !== "object" || !plan.review_summary || !Array.isArray(plan.review_summary.unique_flags)) {
    throw new ComposeError("EDIT_PLAN_INVALID", "editorial_gate", "edit_plan.json does not contain a valid review summary");
  }
  return plan;
}

function assertEditorialMature(editPlan, options = {}) {
  if (options.editorialPlanStale) {
    throw new ComposeError(
      "EDITORIAL_PLAN_STALE",
      "editorial_gate",
      "The project has manual edits that are not represented by edit_plan.json; review or recompose before strict final delivery",
      { changed_files: options.editorialChangedFiles || [] },
    );
  }
  if (!editPlan?.review_summary?.mature_enough_for_final_review) {
    throw new ComposeError(
      "EDITORIAL_GATE_FAILED",
      "editorial_gate",
      "The edit plan still requires editorial review; resolve its review flags before final delivery",
      {
        maturity_level: editPlan?.maturity_level || "unknown",
        editorial_score: editPlan?.editorial_score ?? null,
        review_flags: editPlan?.review_summary?.unique_flags || [],
      },
    );
  }
}

function buildDeliveryReport(editPlan, qc, rendered, options = {}) {
  const planEditorialReady = editPlan?.review_summary?.mature_enough_for_final_review === true;
  const editorialPlanStale = options.editorialPlanStale === true;
  const editorialReady = planEditorialReady && !editorialPlanStale;
  const technicalStatus = qc?.status || "not_run";
  const reviewReasons = [];
  if (editorialPlanStale) reviewReasons.push("EDITORIAL_PLAN_STALE");
  if (!editPlan) reviewReasons.push("EDIT_PLAN_MISSING");
  else if (!planEditorialReady) reviewReasons.push("EDITORIAL_REVIEW_REQUIRED");
  if (technicalStatus === "warning") reviewReasons.push("TECHNICAL_QC_WARNING");
  if (technicalStatus === "failed") reviewReasons.push("TECHNICAL_QC_FAILED");
  const status = technicalStatus === "failed" ? "blocked" : reviewReasons.length ? "review" : "ready";
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    status,
    final_delivery_ready: status === "ready",
    require_mature: Boolean(options.requireMature),
    export: rendered ? {
      output_path: rendered.output_path || null,
      format: rendered.format || options.format || null,
      width: rendered.width || null,
      height: rendered.height || null,
      duration_s: rendered.duration_s || null,
      encoder: rendered.actual_encoder || null,
    } : null,
    editorial: editPlan ? {
      status: editPlan.status || null,
      maturity_level: editPlan.maturity_level || null,
      editorial_score: editPlan.editorial_score ?? null,
      mature_enough_for_final_review: editorialReady,
      plan_stale: editorialPlanStale,
      changed_files: options.editorialChangedFiles || [],
      review_flags: editPlan.review_summary.unique_flags,
    } : null,
    technical: {
      status: technicalStatus,
      finding_count: qc?.findings?.length || 0,
      findings: qc?.findings || [],
    },
    review_reasons: reviewReasons,
  };
}

function editorialDeliveryWarnings(delivery) {
  const warnings = [];
  if (delivery?.review_reasons?.includes("EDITORIAL_PLAN_STALE")) {
    warnings.push({ code: "EDITORIAL_PLAN_STALE", severity: "warning", message: "Manual project edits are not represented by the current editorial plan" });
  }
  if (delivery?.review_reasons?.includes("EDITORIAL_REVIEW_REQUIRED")) {
    warnings.push({ code: "EDITORIAL_REVIEW_REQUIRED", severity: "warning", message: "The rendered artifact still has unresolved editorial review flags" });
  }
  return warnings;
}

function strictDeliveryGateFailed(options, delivery) {
  return Boolean(options?.requireMature && delivery && !delivery.final_delivery_ready);
}

function deliveryReportMarkdown(report) {
  const lines = [
    "# Video delivery report", "",
    `- Status: ${report.status}`,
    `- Final delivery ready: ${report.final_delivery_ready ? "yes" : "no"}`,
    `- Editorial maturity: ${report.editorial?.maturity_level || "unavailable"}`,
    `- Editorial score: ${report.editorial?.editorial_score ?? "unavailable"}`,
    `- Technical QC: ${report.technical.status}`,
    "", "## Review reasons", "",
  ];
  if (!report.review_reasons.length) lines.push("None.");
  else for (const reason of report.review_reasons) lines.push(`- \`${reason}\``);
  if (report.editorial?.review_flags?.length) {
    lines.push("", "## Editorial flags", "");
    for (const flag of report.editorial.review_flags) lines.push(`- \`${flag}\``);
  }
  return `${lines.join("\n")}\n`;
}

async function writeDeliveryReport(options, outputRoot, editPlan, qc, rendered) {
  const report = buildDeliveryReport(editPlan, qc, rendered, options);
  const jsonPath = path.join(outputRoot, "report", "delivery_report.json");
  const markdownPath = path.join(outputRoot, "report", "delivery_report.md");
  await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
  await Promise.all([
    fsp.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    fsp.writeFile(markdownPath, deliveryReportMarkdown(report), "utf8"),
  ]);
  return { ...report, report_path: relative(options.root, markdownPath), json_path: relative(options.root, jsonPath) };
}

async function probeOutputEncoder(outputPath) {
  const result = await spawnCapture("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream_tags=encoder", "-of", "json", outputPath]);
  if (result.code !== 0) return null;
  try { return JSON.parse(result.stdout).streams?.[0]?.tags?.encoder || null; }
  catch { return null; }
}

function parseIntervals(text, pattern) {
  const intervals = [];
  for (const match of text.matchAll(pattern)) intervals.push({ start_s: Number(match[1]), end_s: Number(match[2]), duration_s: Number(match[3]) });
  return intervals;
}

function parseFreezeIntervals(text) {
  const intervals = [];
  let current = null;
  for (const match of text.matchAll(/freeze_(start|end|duration):\s*([0-9.]+)/g)) {
    const key = match[1];
    const value = Number(match[2]);
    if (key === "start") {
      current = { start_s: value, end_s: null, duration_s: null };
      continue;
    }
    if (!current) continue;
    current[key === "end" ? "end_s" : "duration_s"] = value;
    if (current.end_s !== null && current.duration_s !== null) {
      intervals.push(current);
      current = null;
    }
  }
  return intervals;
}

function parseLoudness(text) {
  const blocks = text.match(/\{\s*"input_i"[\s\S]*?\}/g) || [];
  if (!blocks.length) return null;
  try {
    const parsed = JSON.parse(blocks[blocks.length - 1]);
    return { integrated_lufs: Number(parsed.input_i), true_peak_db: Number(parsed.input_tp), loudness_range_lu: Number(parsed.input_lra) };
  } catch { return null; }
}

function isExpectedBlackFade(interval, durationSeconds, outroFadeMs, toleranceSeconds = 0.1) {
  const introLimit = 0.5 + toleranceSeconds;
  const outroStart = durationSeconds - (outroFadeMs / 1000) - toleranceSeconds;
  const leadingFade = interval.start_s <= toleranceSeconds && interval.end_s <= introLimit;
  const trailingFade = interval.end_s >= durationSeconds - toleranceSeconds && interval.start_s >= outroStart;
  return leadingFade || trailingFade;
}

function qcMarkdown(report) {
  const duration = Number.isFinite(report.media.duration_s) ? `${report.media.duration_s.toFixed(3)}s` : "n/a";
  const fps = Number.isFinite(report.media.fps) ? `${report.media.fps}fps` : "n/a";
  const lines = [
    "# Final video quality report", "",
    `- Status: ${report.status}`,
    `- Generated: ${report.generated_at}`,
    `- Format: ${report.media.format}`,
    `- Duration: ${duration}`,
    `- Video: ${report.media.width}x${report.media.height} at ${fps} (${report.media.video_codec})`,
    `- Audio: ${report.media.audio_codec || "missing"}`,
    `- Integrated loudness: ${Number.isFinite(report.audio.integrated_lufs) ? `${report.audio.integrated_lufs.toFixed(2)} LUFS` : "unknown"}`,
    `- True peak: ${Number.isFinite(report.audio.true_peak_db) ? `${report.audio.true_peak_db.toFixed(2)} dBTP` : "unknown"}`,
    "", "## Findings", "",
  ];
  if (!report.findings.length) lines.push("None.");
  else for (const finding of report.findings) lines.push(`- \`${finding.code}\` ${finding.message}`);
  lines.push("", "## Detected intervals", "", `- Black: ${report.intervals.black.length}`, `- Freeze: ${report.intervals.freeze.length}`, `- Silence: ${report.intervals.silence.length}`);
  return `${lines.join("\n")}\n`;
}

async function writeQcReport(options, outputRoot, report) {
  const jsonPath = path.join(outputRoot, "report", "qc_report.json");
  const markdownPath = path.join(outputRoot, "report", "qc_report.md");
  await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
  await Promise.all([fsp.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"), fsp.writeFile(markdownPath, qcMarkdown(report), "utf8")]);
  return { ...report, report_path: relative(options.root, markdownPath), json_path: relative(options.root, jsonPath), warning_list: report.findings };
}

async function runSequenceQualityChecks(options, outputPath, outputRoot) {
  let entries;
  try { entries = await fsp.readdir(outputPath, { withFileTypes: true }); }
  catch { throw new ComposeError("OUTPUT_MISSING", "verify", "PNG sequence output directory is missing", relative(options.root, outputPath)); }
  const frames = entries.filter((entry) => entry.isFile() && /\.png$/i.test(entry.name)).map((entry) => entry.name).sort();
  if (!frames.length) throw new ComposeError("OUTPUT_EMPTY", "verify", "PNG sequence contains no frames", relative(options.root, outputPath));
  const timeline = JSON.parse(await fsp.readFile(path.resolve(options.root, options.output, "project", "edit_timeline.json"), "utf8"));
  const firstFrame = await probeMedia(path.join(outputPath, frames[0]), "video");
  const findings = [];
  if (frames.length !== timeline.total_duration_frames) findings.push({ code: "FRAME_COUNT_MISMATCH", severity: "error", message: `PNG sequence has ${frames.length} frames; expected ${timeline.total_duration_frames}` });
  if (firstFrame.width !== timeline.settings.width || firstFrame.height !== timeline.settings.height) findings.push({ code: "OUTPUT_DIMENSION_MISMATCH", severity: "error", message: "PNG sequence dimensions do not match the timeline settings" });
  const report = {
    schema_version: SCHEMA_VERSION,
    status: findings.some((finding) => finding.severity === "error") ? "failed" : findings.length ? "warning" : "passed",
    generated_at: new Date().toISOString(),
    media: { format: options.format, duration_s: null, width: firstFrame.width, height: firstFrame.height, fps: timeline.settings.fps, frame_count: frames.length, video_codec: "png", audio_codec: null, encoder: "png" },
    audio: { integrated_lufs: NaN, true_peak_db: NaN, loudness_range_lu: NaN },
    duration_drift_ms: null,
    intervals: { black: [], freeze: [], silence: [] },
    findings,
  };
  return writeQcReport(options, outputRoot, report);
}

async function runQualityChecks(options, outputPath, outputRoot, videoProbe, audioProbe, actualEncoder) {
  const timelinePath = path.resolve(options.root, options.output, "project", "edit_timeline.json");
  const timeline = JSON.parse(await fsp.readFile(timelinePath, "utf8"));
  const findings = [];
  const durationDriftMs = Math.abs(videoProbe.duration_s * 1000 - timeline.total_duration_ms);
  if (durationDriftMs > 100) findings.push({ code: "DURATION_MISMATCH", severity: "error", message: `Rendered duration differs from the timeline by ${Math.round(durationDriftMs)}ms` });
  if (videoProbe.width !== timeline.settings.width || videoProbe.height !== timeline.settings.height) findings.push({ code: "OUTPUT_DIMENSION_MISMATCH", severity: "error", message: "Rendered dimensions do not match the timeline settings" });
  const fpsDrift = Math.abs((videoProbe.fps || 0) - timeline.settings.fps);
  if (options.format === "gif") {
    if (fpsDrift > timeline.settings.fps * 0.2) findings.push({ code: "GIF_FPS_QUANTIZED", severity: "warning", message: `GIF timing reports ${videoProbe.fps}fps for a ${timeline.settings.fps}fps timeline` });
  } else if (fpsDrift > 0.01) findings.push({ code: "OUTPUT_FPS_MISMATCH", severity: "error", message: "Rendered frame rate does not match the timeline settings" });
  const expectsAudio = new Set(["mp4", "webm", "mov"]).has(options.format);
  if (expectsAudio && !audioProbe) findings.push({ code: "OUTPUT_AUDIO_MISSING", severity: "error", message: "Rendered video has no audio stream" });

  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const blackRun = await spawnCapture("ffmpeg", ["-hide_banner", "-i", outputPath, "-vf", "blackdetect=d=0.5:pix_th=0.03:pic_th=0.98", "-an", "-f", "null", nullDevice]);
  const blackText = blackRun.stdout + blackRun.stderr;
  const black = parseIntervals(blackText, /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g);
  for (const interval of black) {
    if (!isExpectedBlackFade(interval, videoProbe.duration_s, timeline.settings.outro_fade_ms)) {
      findings.push({ code: "BLACK_FRAME_DETECTED", severity: "warning", message: `Black interval at ${interval.start_s.toFixed(2)}-${interval.end_s.toFixed(2)}s` });
    }
  }

  const freezeRun = await spawnCapture("ffmpeg", ["-hide_banner", "-i", outputPath, "-vf", "freezedetect=n=-60dB:d=1.5", "-an", "-f", "null", nullDevice]);
  const freezeText = freezeRun.stdout + freezeRun.stderr;
  const freeze = parseFreezeIntervals(freezeText);
  const stillRanges = timeline.visual_segments.filter((segment) => /\.(png|jpe?g|webp)$/i.test(segment.visual_asset || "")).map((segment) => ({ start_s: segment.start_ms / 1000, end_s: segment.end_ms / 1000 }));
  for (const interval of freeze) {
    const expected = stillRanges.some((range) => interval.start_s >= range.start_s - 0.1 && interval.end_s <= range.end_s + 0.1);
    if (!expected) findings.push({ code: "FREEZE_DETECTED", severity: "warning", message: `Unexpected frozen interval at ${interval.start_s.toFixed(2)}-${interval.end_s.toFixed(2)}s` });
  }

  let silence = [];
  let loudness = { integrated_lufs: NaN, true_peak_db: NaN, loudness_range_lu: NaN };
  if (audioProbe) {
    const silenceRun = await spawnCapture("ffmpeg", ["-hide_banner", "-i", outputPath, "-af", "silencedetect=noise=-50dB:d=1.0", "-vn", "-f", "null", nullDevice]);
    const silenceText = silenceRun.stdout + silenceRun.stderr;
    silence = parseIntervals(silenceText, /silence_start:\s*([0-9.]+)[\s\S]{0,180}?silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/g);
    for (const interval of silence) findings.push({ code: "SILENCE_DETECTED", severity: "warning", message: `Silence longer than 1s at ${interval.start_s.toFixed(2)}-${interval.end_s.toFixed(2)}s` });
    const loudnessRun = await spawnCapture("ffmpeg", ["-hide_banner", "-i", outputPath, "-af", `loudnorm=I=${timeline.settings.style.audio.target_lufs}:TP=${timeline.settings.style.audio.true_peak_db}:LRA=8:print_format=json`, "-f", "null", nullDevice]);
    loudness = parseLoudness(loudnessRun.stdout + loudnessRun.stderr) || loudness;
    if (!Number.isFinite(loudness.integrated_lufs)) findings.push({ code: "LOUDNESS_UNAVAILABLE", severity: "warning", message: "Could not measure integrated loudness" });
    else if (Math.abs(loudness.integrated_lufs - timeline.settings.style.audio.target_lufs) > 1) findings.push({ code: "LOUDNESS_OUT_OF_RANGE", severity: "warning", message: `Integrated loudness is ${loudness.integrated_lufs.toFixed(2)} LUFS; target is ${timeline.settings.style.audio.target_lufs} LUFS` });
    if (Number.isFinite(loudness.true_peak_db) && loudness.true_peak_db > timeline.settings.style.audio.true_peak_db + 0.5) findings.push({ code: "TRUE_PEAK_ABOVE_TARGET", severity: "warning", message: `True peak is ${loudness.true_peak_db.toFixed(2)} dBTP; target is ${timeline.settings.style.audio.true_peak_db} dBTP` });
  }

  const report = {
    schema_version: SCHEMA_VERSION,
    status: findings.some((finding) => finding.severity === "error") ? "failed" : findings.length ? "warning" : "passed",
    generated_at: new Date().toISOString(),
    media: { format: options.format, duration_s: videoProbe.duration_s, width: videoProbe.width, height: videoProbe.height, fps: videoProbe.fps, video_codec: videoProbe.codec, audio_codec: audioProbe?.codec || null, encoder: actualEncoder },
    audio: loudness,
    duration_drift_ms: Math.round(durationDriftMs),
    intervals: { black, freeze, silence },
    findings,
  };
  return writeQcReport(options, outputRoot, report);
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    assertCompatibleNodeRuntime(options.command);
    configureMediaTools(options.root);
    const outputRoot = await ensureDirs(options.root, options.output);
    if (options.command === "watch-exports") {
      const projectRoot = await readProjectRoot(options);
      await watchStudioExports(options, projectRoot, outputRoot);
      return;
    }
    if (options.command === "sync") {
      const projectRoot = await readProjectRoot(options);
      const result = await syncStudioExport(options, projectRoot, outputRoot);
      process.stdout.write(`${JSON.stringify(result, null, options.json ? 2 : 0)}\n`);
      if (result.status === "failed") process.exitCode = 5;
      return;
    }
    if (options.command === "stop") {
      const projectRoot = await readProjectRoot(options);
      const stopped = await stopPreview(options, projectRoot, outputRoot);
      process.stdout.write(`${JSON.stringify({ schema_version: SCHEMA_VERSION, status: "success", operation: "stop", message: stopped.message || "Preview stopped", preview_url: null, output_path: null, timeline_path: null, edit_plan_path: null, analysis_path: null, report_path: null, warning_list: [], error: null, details: stopped }, null, options.json ? 2 : 0)}\n`);
      return;
    }

    let composed = null;
    if (!options.skipCompose) {
      await assertProjectUnmodified(options);
      composed = await runCompose(options);
    }
    const projectRoot = await readProjectRoot(options);
    const needsDeliveryCheck = options.command === "render" || options.command === "all";
    const editorialChangedFiles = needsDeliveryCheck && options.skipCompose ? await changedProjectFiles(projectRoot) : [];
    const deliveryOptions = { ...options, editorialPlanStale: editorialChangedFiles.length > 0, editorialChangedFiles };
    const editPlan = needsDeliveryCheck ? await readEditPlan(projectRoot, options.requireMature) : null;
    if (options.requireMature) assertEditorialMature(editPlan, deliveryOptions);
    let check = null;
    if (options.command === "preview") {
      const statePath = path.join(outputRoot, ".state", "video-editing-compose-preview.json");
      const existing = await readManagedPreview(statePath, projectRoot);
      if (existing && (!options.port || options.port === existing.port)) {
        const signature = await projectContentSignature(projectRoot);
        if (existing.project_signature === signature) check = await readSavedCheckReport(options, outputRoot);
        if (!check) await stopPreview(options, projectRoot, outputRoot);
      }
    }
    if (!check) check = await runCheck(options, projectRoot, outputRoot);
    if (composed) await refreshComposeManifest(projectRoot);
    let preview = null;
    let rendered = null;
    let delivery = null;
    if (options.command === "preview" || options.command === "all") preview = await startPreview(options, projectRoot, outputRoot);
    if (options.command === "render" || options.command === "all") rendered = await renderProject(options, projectRoot, outputRoot);
    if (rendered) delivery = await writeDeliveryReport(deliveryOptions, outputRoot, editPlan, rendered.qc, rendered);
    const qcFailed = rendered?.qc?.status === "failed";
    const strictDeliveryFailed = strictDeliveryGateFailed(options, delivery);
    const operationFailed = qcFailed || strictDeliveryFailed;
    const editorialWarnings = editorialDeliveryWarnings(delivery);
    const warningList = [...(composed?.warning_list || []), ...(check?.warning_list || []), ...(rendered?.qc?.warning_list || []), ...editorialWarnings];
    const resultError = qcFailed
      ? { code: "QUALITY_CHECK_FAILED", stage: "quality_check", message: "Rendered artifact failed structural quality checks", details: rendered.qc.findings }
      : strictDeliveryFailed
        ? { code: "DELIVERY_GATE_FAILED", stage: "delivery_gate", message: "Rendered artifact is not ready for final delivery", details: { review_reasons: delivery.review_reasons, technical_findings: delivery.technical.findings } }
        : null;
    process.stdout.write(`${JSON.stringify({
      schema_version: SCHEMA_VERSION,
      status: operationFailed ? "failed" : "success",
      operation: options.command,
      message: qcFailed ? "Video rendered but failed final quality checks" : strictDeliveryFailed ? "Video rendered but still requires delivery review" : rendered ? "Preview project checked, rendered, and quality checked" : preview ? "Preview project checked and server started" : check.warning_list.length ? "HyperFrames check passed with warnings" : "HyperFrames check passed",
      preview_url: preview?.url || null,
      output_path: rendered?.output_path || null,
      output_format: rendered?.format || options.format,
      timeline_path: composed?.timeline_path || relative(options.root, path.resolve(options.root, options.output, "project", "edit_timeline.json")),
      edit_plan_path: composed?.edit_plan_path || relative(options.root, path.resolve(options.root, options.output, "project", "edit_plan.json")),
      analysis_path: composed?.analysis_path || relative(options.root, path.resolve(options.root, options.output, "report", "media_analysis.json")),
      report_path: options.command === "check" ? check.report_path : composed?.report_path || relative(options.root, path.resolve(options.root, options.output, "report", "validate_report.md")),
      qc_report_path: rendered?.qc_report_path || null,
      delivery_report_path: delivery?.report_path || null,
      warning_list: warningList,
      error: resultError,
      details: { check, preview, rendered, delivery },
    }, null, options.json ? 2 : 0)}\n`);
    if (operationFailed) process.exitCode = 5;
  } catch (error) {
    const details = errorObject(error);
    process.stdout.write(`${JSON.stringify({ schema_version: SCHEMA_VERSION, status: "failed", operation: options?.command || "unknown", message: "HyperFrames operation failed", preview_url: null, output_path: null, timeline_path: null, edit_plan_path: null, analysis_path: null, report_path: null, qc_report_path: null, delivery_report_path: null, warning_list: [], error: details }, null, options?.json ? 2 : 0)}\n`);
    if (options?.debug) console.error(error.stack);
    process.exitCode = 4;
  }
}

if (require.main === module) main();

module.exports = { assertCompatibleNodeRuntime, assertEditorialMature, assertProjectUnmodified, buildDeliveryReport, canonicalProjectContent, changedProjectFiles, choosePort, findExecutableUnder, hyperframesArgs, hyperframesEnv, isExpectedBlackFade, parseArgs, parseFreezeIntervals, parseHyperframesCheckOutput, readManagedPreview, resolveMediaExecutable, resolveOutputPath, resolvePreviewBrowserGpuMode, startPreview, strictDeliveryGateFailed, studioRenderFiles, stopPreview, syncStudioExport, waitForPort, waitForPreviewStable, waitForProcessClosed, warmPreviewServer, watchStudioExports };
