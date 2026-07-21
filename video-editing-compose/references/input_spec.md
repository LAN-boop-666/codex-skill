# Input and output contract

## Contents

1. Directory layout
2. Shot list
3. Timing rules
4. Style profile
5. Media rules
6. Direct input
7. Export formats
8. Output objects

## Directory layout

Resolve every path relative to the project root supplied with `--root`:

```text
input/
  shots/shot_list.json
  style/style_profile.json  # optional project-wide finalization profile
  rough_cut/rough_cut.json   # optional reference edit and beat map
  audio/shot_001.mp3
  audio/bgm.mp3             # optional background music
  audio/shot_002_sfx.wav    # optional shot sound effect
  audio/full_audio.mp3        # optional audit track
  visual/shot_001.mp4
output/
  preview/preview_draft.mp4
  project/edit_timeline.json
  project/edit_plan.json
  report/media_analysis.json
  report/media_analysis.md
  report/narration_report.json
  report/audio_mix_report.json
  report/validate_report.md
  report/qc_report.md
  report/qc_report.json
  log/render.log
```

Reject absolute input paths and paths that escape the project root. Accept spaces, non-ASCII names, and both slash styles.

Keep render destinations below the configured `output/` directory. Reject traversal, absolute destinations, and format/extension mismatches.

## Shot list

Accept either a JSON array or a versioned envelope:

```json
{
  "schema_version": "1.0",
  "settings": {
    "width": 1080,
    "height": 1920,
    "fps": 30,
    "audio_sample_rate": 48000,
    "timing_policy": "voice",
    "missing_asset_policy": "error",
    "short_visual_policy": "freeze",
    "style_profile": "input/style/style_profile.json",
    "rough_cut": "input/rough_cut/rough_cut.json"
  },
  "shots": []
}
```

Each shot supports:

| Field | Required | Contract |
| --- | --- | --- |
| `shot_id` | yes | Unique `shot_` plus at least three digits |
| `order` | yes | Integer sequence starting at 1 without gaps |
| `duration` | yes | Planned seconds, finite and greater than zero |
| `start_time` | compatibility | Upstream timestamp; validated but recomputed for final output |
| `end_time` | compatibility | Must agree with start plus duration within 100ms |
| `narration` | yes | Spoken text; may be empty only for an intentional silent shot |
| `audio_clip` | optional | Relative path; defaults to `input/audio/<shot_id>.mp3` |
| `visual_asset` | optional | Relative path; otherwise search supported extensions by ID |
| `visual_in` | optional | Source-video in point in seconds; defaults to zero |
| `visual_out` | optional | Source-video out point in seconds; must be after `visual_in` and within the source |
| `auto_trim` | optional | Set true to select an in/out range automatically for an untrimmed video; default false |
| `auto_trim_strategy` | optional | `balanced`, `action`, or `stable`; default `balanced` |
| `auto_trim_search_in` | optional | Non-negative start of the automatic search range in seconds; default zero |
| `auto_trim_search_out` | optional | End of the automatic search range in seconds; defaults to source duration |
| `transition` | optional | `none`, `cut`, `fade`, `slide`, or `zoom`; default `cut` |
| `transition_duration` | optional | Seconds; default `0.3`, zero for cuts |
| `visual_fit` | optional | `cover` or `contain`; default `cover` |
| `loopable` | optional | Permit looping a short source video; default false |
| `subtitle` | optional | Editable subtitle text; defaults to narration when enabled by the style profile |
| `subtitle_enabled` | optional | Disable subtitles for this shot when false |
| `overlay_kicker` | optional | Small editable heading above the shot title; maximum 40 characters |
| `overlay_title` | optional | Editable shot title; maximum 80 characters |
| `overlay_position` | optional | `top_left`, `top_center`, or `center`; defaults to `top_left` |
| `overlay_start` | optional | Local title start in seconds; defaults to zero |
| `overlay_duration` | optional | Title visibility in seconds; defaults to the shorter of 2.2 seconds or shot duration |
| `sound_effect` | optional | Relative audio path for a shot-level effect |
| `sound_effect_start` | optional | Effect offset in seconds from the shot start |
| `sound_effect_volume` | optional | Linear gain from 0 to 2; defaults to the style profile |
| `style_id` | optional | Upstream visual-style identifier used for continuity validation |
| `character_id` | optional | Upstream character identifier preserved in the final timeline |

`duration`, `start_time`, and `end_time` may contain decimals, but the compiler converts them to integer milliseconds and output frames. `edit_timeline.json` is the authoritative final timing artifact.

Generate narration before validation when `audio_clip` files do not yet exist:

```powershell
node <SKILL_DIR>/scripts/narrate.js --root <PROJECT_ROOT> --engine edge --voice zh-CN-XiaoxiaoNeural --rate=+2% --pitch=-2Hz --json
```

