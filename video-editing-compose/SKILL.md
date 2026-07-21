---
name: video-editing-compose
description: Analyze and finalize storyboards, narration text or audio, long-form source footage, images, subtitles, editable title overlays, music, sound effects, and optional rough cuts into a style-consistent editable HyperFrames project and MP4, WebM, MOV, GIF, or PNG-sequence output. Use for neural narration generation, dialogue cleanup and compression, configurable music ducking and fades, automatic source in/out candidate selection, manual source trimming, source-motion and narration-signal analysis, complete video assembly, shot and audio synchronization, rough-cut refinement, transition and pacing optimization, style unification, preview regeneration, timeline updates, final rendering, and export. Normalize media, compare rough-cut timing and beat intent, create an evidence-based editorial edit plan, mix audio, protect manual edits, render, run format-aware final quality checks, and return structured results.
---

# Video Editing Compose

Build the terminal composition stage of an AI short-video pipeline. Keep the generated project editable and make every run reproducible from the input manifest.

## Resolve paths

Treat the command working directory as `PROJECT_ROOT`. Keep all inputs, outputs, caches, logs, and generated HyperFrames files below it. Resolve `SKILL_DIR` from this `SKILL.md`; invoke adjacent scripts by absolute path and pass `--root PROJECT_ROOT`.

Read [references/input_spec.md](references/input_spec.md) before integrating a new upstream producer, adding style/audio tracks, or using direct JSON input. Read [references/troubleshooting.md](references/troubleshooting.md) after any dependency, probe, mix, preview, render, or QC failure.

## Choose an operation

- Validate only: run `node <SKILL_DIR>/scripts/validate.js --root <PROJECT_ROOT> --json`.
- Generate missing or revised narration from shot `narration` text: run `node <SKILL_DIR>/scripts/narrate.js --root <PROJECT_ROOT> --json`. The default `auto` engine prefers `zh-CN-XiaoxiaoNeural` through `edge-tts` and falls back to Windows speech. Use `--force` only to replace existing narration files; staged generation and decode validation preserve the old file on failure. Use `--engine edge` when neural voice is required and fallback is unacceptable, and inspect `output/report/narration_report.json` for the actual engine and media metadata.
- Analyze source media without composing: run `node <SKILL_DIR>/scripts/analyze.js --root <PROJECT_ROOT> --json`. This writes exposure, contrast, stability, motion, internal-cut, automatic trim candidates, narration-signal, silence, subtitle-density, and pacing recommendations to `output/report/media_analysis.json`.
- Compose or update the timeline: run `node <SKILL_DIR>/scripts/compose.js --root <PROJECT_ROOT> --json`. If the generated project has manual edits, this stops instead of overwriting them; use `--force` only after explicit approval to discard those edits.
- Start or refresh preview: compose first, then run `node <SKILL_DIR>/scripts/hyperframes.js preview --root <PROJECT_ROOT> --json`. Composition creates cached low-resolution H.264 proxies for Studio while retaining master media for render. In Codex or another command sandbox that reclaims background children, add `--foreground` and keep that terminal session alive. Repeated starts reuse the managed project preview. Treat Studio export as ready only when `details.preview.studio_export_ready` and `details.preview.studio_export_sync.enabled` are true.
- Render a draft: compose first, then run `node <SKILL_DIR>/scripts/hyperframes.js render --root <PROJECT_ROOT> --json`.
- Render the final review version: run `node <SKILL_DIR>/scripts/hyperframes.js render --root <PROJECT_ROOT> --quality high --json`.
- Render a final delivery only after all editorial flags are resolved: run `node <SKILL_DIR>/scripts/hyperframes.js render --root <PROJECT_ROOT> --quality high --require-mature --json`. This stops before rendering when `edit_plan.json` is not mature and review-free.
- Render manual Studio edits without recomposing: run `node <SKILL_DIR>/scripts/hyperframes.js render --root <PROJECT_ROOT> --skip-compose --quality high --json`.
- Choose an export format with `--format mp4|webm|mov|gif|png-sequence`. Match `--output-file` to the format; use a directory without an extension for PNG sequences.
- Run the complete automatic path: run `node <SKILL_DIR>/scripts/hyperframes.js all --root <PROJECT_ROOT> --json`.
- Stop a preview started by this skill: run `node <SKILL_DIR>/scripts/hyperframes.js stop --root <PROJECT_ROOT> --json`.
- Optimize an existing manually edited project without recomposing it: run `node <SKILL_DIR>/scripts/compose.js --root <PROJECT_ROOT> --preview-proxies-only --json`, then restart preview. This preserves Studio IDs and editable markup, backs up `index.html`, and only injects proxy bindings.
- Synchronize the latest Studio-button export manually when its watcher was not running: run `node <SKILL_DIR>/scripts/hyperframes.js sync --root <PROJECT_ROOT> --json`.

