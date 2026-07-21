# Video Editing Compose

一个面向 Codex 的成熟视频合成 Skill。它把分镜、长视频素材、配音、字幕、标题、音乐、音效和可选粗剪整理为可编辑的 HyperFrames 工程，并完成渲染、技术质检与交付门禁。

## 主要能力

- 按时间轴合并镜头、配音、字幕、BGM 与音效
- 分析素材曝光、对比度、稳定性、运动强度、内部切点、音频信号、静音和字幕密度
- 支持长素材 `visual_in` / `visual_out` 精确取段，以及可复核的自动候选选段
- 提供 `none`、`natural`、`clean` 三种对白处理预设
- 支持 BGM/SFX 边界淡化、可调侧链闪避和结构化混音报告
- 生成中文神经配音，并在失败时安全保留原音频
- 统一画面比例、色彩参数、字幕、标题与转场风格
- 输出 MP4、WebM、MOV、GIF 或 PNG 序列
- 检测黑帧、冻结、静音、响度、尺寸、帧率和时长偏差
- 保护 HyperFrames Studio 手工修改，避免自动重组时静默覆盖
- 通过编辑成熟度和技术 QC 共同决定是否允许最终交付

## 环境要求

- Node.js 22
- FFmpeg 与 ffprobe
- HyperFrames 0.7.64，由脚本自动调用固定版本
- Python 与 `edge-tts` 为可选依赖，用于神经配音
- Windows 可在神经配音不可用时回退到系统语音

> HyperFrames 0.7.64 在 Node.js 24+ 下存在视频帧提取兼容问题，因此预览和渲染必须使用 Node.js 22。

## 安装

将 `video-editing-compose` 目录放入 Codex Skills 目录：

```powershell
git clone https://github.com/LAN-boop-666/codex-skill.git
Copy-Item -Recurse .\codex-skill\video-editing-compose "$env:USERPROFILE\.codex\skills\video-editing-compose"
```

安装可选的神经配音依赖：

```powershell
python -m pip install edge-tts
```

## 项目输入

每个视频项目使用独立的 `PROJECT_ROOT`，最低需要：

```text
PROJECT_ROOT/
  input/
    shots/
      shot_list.json
    visual/
    audio/
    style/
      style_profile.json
  output/
```

完整字段、粗剪格式、样式参数和输出结构见 [`video-editing-compose/references/input_spec.md`](video-editing-compose/references/input_spec.md)。

## 常用命令

以下命令中的 `$skill` 指向仓库内的 `video-editing-compose`，`$project` 指向视频项目根目录。

```powershell
$skill = Resolve-Path .\video-editing-compose
$project = Resolve-Path .\my-video-project

# 校验输入
node "$skill\scripts\validate.js" --root $project --json

# 分析素材
node "$skill\scripts\analyze.js" --root $project --json

# 生成缺失配音
node "$skill\scripts\narrate.js" --root $project --json

# 生成或更新可编辑工程
node "$skill\scripts\compose.js" --root $project --json

# 启动预览
node "$skill\scripts\hyperframes.js" preview --root $project --json

# 高质量成熟交付
node "$skill\scripts\hyperframes.js" render --root $project --quality high --require-mature --json
```

默认使用严格模式。只有上游明确允许占位素材时才使用 `--mode lenient`。已有 Studio 手工修改时不要直接使用 `--force`；使用 `--skip-compose` 渲染现有工程，或先取得覆盖许可。

## 自动选段

对尚未确定入出点的长视频，可以在镜头中显式启用自动候选搜索：

```json
{
  "visual_asset": "input/visual/long_source.mp4",
  "auto_trim": true,
  "auto_trim_strategy": "balanced",
  "auto_trim_search_in": 10,
  "auto_trim_search_out": 80
}
```

`balanced` 偏向中等运动，`action` 偏向动作画面，`stable` 偏向稳定镜头。分析器按曝光、对比度、运动匹配、亮度稳定性、采样覆盖率和内部切点对窗口评分，将前三候选及置信度写入报告，并把最高分区间用于时间轴。显式填写 `visual_in` 或 `visual_out` 时，手工范围始终优先。低于 `0.55` 的自动选择必须人工复核，不能通过成熟交付门禁。

## Audio v2

在 `input/style/style_profile.json` 的 `audio` 中配置：

```json
{
  "audio": {
    "dialogue_profile": "natural",
    "bgm_fade_in_ms": 500,
    "bgm_fade_out_ms": 1200,
    "sfx_fade_ms": 15,
    "ducking": true,
    "ducking_threshold": 0.03,
    "ducking_ratio": 8,
    "ducking_attack_ms": 20,
    "ducking_release_ms": 350,
    "target_lufs": -16,
    "true_peak_db": -1.5
  }
}
```

`none` 保留原始对白，`natural` 做轻度高通、低通和压缩，`clean` 额外做 FFT 降噪与去齿音，适合有底噪的录音。已经处理过的神经配音通常使用 `none` 或 `natural`。实际应用的配置会写入 `output/report/audio_mix_report.json`。

## 核心报告

一次完整运行会在项目的 `output/` 下生成：

| 文件 | 用途 |
| --- | --- |
| `report/media_analysis.json` | 素材画质、运动、切点、自动选段、音频与节奏分析 |
| `report/audio_mix_report.json` | 对白处理、BGM 闪避、淡化和响度目标 |
| `project/edit_timeline.json` | 最终渲染时间轴 |
| `project/edit_plan.json` | 编辑决策、问题列表、成熟度与评分 |
| `report/narration_report.json` | 配音引擎、声音参数和媒体探测结果 |
| `report/qc_report.json` | 黑帧、冻结、静音、响度、尺寸和帧率检查 |
| `report/delivery_report.json` | `ready`、`review` 或 `blocked` 交付状态 |

只有 `delivery_report.json` 为 `ready` 时，才能把成片视为最终交付版本。

## 测试

```powershell
node --test .\video-editing-compose\tests\*.test.js
```

默认测试结果：56 项通过，0 项失败，1 项真实 HyperFrames 多格式集成测试按设计跳过。启用完整集成测试：

```powershell
$env:RUN_VIDEO_INTEGRATION = "1"
node --test .\video-editing-compose\tests\integration.test.js
```

本次发布已启用完整集成套件并通过全部 57 项。集成测试需要 Node.js 22、FFmpeg、ffprobe、HyperFrames 运行依赖和可用的本地预览端口。

## 当前边界

当前版本擅长可靠合成、基于视觉质量的候选选段、可编辑工程、音频混合和交付质检，但还不能代替人工完成画面语义判断。旁白与画面的语义匹配、音乐节拍与乐句对齐、逐镜头颜色匹配、ASR 配音复核，以及跨文件的候选素材排序仍属于后续能力。