`edge-tts` is optional and network-backed. Install it in the active Python environment or expose its package directory with `VIDEO_EDITING_EDGE_TTS_PYTHONPATH`. The `auto` engine falls back to Windows speech and reports `NEURAL_TTS_UNAVAILABLE`; use `--engine edge` to fail instead of accepting that fallback. Existing files are preserved unless `--force` is supplied.

## Timing rules

- `voice` policy: keep the planned duration when narration is shorter; extend the shot when narration is more than 100ms longer.
- `storyboard` policy: keep planned duration, pad short narration, and trim long narration only after explicit selection.
- Schedule narration without overlap. Let an incoming visual transition overlap the held tail of the previous visual without overlapping spoken tracks.
- Preserve every source shot in the timeline. A short-shot visual merge does not discard its narration or provenance.
- Quantize visual starts and ends to the nearest frame. Keep audio placement in integer milliseconds.

## Rough cut reference

Provide `input/rough_cut/rough_cut.json` when the user supplies a rough cut, editor notes, or beat map. Override the path with `settings.rough_cut`.

```json
{
  "notes": "Use the rough cut for pacing, but keep narration complete.",
  "beat_markers": [0, 1.4, 2.8, 4.2],
  "shots": [
    {
      "shot_id": "shot_001",
      "start_time": 0,
      "end_time": 1.4,
      "keep": true,
      "priority": 2,
      "beat_marker": 0,
      "transition": "cut",
      "note": "opening lock"
    }
  ]
}
```

Rough cut fields are advisory. The compiler still preserves narration and validates final media normally. `edit_plan.json` reports drift from rough cut start/end times, whether a source shot was marked `keep: false`, distance from the nearest beat marker, transition hints, and shot notes. Use these findings for precision trimming or manual review instead of blindly matching a rough cut that may contain unfinished timing.

## Style profile

Use `input/style/style_profile.json` to apply one finalization policy to the project. All fields are optional:

```json
{
  "visual": {
    "brightness": 0,
    "contrast": 1.05,
    "saturation": 0.95,
    "gamma": 1,
    "sharpness": 0.2,
    "style_id": "cinematic-v1",
    "enforce_style_id": true
  },
  "subtitle": {
    "enabled": true,
    "use_narration": true,
    "font_family": "Microsoft YaHei, sans-serif",
    "font_size_ratio": 0.045,
    "font_weight": 700,
    "color": "#FFFFFF",
    "background": "rgba(0,0,0,0.42)",
    "bottom_ratio": 0.07,
    "max_width_ratio": 0.88
  },
  "title": {
    "font_family": "Microsoft YaHei, sans-serif",
    "title_size_ratio": 0.05,
    "kicker_size_ratio": 0.019,
    "color": "#FFFFFF",
    "kicker_color": "#A8E8DD",
    "accent_color": "#76D7C4",
    "top_ratio": 0.085,
    "side_ratio": 0.065,
    "max_width_ratio": 0.5
  },
  "audio": {
    "bgm": "input/audio/bgm.mp3",
    "bgm_volume": 0.18,
    "bgm_fade_in_ms": 500,
    "bgm_fade_out_ms": 1200,
    "sfx_volume": 0.7,
    "sfx_fade_ms": 15,
    "ducking": true,
    "ducking_threshold": 0.03,
    "ducking_ratio": 8,
    "ducking_attack_ms": 20,
    "ducking_release_ms": 350,
    "dialogue_profile": "natural",
    "require_texture": false,
    "target_lufs": -16,
    "true_peak_db": -1.5
  },
  "transition": {
    "easing": "cubic-bezier(0.2, 0.7, 0.2, 1)"
  }
}
```

The visual controls apply the same bounded FFmpeg grade to every normalized shot. They improve technical consistency but do not replace upstream character or scene generation. When BGM or SFX is configured, the compiler writes `assets/audio/master_mix.wav` and the HyperFrames project uses that synchronized master track. Narration-only edits are valid by default; set `audio.require_texture: true` only when the selected format or style requires BGM or SFX.

Audio v2 remains backward-compatible: `dialogue_profile` defaults to `none`, and BGM/SFX fade durations default to zero. Use `natural` for a conservative 65Hz high-pass, 17kHz low-pass, and mild compression. Use `clean` only for noisy speech; it adds FFT denoise, de-essing, a narrower voice band, and stronger compression. Do not apply `clean` to already-mastered narration without listening for metallic artifacts. BGM fade values are clamped to half the timeline at mix time, SFX fades are clamped to half each effect, and ducking values stay inside FFmpeg's valid sidechain-compressor ranges.

`audio_mix_report.json` records the selected dialogue profile, dialogue clip count, BGM source duration, volume, fades, ducking parameters, SFX count and fades, loudness target, and true-peak target. Use it to audit the chain actually applied to the master mix.

