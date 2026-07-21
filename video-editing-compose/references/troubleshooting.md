# Troubleshooting

## Render exits during video frame extraction

Use Node 22 for HyperFrames 0.7.64. Node 24 can exit during the `Extracting video frames` stage without returning a useful renderer error. The wrapper returns `NODE_RUNTIME_UNSUPPORTED` before preview or render on Node 24+. Use `VIDEO_EDITING_ALLOW_UNSUPPORTED_NODE=1` only to test a newer runtime deliberately.

## Dependency checks

### `DEPENDENCY_MISSING`

Run `node scripts/validate.js --root <project> --json`. Install a modern FFmpeg build that provides both `ffmpeg` and `ffprobe`, then ensure the binary directory is on `PATH`. Current HyperFrames releases require Node.js 22 or newer.

### NVENC unavailable

Treat `h264_nvenc` as an explicit requirement. The renderer performs a real one-frame capability probe and returns `ENCODER_UNAVAILABLE` instead of silently selecting QSV or CPU. Update the NVIDIA driver, choose `--encoder auto`, or use `--encoder libx264`.

### `ENCODER_MISMATCH`

The rendered MP4 did not use the requested CPU or NVENC encoder. Keep the artifact and render log for diagnosis. Use `auto` only when the exact GPU backend does not matter.

## Input failures

### `INVALID_SHOT_LIST`

Check JSON syntax, duplicate IDs, continuous order, positive durations, and supported transition names. Compare the payload with `input_spec.md`.

### `ASSET_MISSING`

Check paths relative to `--root`. Do not pass absolute paths. Use strict mode for production; use lenient mode only when placeholders are acceptable.

### `MEDIA_INVALID`

Run ffprobe on the named file. Replace corrupt or zero-duration media. A still image has no duration and is valid when its decoder stream is readable.

### `INVALID_VISUAL_TRIM`

Keep `visual_in` at or after zero and `visual_out` after it but within the probed video duration. Do not set trim points on still images. When a bounded range is shorter than the shot, use freeze rather than loop or extend `visual_out`.

### `INVALID_AUTO_TRIM` or `INVALID_AUTO_TRIM_RANGE`

Use a boolean `auto_trim`, choose only `balanced`, `action`, or `stable`, and keep the optional search range inside the probed video duration. Remove explicit `visual_in` and `visual_out` when automatic selection should run; explicit trim points intentionally take precedence.

### `AUTO_TRIM_LOW_CONFIDENCE_REVIEW`

Inspect the ranked candidates under `shots[].visual.auto_trim` in `output/report/media_analysis.json`. Choose a candidate manually with `visual_in` and `visual_out`, narrow the search range, or change the strategy. Do not clear the review flag without watching the selected range in context.

### Neural narration is unavailable

Install `edge-tts` in the selected Python environment or point `VIDEO_EDITING_EDGE_TTS_PYTHONPATH` at a local target installation. Run `narrate.js --engine edge` when a neural voice is mandatory. The default `auto` mode may use `Microsoft Huihui Desktop` on Windows and returns `NEURAL_TTS_UNAVAILABLE` so that downgrade is visible.

### `INVALID_STYLE_PROFILE`

Validate `input/style/style_profile.json` as UTF-8 JSON. Keep BGM and other asset paths relative to the project root. Invalid numeric values are bounded to safe ranges, but a missing explicitly configured profile or BGM is an error.

## Timing failures

### Narration is longer than the planned shot

Keep the default `voice` timing policy so the shot extends. Select `storyboard` only when truncation has been explicitly approved.

### Short source video

Use the default last-frame freeze. Mark a genuinely seamless asset with `loopable: true`; do not loop arbitrary footage because the boundary jump is visible.

### Transition changed the expected total

Read `edit_timeline.json`, not the upstream timestamps. The compiler preserves spoken-track duration and models transitions as visual overlap over the previous held tail.

## Mix and subtitle failures

### BGM does not duck under narration

Confirm `style.audio.ducking` is true and narration clips contain audible signal. Inspect `output/project/assets/audio/master_mix.wav` and `output/report/audio_mix_report.json`. Lower `ducking_threshold`, raise `ducking_ratio`, shorten `ducking_attack_ms`, or lengthen `ducking_release_ms` in small steps; extreme values make music pump audibly.

### Processed dialogue sounds metallic or dull

Change `dialogue_profile` from `clean` to `natural` or `none`. `clean` intentionally applies FFT denoise and de-essing and is only appropriate for noisy recordings. Neural or already-mastered narration usually needs `none` or `natural`.

### Music or effects start or end abruptly

Set `bgm_fade_in_ms`, `bgm_fade_out_ms`, and `sfx_fade_ms` in the style profile. Read the effective clamped values in `audio_mix_report.json`; a requested fade cannot exceed half of the affected clip.

### Subtitle is missing or clipped

Check the shot's `subtitle_enabled`, the profile's `subtitle.enabled`, and the generated `.hf-subtitle` element in `output/project/compositions/<shot_id>.html`. Reduce `font_size_ratio`, increase `bottom_ratio`, or shorten the subtitle; do not encode instructions or timing metadata into subtitle text.

Editable titles use `.hf-title-overlay` in the same shot composition. Keep `overlay_start` inside the shot and shorten long titles when `TITLE_DENSE_REVIEW` appears.

When `TITLE_SUBTITLE_REPETITION_REVIEW` appears, remove the title phrase from the subtitle or rewrite the title as a thematic heading. Do not make viewers read the same line simultaneously in two visual hierarchies.

### Subtitle or logo doubles during a transition