Use `--mode strict` by default. Use `--mode lenient` only when the user or pipeline explicitly permits placeholders for isolated missing assets. Never silently skip a shot because that shifts all downstream timing.

Keep every render below the configured `output/` directory. Use `--encoder libx264` for deterministic CPU output, `--encoder h264_nvenc` only for MP4 and only when an actual NVENC probe succeeds, and `--encoder auto` when any available GPU encoder is acceptable. For non-MP4 formats, `libx264` means CPU-only rendering while the selected container determines the actual codec.

## Enforce the timing contract

1. Sort by continuous `order`; reject duplicate IDs and invalid durations.
2. Treat `duration` as the planned minimum. Let narration longer than the plan extend the shot. Pad shorter narration with silence. Never truncate spoken narration unless `--timing-policy storyboard` is explicitly requested.
3. Compile all timing internally in integer milliseconds and quantize visual boundaries to the target frame rate.
4. Interpret `transition` as the transition into the current shot. Normalize `none` to `cut`.
5. Cap a transition at one third of the shorter adjacent shot when the requested value exceeds half of either shot.
6. Merge a sub-500ms non-opening shot into the preceding visual segment while preserving its audio and source-shot identity in `edit_timeline.json`. Extend an opening shot to 500ms because no previous segment exists.
7. Apply 30ms audio boundary fades. Fade the final picture and audio over the last configurable second.
8. Apply `visual_in` and optional `visual_out` before normalization so multiple shots can reference different ranges of the same long source. Analyze only the selected range, include trim points in cache keys, and reject ranges outside the source duration.
9. For a long untrimmed video, set `auto_trim: true` and choose `balanced`, `action`, or `stable` with `auto_trim_strategy`. Search the optional `auto_trim_search_in` / `auto_trim_search_out` range at low resolution, rank up to three windows by exposure, contrast, motion fit, stability, sample coverage, and internal cuts, then apply the best window. Explicit `visual_in` or `visual_out` always disables automatic selection.

## Apply finalization rules