Title controls apply to `overlay_title` and `overlay_kicker` without changing subtitle typography. The editor flags a title repeated inside the subtitle as `TITLE_SUBTITLE_REPETITION_REVIEW`; keep the title thematic and the subtitle faithful to spoken narration.

### Studio preview proxies

Configure lightweight real-time preview under `settings.preview`:

```json
{
  "preview": {
    "enabled": true,
    "max_dimension": 960,
    "fps": 24
  }
}
```

The compiler caches H.264 proxies below `output/project/assets/proxy/video/`. Proxy filenames include a content-and-settings digest so browser caches cannot mix assets from projects that reuse the same localhost port and shot IDs. Each video keeps the normalized master in static `src` and `data-master-src` so every HyperFrames render compiler reads full-quality media. The interactive Studio preview route switches the live browser element to `data-preview-src`; exports never depend on that browser-only swap. Disabling proxies is supported but is not recommended for multi-shot 1080x1920 projects on memory-constrained workstations. Run `compose.js --preview-proxies-only` to add or refresh proxies without replacing existing editable Studio markup. The command writes `output/report/preview_proxy_report.json` and backs up the original HTML under `output/.tmp`.

Subtitle clips live in their corresponding `compositions/shot_*.html` files with shot-local timing. Their containers span the full composition width and use symmetric safe-area padding derived from `subtitle.max_width_ratio`; do not center them with `left: 50%` and `translateX`, which can clip long text at portrait edges.

## Media rules

Accept audio that FFmpeg can decode. Normalize intermediates to 48kHz stereo PCM WAV and encode the review MP4 audio as AAC 48kHz.

Accept `.mp4`, `.mov`, `.mkv`, `.webm`, `.png`, `.jpg`, `.jpeg`, and `.webp`. Normalize visual intermediates to the target dimensions, constant frame rate, square pixels, H.264, and `yuv420p`.

For a known range in a long source video, set `visual_in` and `visual_out` instead of manually creating a pre-trimmed file. Motion and scene-cut analysis use only that selected range. The selected range may be shorter than the shot under the normal freeze policy. A bounded `visual_out` range cannot be looped; extend the range or use freeze so the intended out point remains meaningful.

For an untrimmed source, opt in to deterministic candidate search:

```json
{
  "visual_asset": "input/visual/interview_broll.mp4",
  "auto_trim": true,
  "auto_trim_strategy": "balanced",
  "auto_trim_search_in": 12,
  "auto_trim_search_out": 75
}
```

The analyzer samples the search range at two frames per second and scores fixed-duration windows using exposure, contrast, strategy-specific motion, luma stability, sample coverage, and internal scene cuts. `action` favors purposeful motion, `stable` favors restrained movement, and `balanced` favors moderate motion. The selected range includes a 500ms outgoing-transition handle. Up to three non-overlapping candidates, their component metrics, and the selected confidence are written to `media_analysis.json` and `edit_plan.json`.

Explicit `visual_in` or `visual_out` always takes precedence and produces `AUTO_TRIM_SKIPPED_MANUAL_RANGE`. Still images produce `AUTO_TRIM_SKIPPED_STILL_IMAGE`. Confidence below `0.55` produces `AUTO_TRIM_LOW_CONFIDENCE_REVIEW` and prevents a strict mature delivery until reviewed.

Supply clean visual plates without burned-in subtitles when the project renders editable subtitles. Fade, slide, and zoom transitions overlap adjacent visuals, so text already embedded in both source clips will visibly double during the overlap. Remove upstream text, disable editable subtitles, or use a cut; the editor cannot reliably detect or erase arbitrary burned-in text.

For short visual media:

- Freeze the last frame by default.
- Loop only when `loopable` is true or `--short-visual-policy loop` is explicit.
- Fail when `--short-visual-policy error` is explicit.

In strict mode, any required missing asset fails. In lenient mode, create silence or a neutral placeholder while retaining the shot time slot; fail when more than 30 percent of shots need placeholders.

## Direct input

Pass `--shot-list -` and write the array or envelope to stdin. Paths remain relative to `--root`. This is the supported pipeline API for callers that already hold the JSON object in memory.

## Export formats

| Format | `--format` | Output contract | Audio |
| --- | --- | --- | --- |
| MP4 | `mp4` | `.mp4`, H.264 delivery file | required |
| WebM | `webm` | `.webm`, VP9 delivery file | required |
| MOV | `mov` | `.mov`, ProRes/alpha-capable interchange file | required |
| GIF | `gif` | `.gif`, review/documentation animation | not expected |
| PNG sequence | `png-sequence` | directory without an extension, one RGBA PNG per frame | not expected |