Inspect the source visual. Burned-in text and branding belong to the video layer, so overlapping fade, slide, and zoom transitions show both adjacent copies. Use clean visual plates with editable HyperFrames subtitle layers. When a permanent source logo cannot be removed, use a cut or a short restrained fade instead of a long spatial transition.

## HyperFrames failures

### Preview does not start

Read `output/log/preview.log`. The launcher reuses a healthy managed preview and otherwise tries ports 3002, 3003, and 3004. Stop the project preview with `hyperframes.js stop`; the launcher records the Preview and Studio-export watcher PIDs under `output/.state` and waits for the port to close.

Codex desktop and some CI command sandboxes reclaim detached child processes when a shell command returns. Use `hyperframes.js preview --foreground` there and keep the yielded terminal session alive. Use the default background mode in a normal local terminal or persistent pipeline runner.

On Windows, the launcher passes FFmpeg paths directly and stores XDG state, configuration, font cache, and frame cache below `output`. This avoids non-UTF-8 `where.exe` path decoding and prevents HyperFrames from writing to the user profile. It prefers a pinned 0.7.64 CLI in `HYPERFRAMES_CLI_PATH`, `.tools/hyperframes`, or the workspace npm cache before falling back to `npx`.

### Studio `Export` reports 503 or cannot reach the render server

Treat these as different failures. `Could not reach render server` means the preview process is no longer listening; restart it with `hyperframes.js preview` and reload Studio. `Server error (503)` commonly means the Studio process could not find FFmpeg even though an earlier CLI render succeeded. Read `output/log/preview.log` and inspect the response body. The launcher resolves `ffmpeg` and `ffprobe` from `HYPERFRAMES_FFMPEG_PATH`, `.tools/ffmpeg`, or `PATH`, injects their bin directory into the Studio process, and reports `details.preview.studio_export_ready: true` only when both tools are available.

The launcher forces Studio to one low-memory worker and one concurrent render. A watcher copies each completed MP4, WebM, or MOV Studio export to `output/preview/preview_draft.*`, runs final QC, and writes `output/report/studio_export_result.json`. Read `output/log/studio-export.log` when the Studio render succeeds but delivery synchronization fails; run `hyperframes.js sync` to retry the latest completed export.

### Black media in preview or render

Confirm every `<video>` and `<audio>` is a direct child of the root in `output/project/index.html`. Do not move media into `compositions/*.html`.

### `check` passes but a scene is blank

Inspect the generated midpoint snapshots. Static checks cannot detect every decode or sub-composition mount failure.

### Render fails

Read `output/log/render.log`. Keep `output/project` and normalized assets intact, fix the failed input, and rerun; content hashes reuse unaffected assets.

### `PROJECT_HAS_MANUAL_EDITS`

The generated project differs from `.compose-manifest.json`. HyperFrames formatting performed during the same compose invocation is automatically baselined after `check`; later differences are treated as Studio/manual edits. Use `--skip-compose` to render current edits. Use `--force` only when the user explicitly approves rebuilding from upstream inputs.

### Studio scrubbing or thumbnails are slow

Confirm `output/project/assets/proxy/video/` exists and inspect `output/report/preview_proxy_report.json`. For an existing edited project, run `compose.js --preview-proxies-only`, stop the managed preview, and start it again. The default 540x960/24fps proxy for a 1080x1920 master reduces decoded pixels by 75% while final export still uses the 1080x1920/30fps master. On Windows, the launcher uses D3D11 hardware graphics for Studio when Edge or Chrome is available; set `VIDEO_EDITING_PREVIEW_GPU_MODE=software` only when the graphics driver is unstable. Avoid leaving multiple stale Studio tabs open because each Edge renderer and thumbnail worker consumes memory. Static `src` and `data-master-src` must reference `assets/video/`; `data-preview-src` must reference the content-addressed proxy. In the live Studio iframe, `document.documentElement.dataset.hfMediaMode` should be `proxy`.

Solid red, green, or blue clips after switching between projects on the same preview port indicate stale browser media cache. Regenerate content-addressed proxies and reload Studio. Current proxy filenames contain a 12-character digest; unhashed names such as `shot_002.mp4` are legacy proxies and must not be referenced by `index.html`.

### HyperFrames check reports warnings

Read `output/report/hyperframes_check.json`; the launcher preserves lint, runtime, layout, motion, and contrast findings instead of reducing a zero-exit check to an empty warning list. A `clip_media_fit` warning on `audio-master` means the mixed WAV does not cover the declared timeline. Recompose with the current sample-count-based master mix so the output is padded and trimmed to the exact target sample count.

### `OUTPUT_OUTSIDE_ROOT` or format mismatch

Place every destination below the configured output directory. Match `.mp4`, `.webm`, `.mov`, or `.gif` to `--format`; provide an extensionless directory for `png-sequence`.

### `OUTPUT_EXISTS`

A PNG-sequence directory already exists. Choose another destination, or use `--force` only when replacing every frame in that generated directory is intentional.

## Final quality checks

### `QUALITY_CHECK_FAILED`

Open `output/report/qc_report.md`. Dimension, fps, duration drift over 100ms, and missing audio are structural failures. The rendered file is retained for diagnosis.

Black, freeze, silence, and loudness findings are warnings because they can be intentional. Review their exact intervals before changing media. Static-image freezes are marked as expected and do not generate a freeze warning.

## Resource pressure

This workstation has 16GB RAM and an 8GB RTX 4060 Laptop GPU. Keep one render and one transcode active. Close memory-heavy applications when available RAM falls below 4GB. Keep at least 10GB free on the project drive; clean `output/.tmp` and stale cache entries before deleting source or timeline artifacts.