1. Load `input/style/style_profile.json` when present. Use its visual grade, subtitle typography, transition easing, BGM level, ducking, SFX level, and loudness target for every shot.
2. Preserve `character_id` and `style_id` metadata. Warn when an enforced project `style_id` does not match; do not claim to repair character identity in the editor.
3. Render `subtitle`, or narration by default, as editable HyperFrames text layers. Honor shot-level `subtitle_enabled: false`.
4. Place subtitle layers inside their shot sub-compositions, use full-width safe-area padding, and keep the root timeline free of dense caption tracks.
5. Require clean visual plates without burned-in subtitles when editable subtitles or overlapping transitions are used. If upstream text cannot be removed, prefer cuts and flag the duplication risk for review.
6. Render `overlay_kicker` and `overlay_title` as editable shot-local title layers. Keep them separate from subtitles, constrain them to top-left, top-center, or center positions, and flag excessive title text for review.
7. Always create one deterministic master mix so narration clips receive consistent loudness. Keep `dialogue_profile: none` for already-mastered audio, use `natural` for conservative filtering and compression, and use `clean` only for recordings that need FFT denoise and de-essing. Add boundary fades to BGM and SFX when configured; expose ducking threshold, ratio, attack, and release instead of hiding fixed values. Loop and duck BGM under narration before limiting peaks and normalizing loudness. Preserve the applied chain in `output/report/audio_mix_report.json`. Accept narration-only delivery unless the style explicitly sets `audio.require_texture: true`.
8. Treat the final QC report as part of the deliverable. Fail structural checks for duration, dimensions, fps, or missing audio; return warnings for black, frozen, silent, loud, or clipping-prone intervals.
9. When `input/rough_cut/rough_cut.json` exists, use it as an advisory reference for pacing, beat alignment, keep/drop intent, transition hints, and editor notes. Preserve complete narration and valid media timing when rough-cut timestamps conflict with them, and expose the conflict for review instead of silently following it.
10. Analyze source media before composition. Use measured exposure, contrast, stability, motion, internal cuts, audio signal/peak/mean/silence, subtitle density, and duration variation to produce per-shot recommendations. Treat missing expected narration as a blocking review issue and uniform four-shot-or-longer timing as an unresolved pacing issue; do not infer maturity from a valid manifest alone.
11. Keep automatic trim evidence in `media_analysis.json` and `edit_plan.json`. Require review when the selected window has confidence below `0.55` or no sampled candidate can be scored; do not let `--require-mature` approve an uncertain automatic selection.
12. Treat `output/project/edit_plan.json` as the editorial decision layer. Review it before calling a draft mature: it explains pacing, shot timing, source trim, rough-cut drift, beat alignment, transition and title choices, source-media analysis, recommended durations, subtitle density, audio texture, style continuity, shot-level review flags, `editorial_actions`, `editorial_score`, and `maturity_level`.
13. Treat `output/report/delivery_report.json` as the final delivery gate. Call an artifact ready only when editorial review is current and clear and technical QC passes; use `review` for stale manual-edit plans, unresolved editorial flags, or QC warnings and `blocked` for structural QC failures. With `--require-mature`, return failure whenever the delivery report is not `ready`.

## Preserve HyperFrames invariants

- Keep every `<video>` and `<audio>` as a direct child of the root in `output/project/index.html`.
- Keep video muted and carry sound in separate audio elements.
- Use shot sub-compositions only for editable overlays; do not put media inside them.
- Keep every media path local. Do not use render-time network requests, wall clocks, or unseeded randomness.
- Run `hyperframes check` before preview or render, preserve its lint/runtime/layout/contrast findings in `output/report/hyperframes_check.json`, then refresh the generated-file baseline only for a project composed in that same invocation. Never baseline pre-existing Studio edits.
- Preserve generated source and intermediate assets after failure. Compare `.compose-manifest.json` before recomposing so Studio edits are never silently replaced.

## Return results

Keep stdout machine-readable when `--json` is set; send progress and diagnostics to stderr. Return one result object with `schema_version`, `status`, `operation`, `message`, `preview_url`, `output_path`, `output_format`, `timeline_path`, `edit_plan_path`, `analysis_path`, `report_path`, `qc_report_path`, `delivery_report_path`, `warning_list`, and `error`. Record the actual output encoder under `details.rendered.actual_encoder` and the combined delivery state under `details.delivery`.

On failure, include a stable error `code`, the failed `stage`, and concise remediation. Do not expose a raw stack unless `--debug` is supplied.

## Machine profile defaults

Use Node 22 for HyperFrames preview and rendering; HyperFrames 0.7.64 is blocked on Node 24+ because its video-frame extraction can exit without diagnostics. Set `VIDEO_EDITING_ALLOW_UNSUPPORTED_NODE=1` only for deliberate compatibility testing. Use conservative defaults for the current Windows workstation: one HyperFrames render, one FFmpeg transcode at a time, four concurrent ffprobe inspections, Studio proxies capped at 960 pixels on the long edge and 24fps, hardware-accelerated Studio preview when Edge or Chrome is available, a 720x1280 draft render, and a 1080x1920 review render at 30fps. Override preview graphics with `VIDEO_EDITING_PREVIEW_GPU_MODE=software|auto|hardware` when troubleshooting. Prefer `auto` only when encoding hardware variability is acceptable; use `libx264` for deterministic delivery. Keep temporary files in `output/.tmp`, not the system drive.