Use `draft`, `standard`, or `high` quality. Default bitrates are 3M, 5M, and 8M for MP4/WebM; override with `--video-bitrate`. Use `--encoder libx264` to prohibit GPU output, `h264_nvenc` with MP4 to require a successful NVENC capability probe, or `auto` to let HyperFrames select a usable GPU and fall back to CPU. WebM, MOV, GIF, and PNG outputs derive their codecs from the selected format.

Studio-button exports are preview artifacts until synchronized. While a managed preview is running, the export watcher copies completed MP4, WebM, or MOV files from `output/project/renders` to `output/preview/preview_draft.*`, applies the same structural and media QC as CLI rendering, and writes `output/report/studio_export_result.json`. Use `hyperframes.js sync` for a one-shot retry.

Before recomposition, compare editable project files with `output/project/.compose-manifest.json`. Return `PROJECT_HAS_MANUAL_EDITS` when they differ. Render those edits with `--skip-compose`, or intentionally replace them with `--force`.

## Output objects

`edit_timeline.json` contains:

- effective render settings and input hash;
- source shots and compiled visual segments;
- final audio and visual starts, durations, tracks, and transition caps;
- source and normalized asset paths;
- placeholder, merge, and cache decisions;
- warning objects with stable codes.

`edit_plan.json` contains the editorial decision layer derived from the final timeline:

- project pacing profile, dimensions, fps, visual segment count, and source shot count;
- project-wide style, subtitle, transition easing, dialogue profile, BGM fades, ducking parameters, target loudness, and SFX decisions;
- per-shot timing, recommended duration, source in/out points, automatic trim candidates and confidence, source exposure/contrast/stability/motion, internal scene cuts, source-audio signal/level/silence, rough cut alignment, beat distance, visual merge, transition, editable title, subtitle density, audio/SFX, style continuity, and review flags;
- project review flags such as transition overuse, missing audio texture, or style continuity, plus shot-level flags for repeated visuals, repeated subtitles, beat misalignment, timing drift, and dense captions;
- `editorial_score` and `maturity_level` so callers can distinguish a technical draft from a mature cut.

`media_analysis.json` is generated before composition and remains available as a standalone report. It contains per-shot visual exposure, contrast, stability, motion bands, internal scene-change timestamps, automatic trim evidence, narration mean/peak level, crest factor, silence ratio, subtitle reading density, recommended varied durations, and project-level `editorial_actions`. Recommendations preserve the exact planned total duration. A normal speech clip with sentence pauses is not flagged as over-dynamic solely because silence lowers its whole-file average.

`narration_report.json` records the requested voice, prosody, selected engine, generated/skipped shots, output paths, and probed duration/sample-rate/channel metadata. With `--force`, narration is generated and decoded successfully in a staging area before the previous file is replaced.

Use `edit_timeline.json` as the source of render truth. Use `edit_plan.json` to decide whether the cut is mature enough for review or needs human/editorial iteration.

Every completed render also writes `output/report/delivery_report.json` and `delivery_report.md`. The delivery report combines the edit plan with final technical QC:

- `ready`: no editorial review flags and technical QC passed;
- `review`: unresolved editorial flags or non-structural QC warnings remain;
- `blocked`: structural QC failed.

Manual HyperFrames or Studio edits make the generated editorial plan stale. The delivery report then includes `EDITORIAL_PLAN_STALE`, lists changed project files, and cannot report `final_delivery_ready: true` until the project is reviewed or recomposed.

Use `--require-mature` with `render` or `all` for a strict final-delivery run. It checks `edit_plan.json` before rendering, rejects stale manual-edit plans, and returns a nonzero result when the completed delivery report is anything other than `ready`. Omit it for drafts and high-quality review renders.

The CLI result has this shape:

```json
{
  "schema_version": "1.0",
  "status": "success",
  "operation": "render",
  "message": "Draft preview rendered",
  "preview_url": null,
  "output_path": "output/preview/preview_draft.mp4",
  "output_format": "mp4",
  "timeline_path": "output/project/edit_timeline.json",
  "edit_plan_path": "output/project/edit_plan.json",
  "analysis_path": "output/report/media_analysis.json",
  "report_path": "output/report/validate_report.md",
  "qc_report_path": "output/report/qc_report.md",
  "delivery_report_path": "output/report/delivery_report.md",
  "warning_list": [],
  "error": null
}
```

Failed results set artifact fields that do not exist to `null` and use `error: {code, stage, message, details}`.

`qc_report.json` records output format, dimensions, fps, codec, actual encoder, duration drift, integrated loudness, true peak, and detected black, frozen, and silent intervals. PNG sequences use frame-count and first-frame dimension checks. GIF and PNG outputs do not fail for missing audio. Structural QC failures return a failed CLI result while retaining the rendered artifact and reports for diagnosis.
