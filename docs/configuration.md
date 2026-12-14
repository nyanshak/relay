# Relay Configuration

Relay reads `~/.config/relay/config.toml` (`$XDG_CONFIG_HOME/relay/config.toml` when set). If it does not exist, Relay creates it with the current defaults. Legacy `~/.relay/` is migrated automatically on first run.

## Agents

Relay launches the default agent from `[agents]`, a named built-in agent, or a named runner from `--agent <name>`.

Built-in agents need no runner config. Relay launches Rovo Dev with `rovo acp`, Codex/Claude ACP adapters with `npx`, and Cursor Agent with `agent acp`:

```sh
relay --agent rovo
relay --agent codex
relay --agent claude
relay --agent cursor
# aliases: rovodev, rovo-dev, claude-code, claude-acp, codex-acp, cursor-agent, cursor-acp
```

Set one as the default with:

```toml
[agents]
default = "codex"
```

A freshly generated config defaults to `rovo` and defines no runners.

Add a custom runner without editing TOML:

```sh
relay add <name> "<command>" --profile <profile>
```

Examples:

```sh
relay add my-agent "my-agent acp" --profile default
relay add custom-agent "custom-agent acp" --profile default
```

Available profiles are `default`, `alta`, `codex`, `claude`, and `rovodev`. A profile selects both tool rendering and any provider-specific ACP behavior. Unknown profiles fall back to default behavior/rendering.

Run a configured agent:

```sh
relay --agent my-agent
```

Equivalent config:

```toml
[agents]
default = "my-agent"

[agents.runners.my-agent]
command = "my-agent"
args = ["acp"]
profile = "default"
preferred_model = "my-model"
# env = { EXAMPLE = "value" }
```

With `default` set, `relay` launches that agent.

Use an inline ACP command for one-off runs:

```sh
relay acp "my-agent acp"
```

Force generic tool rendering for troubleshooting:

```sh
relay --agent rovodev --default-renderer
```

## WebSocket agents

A runner can connect to an ACP server over WebSocket instead of spawning a process.

```toml
[agents.runners.remote]
transport = "websocket"
url = "wss://agent.example.com/acp"
profile = "default"
# framing = "json" # "json" or "ndjson"
# protocols = ["acp"]

[agents.runners.remote.headers]
Authorization = "Bearer <token>"
```

## UI

Current UI keys:

```toml
[ui]
theme = "nightowl"
thread_worktree_location = "relay"       # "relay" or "repo"
terminal_title_prompt_source = "smart"   # "smart", "first", or "last"
prompt_marker = ">"                      # normal prompt marker; set to "❯" to match many zsh prompts
selection_marker = "→"                   # active-row marker in selection panels; set to "" to hide
mermaid_rendering = "streaming"           # "off", "final", or "streaming"
tool_result_preview_lines = 5             # 0 (Off) hides results (header only); 1, 5, 10, 15 set the preview length
thinking_preview_lines = 1
show_thinking = true                     # persist whether thinking blocks are visible
succinct_tool_results = true
slash_panel_position = "bottom"          # "bottom" or "top"
disabled_builtin_slash_commands = []      # e.g. ["review"] disables Relay's built-in /review
vim_keybindings = false
show_tips = true                         # welcome-screen and editor-header tips
sticky_prompt_header_lines = 3            # 0 disables; max 10
```

Consecutive tool-call grouping is disabled by default and currently configured directly in TOML. Rules match exact ACP tool names. A run must contain at least two configured tools; expanding its summary renders the original tool rows without indentation, including their normal icons and detail actions.

```toml
[ui.tool_call_groups]
enabled = true

[[ui.tool_call_groups.rules]]
tool_names = ["read"]
singular = "Read {count} file"
plural = "Read {count} files"

[[ui.tool_call_groups.rules]]
tool_names = ["find"]
singular = "Found {count} path"
plural = "Found {count} paths"

[[ui.tool_call_groups.rules]]
tool_names = ["grep"]
singular = "Searched {count} pattern"
plural = "Searched {count} patterns"
```

`disabled_builtin_slash_commands` accepts Relay-owned command names with or without a leading slash or `relay.` prefix, such as `["review", "goal"]`. Disabled commands are removed from Relay autocomplete and no longer intercept plugin or ACP agent commands with the same name.

`mermaid_rendering` controls terminal-friendly Unicode rendering for top-level fenced `mermaid` blocks. `streaming` updates diagrams as assistant content arrives, `final` waits for the completed message, and `off` keeps the original code block. Unsupported, invalid, or over-wide diagrams remain source code.

Most UI options are editable from `/settings`. `/settings` offers common `prompt_marker` choices; edit `config.toml` for any other plain-text marker. Relay trims surrounding whitespace and falls back to `>` if the marker is blank, more than 4 characters long, uses the reserved `!` / `!!` bash markers, or contains terminal control characters.

Themes: `amp-dark`, `amp-light`, `ayu`, `catppuccin-frappe`, `catppuccin-latte`, `catppuccin-macchiato`, `catppuccin-mocha`, `dracula`, `everforest`, `flexoki`, `github-dark`, `github-light`, `gruvbox-dark`, `gruvbox-light`, `kanagawa`, `kanagawa-dragon`, `monokai`, `nightowl`, `nord`, `one-dark`, `one-light`, `osaka-jade`, `palenight`, `rosepine`, `solarized-dark`, `solarized-light`, `synthwave84`, `tokyo-day`, `tokyo-night`, `vesper`. Custom JSON themes can be installed under `~/.config/relay/themes/`; see [Relay Themes](themes.md).

## Prompt overrides

Child-session task types, keyword matching, and collaboration workflows are documented in [Child Sessions and Live Collaboration](child-sessions.md).

Relay uses its bundled prompt unless a matching file exists under `~/.config/relay/prompts/`:

```text
child-session-collaboration.md
handoff.md
review.md
relay-plugins.md
relay-themes.md
```

Relay does not copy bundled defaults into this directory, so bundled prompt updates continue to apply until a user creates an override. Prompt files are read at startup and during config reload; restart Relay after editing one.

Template placeholders:

- `child-session-collaboration.md`: `{{session_json}}`, `{{matched_task_types_json}}`
- `handoff.md`: `{{goal}}`
- `review.md`: `{{input}}`, `{{arguments}}`, `{{context}}`

The Relay plugin and theme prompts have no placeholders; command arguments are appended to the selected prompt. An empty child-session collaboration override disables that reminder.

## Notifications

```toml
[notifications]
terminal_enabled = true
sound_enabled = true
volume = 0.1 # 0.0 to 1.0
```

Set `RELAY_DISABLE_NOTIFICATIONS=1` to disable notification dispatch for a run. Terminal notification protocol selection is handled by OpenTUI; use `OPENTUI_NOTIFICATION_PROTOCOL` or `OPENTUI_NOTIFICATIONS` for OpenTUI overrides.

Custom sound overrides live in `~/.config/relay/sounds/`:

```text
completion.wav
elicitation.wav
error.wav
```

## Extensions

```toml
[plugins]
enabled = true
allow_project_plugins = false
paths = []
trusted_workspaces = []
disabled = []
```

User-installed extensions live under `~/.config/relay/plugins/<plugin-name>/`. Built-in extensions are shipped with Relay and can be toggled from `/plugins` or by editing `plugins.disabled`. See [Relay Extensions](extensions.md).

Plugin settings are stored under `[plugin_settings.<source>_<plugin-name>]`.

## Voice (macOS)

Voice mode requires Apple Silicon and a native arm64 Relay process. Keep the bundled Voice plugin enabled and grant microphone access to your terminal when macOS asks. Install FFmpeg with AVFoundation support. Parakeet and Whisper require a recent `sherpa-onnx-offline` on `PATH` or the executable bundled with `/Applications/Rovo.app`; Relay does not read or modify Rovo’s model cache. MLX recognition models do not require Sherpa.

| Command                                               | Action                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/voice models`                                       | Browse all default recognition models (uninstalled models show `(not downloaded)` and download on first selection), or choose **Add a local model** (to point at an existing local copy of a supported model) or **Remove a model**. Selection applies immediately while voice mode is on.                       |
| `/voice stt-options`                                  | Configure model-specific STT options for the active model (Cohere mode/language, Nemotron 3.5 ASR language/delay/context size, Voxtral delay, Whisper language/streaming sensitivity/prompt/hotwords, Nemotron 3.5 Transcribe language/prompt/hotwords/speculative drafting, Sherpa Parakeet decoding/hotwords). |
| `/voice settings`                                     | Browse grouped voice sub-menus (**Speech-to-text**, **Text-to-speech**, **Audio & microphone**). Press Escape or select Back to step up one menu level, and Escape or Done at the top level to close.                                                                                                            |
| `/voice noise`, `/voice noise on`, `/voice noise off` | Explain the filter or toggle noise reduction (applies immediately, restarting capture if voice mode is active). Off by default.                                                                                                                                                                                  |
| `/voice mic`, `/voice output`                         | Choose the macOS microphone input device or audio output speaker/headphone device (system default or a specific device).                                                                                                                                                                                         |
| `/voice`, `/voice on`, `/voice off`, `/voice status`  | Toggle, enable, disable, or check voice status, active devices, models, and options.                                                                                                                                                                                                                             |

While voice mode is active, Relay shows mic state, spoken replies, and both model names on one line above the prompt when the terminal is wide enough. `/voice status` also shows them, including a different recognition model queued for next start. Removing a model requires voice mode to be off; externally added models are unregistered without deleting their files. `/voice download` and `/voice available` open the `/voice models` catalog; incomplete Relay-managed downloads are automatically cleaned up and re-downloaded on retry. `/voice add <directory>` and `/voice remove` remain available as shortcuts.

### Spoken replies on Apple Silicon

Relay supports local speech synthesis through MLX Audio and ONNX Runtime inside `uv`’s `mlx-lm` tool environment. Install [uv](https://docs.astral.sh/uv/) and make sure FFmpeg with AVFoundation support is on `PATH` for microphone capture. Playback uses macOS’s built-in `afplay` on the system default output device, or routes to a specific macOS output device via `sounddevice` (and FFmpeg when adjusting speed or decoding non-WAV previews) when configured with `/voice output`:

```sh
uv tool install --with 'mlx-audio==0.6.10' mlx-lm
```

To enable the optional ONNX CPU models (`tiny-voca`, `nano-edge`) and `kokoro` in the same tool environment:

```sh
uv tool install --with 'mlx-audio==0.6.10' --with onnxruntime --with 'misaki[en]' --with num2words \
  --with 'https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl' \
  mlx-lm --reinstall
```

If `mlx-lm` is already installed without MLX Audio, add `--reinstall`. If required tools or engine packages are missing, Relay shows a **Voice setup required** popup with a copyable install command; it stays open until dismissed. Relay uses Python from that tool environment; no HTTP server is needed. Checkpoints download from Hugging Face on first use and are cached locally. First-use downloads and model loading can delay speech. Relay keeps the synthesis checkpoint warm during an active voice session. Synthesis runs locally; transcript prompts still go to the configured ACP agent.

| Synthesis model (`/voice synthesis`)                                                                                                                  | Voices & per-model options                                                                                                                                                                          | Extra runtime packages                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `0.6b` / `1.7b` ([Qwen3-TTS](https://huggingface.co/mlx-community))                                                                                   | 9 built-in speakers + custom `/voice design` voices, 11 languages, vocal delivery (`1.7b`), temperature, top-p, top-k, repetition penalty, streaming codec chunk size, speed (0.5–2×).              | Included in `mlx-audio`                                                                                    |
| `tiny-voca` ([oddadmix/tiny-voca-english](https://huggingface.co/oddadmix/tiny-voca-english))                                                         | 4.5M ONNX CPU (~27 MB, 24 kHz, Apache-2.0). 8 English voices across 4 styles, native speed, pitch shift (−6..+6 st), pitch range (0.5–2×), inter-sentence/clause pause (0–1000 ms).                 | `--with onnxruntime`                                                                                       |
| `kokoro` ([hexgrad/Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) via `mlx-community/Kokoro-82M-bf16`)                                        | 82M MLX (~327 MB, 24 kHz, Apache-2.0). 54 voices across 9 languages (language follows the chosen voice), native speed, and secondary voice blending (10%–90%).                                      | `--with 'misaki[en]' --with num2words` + `en_core_web_sm` (`misaki[ja]`/`misaki[zh]` for Japanese/Chinese) |
| `nano-edge` ([drmhse/nano-edge-tts-standalone](https://huggingface.co/drmhse/nano-edge-tts-standalone))                                               | 3.3M ONNX Kokoro distill (~58 MB, 24 kHz, Apache-2.0, no espeak). 28 US/UK English voices, native speed, deterministic seed, voice blending (10%–90%), and noise/creak scales (0–2).                | `--with onnxruntime`                                                                                       |
| `audio8` ([Edge0/Audio8-TTS-Realistic-Air](https://huggingface.co/Edge0/Audio8-TTS-Realistic-Air) via `mlx-community/Audio8-TTS-Realistic-0.6b-bf16`) | 0.6B MLX DualAR (~2.5 GB, 44.1 kHz, 23 languages, Apache-2.0). Default voice or zero-shot cloning from local audio files or `/voice design`, greedy/sampling mode, seed, temperature, top-p, top-k. | Included in `mlx-audio`                                                                                    |

| Command                             | Action                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/voice synthesis [model]`          | Switch between `0.6b`, `1.7b` (Qwen3-TTS), `tiny-voca`, `kokoro`, `nano-edge`, and `audio8`. Default: `0.6b`.                                                                                                                       |
| `/voice speaker [name or language]` | Pick a voice for the active TTS model (or a saved `/voice design` / local audio file for Audio8). Pause on a voice to preview it. `/voice speaker default` resets the active model.                                                 |
| `/voice tts-options`                | Configure model-specific parameters (Qwen3-TTS sampling & streaming chunks, Tiny Voca pitch/pause, Kokoro voice blending, Nano Edge seed/blending/noise/creak, Audio8 greedy/sampling, seed, sampling params, and local reference). |
| `/voice language`                   | Auto-detect or choose the language to synthesize for Qwen3-TTS. This is independent of the speaker’s native language.                                                                                                               |
| `/voice speed [multiplier]`         | Choose a preset or enter a custom speed from 0.5× to 2× (passed natively to Tiny Voca, Kokoro, and Nano Edge; applied via `afplay` for Qwen and Audio8).                                                                            |
| `/voice delivery [description]`     | Guide 1.7B built-in voices, or edit, preview, and accept a new delivery reference for the selected custom voice. Enter `default` to clear built-in delivery.                                                                        |
| `/voice tone`                       | Guide the agent’s wording rather than the synthesized delivery.                                                                                                                                                                     |
| `/voice design`                     | Open a draft with a style prompt, sample text, language, and Qwen generation settings. Each generated sample plays automatically; replay it before deciding whether to save.                                                        |
| `/voice edit-speaker`               | Revise an existing custom voice. The current voice stays unchanged until you accept a generated draft.                                                                                                                              |
| `/voice forget-speaker`             | Delete a saved voice design and its reference audio after confirmation.                                                                                                                                                             |

Run `/voice test` with voice off to play a sample without using the microphone or contacting the agent. Relay shows checkpoint cache checks, first-use downloads, loading, generation, and playback in the status line. Playback failures remain in chat with the error details.

Designed voices use the selected size of Qwen3-TTS **Base** to reproduce the saved reference, not CustomVoice. They may need a separate checkpoint download. For a saved voice, `/voice delivery` edits that voice’s design prompt and regenerates its reference. The original is unchanged until you accept a new draft. Qwen Base uses the saved audio and its text, not a runtime delivery prompt. For accented English, use an English sample and ask for the accent in the design prompt; do not set the language to the accent’s origin. Accent strength is not guaranteed. Compare **Replay reference audio** with **Test on a new sentence** before saving: the first plays the VoiceDesign sample as-is, the second tests how closely Base reproduces it. Relay automatically ignores microphone input during speaker previews.

If a custom voice stays locked after an interrupted save, close all Relay instances before removing that voice’s empty `.publishing` directory under `voice/designed-speakers/` in the Relay config directory. Leave its `design.json` and audio files untouched.

### Recognition and microphone

Start with Parakeet v2 for English, Ultra for multilingual recognition, or 110M if disk or memory is limited. The catalog also includes Parakeet Unified and v3, plus Whisper Tiny, Base, Medium, and Large v3. Relay verifies checksums for downloads from Sherpa’s upstream releases and stores them under `~/.config/relay/voice/models/` (or `$XDG_CONFIG_HOME/relay/voice/models/`) using its own layout. Installation temporarily needs room for both the compressed archive and its extracted contents. To add your own, supply a directory containing Sherpa Parakeet’s encoder, decoder, joiner and `tokens.txt`, or Whisper’s `tiny.en`, `base.en`, `medium.en`, or `large-v3`-prefixed encoder, decoder and tokens. Relay prefers int8 graphs when both variants are present.

Directly in `/voice models` (marked `(not downloaded)` until installed), Relay also offers six local MLX recognition checkpoints on Apple Silicon. They use the same `uv`-installed MLX Audio runtime as Qwen speech synthesis, not Sherpa. Choose one with `/voice models` and it applies immediately. Models run offline once downloaded. During voice mode, Relay keeps MLX recognition checkpoints warm in a streaming worker and displays provisional text as you speak (native streaming sessions for **Nemotron Speech Streaming** and **Voxtral Realtime**, AlignAtt incremental decoding for **Whisper** models such as **TheWhisper Large v3 Turbo**, and adaptive warm incremental streaming for **Qwen3-ASR**, **Oruk Fourier 2B**, and **Cohere Transcribe 2 Nano**). Relay replaces the preview with the cleaned transcript at the end of the turn. By default, only that final text is sent to the agent. The preview doesn’t change your typed draft. Sherpa offline recognizers, Nemotron 3.5 Transcribe, and dictation into settings fields transcribe after a pause. If live decoding fails, Relay falls back to recognizing the completed clip.

| Speech-to-text model                                                                                    | When to try it                                                   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Alibaba Qwen3-ASR 0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)                                    | Compact multilingual option (~1.0 GB, 8-bit).                    |
| [NVIDIA Nemotron 3.5 ASR Streaming 0.6B](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b) | Multilingual streaming option for 32+ locales (~760 MB, 8-bit).  |
| [Mistral Voxtral Mini Realtime 4B](https://huggingface.co/mistralai/Voxtral-Mini-4B-Realtime-2602)      | Multilingual option (~3.2 GB, 4-bit).                            |
| [Oruk Fourier 2B](https://huggingface.co/oruk/oruk-fourier-2b)                                          | Higher-accuracy English option (~2.5 GB, 8-bit, non-commercial). |
| [TheStage AI TheWhisper Large v3 Turbo](https://huggingface.co/TheStageAI/thewhisper-large-v3-turbo)    | Multilingual Whisper option (~870 MB, 8-bit).                    |
| [Cohere Transcribe 2 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano)                | Fast, compact multilingual option for 14 languages (~570 MB).    |

Default downloads are limited to 10 GB. The [Nemotron 3.5 Transcribe 30B-A4B 4-bit MLX export](https://huggingface.co/nativ-community/Nemotron-3.5-Transcribe-30B-A4B-EA-4bit) is about 19.3 GB and is not listed. You can register a complete local copy of this export with `/voice add <directory>`; it needs substantial free unified memory in addition to the synthesis model.

Relay downloads pinned official or community MLX conversions and verifies the files before installation. Qwen, Voxtral, and Cohere Transcribe 2 Nano are Apache-2.0; TheWhisper Large v3 Turbo is CC BY 4.0; Oruk Fourier 2B is CC BY-NC 4.0 (non-commercial with attribution); NVIDIA distributes the Nemotron weights under model-specific terms in their model cards.

### Transcript processing

Open `/voice transcript` (or **Transcript processing** in `/voice settings`). Changes apply immediately and stay local. Optional cues are sent as text metadata alongside the prompt, not as audio.

| Feature                             | Supported models and limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Basic cleanup** (off by default)  | All recognizers: language-neutral cleanup removes explicit markers like `[inaudible]` and collapses extreme exact decoder loops. Enable **English only** if you speak English; it also removes `um`/`uh` and simple written stutters, adds basic initial casing and terminal punctuation, and converts simple spoken quantities such as `twenty-one seconds` and `five percent`. This is not a general grammar, spell-checking, punctuation or gibberish model. Dictation skips the casing/punctuation step. |
| **Vocabulary replacements**         | All recognizers: one literal `heard phrase => replacement` per line, such as `row vo => Rovo`. Case-insensitive, whole-phrase matches, longest first. Works in chat and settings dictation.                                                                                                                                                                                                                                                                                                                  |
| **Turn stitching**                  | All recognizers: choose a 500 ms (default), 900 ms, or 1,300 ms preset, or enter a custom delay from 100 to 5,000 ms (e.g. 200 ms). Relay rounds up to the next 20 ms audio frame when needed. Shorter delays end turns sooner but may split speech at natural pauses. Already sent turns are never merged. For stronger native English punctuation and number formatting, try Parakeet Unified.                                                                                                             |
| **Speaker attribution and merging** | Only a manually registered, supported Nemotron 3.5 Transcribe checkpoint: merge adjacent segments with the same model-assigned speaker label within one clip. Labels are not identities and do not filter out other people. The default-listed Nemotron Speech Streaming checkpoint does not provide this in Relay.                                                                                                                                                                                          |
| **Acoustic cues** (off by default)  | All recognizers: approximate clip duration and mic level. Sherpa Parakeet exports that supply token log scores can also send the raw mean log score, not a confidence percentage. Nemotron 3.5 Transcribe can report style and event tags in **Style and event tags** mode, which is separate from speaker attribution. Relay does not infer emotion or confidence for other models.                                                                                                                         |

To review speech before sending it, set **Auto-submit transcripts** to **Off** in `/voice settings`, or run `/voice auto-submit off`. After each pause, Relay appends the cleaned transcript to the current prompt draft without interrupting the agent or sending anything. Edit it or add more speech, then press Enter to send. Spoken replies still follow their own setting. Run `/voice auto-submit on` to restore automatic sending; no voice restart is needed.

While configuring `/voice`, speech does not go to chat. With voice mode on and the mic unmuted, speak into an open voice settings text field to insert dictation at its cursor. In pickers and other non-text steps, Relay ignores speech. Submit the field yourself when it is ready.

Speaker, synthesis checkpoint, language, speed, and delivery changes apply to the next sentence Relay starts generating, without restarting voice mode. Relay can prepare one sentence ahead during playback, so an already-generated sentence may still use the previous settings. Switching between Base and CustomVoice, or changing size, can require loading a different checkpoint. Speaker previews temporarily pause microphone input and skip any current or queued reply audio to prevent feedback. The text reply stays in chat. Custom drafts use the 1.7B VoiceDesign checkpoint; cancellation or dismissal discards the draft. Use `/voice cancel-design` to stop generation.

`/voice on` begins loading the selected synthesis checkpoint in the background while the microphone starts, if spoken replies are enabled. Relay keeps one local TTS worker loaded during voice mode and releases it on `/voice off`. If barge-in cuts off active synthesis (rather than already-playing audio), Relay stops that worker and reloads the checkpoint for the next reply. First use may still require downloading the checkpoint.

While voice mode is on, `/voice replies` toggles spoken replies (`/voice replies on` or `off` also work). With replies enabled, Relay also reads aloud responses to typed prompts in the active voice thread. Turning replies off stops current and queued audio without cancelling the agent. `/voice mute` toggles software microphone mute (`/voice mute on` or `off`); typed prompts and playback still work. Mute discards microphone input inside Relay but keeps the capture device open. It resets when voice mode restarts; the spoken-replies preference is saved. With barge-in enabled, speaking interrupts both typed and spoken turns and drops their queued audio. The new utterance is sent after the interrupted ACP request settles.

Use `/voice mic` to select a microphone (system default or a specific macOS input device) and `/voice output` (or **Audio output (speaker)** in `/voice settings`) to route spoken replies to the system default output or a specific macOS speaker/headphone device. All voice settings (models, devices, speech threshold, barge-in, transcript processing, reply wording, and noise reduction) apply immediately once saved while voice mode is on. While listening, `Mic level / trigger dBFS` shows the recent input level and speech threshold. If speaking does not cross the trigger, check the selected mic or try `/voice sensitivity -45`. Relay needs sustained speech above the trigger to detect a turn, and warns if a continuous utterance exceeds the 12-second capture limit. Use shorter phrases to avoid losing the end of an utterance.

If `Reply interrupted by mic` appears without you speaking, try headphones or `/voice barge-in off`. With barge-in off, speech detected while Relay is waiting for or playing a reply is ignored; the mic resumes accepting speech when the reply finishes. Turn barge-in back on with `/voice barge-in on`.

Noise reduction can help with steady background noise like a fan if FFmpeg includes `afftdn`. It does not cancel speaker echo, isolate your voice from nearby speakers, or reliably remove sudden sounds. A close-talk headset or directional mic can reduce pickup; use `/voice mute` when you only want to listen. Raising the speech threshold can ignore quieter sounds but cannot tell speakers apart. Finalized utterances are written to a private temporary WAV for decoding and deleted afterward; an unclean exit can leave a file behind. Keep utterances under 12 seconds; longer uninterrupted input is truncated.

From a source checkout, use `bash scripts/pinned-bun.sh run scripts/voice.ts --help` for standalone voice options such as `--model-dir`, `--agent`, `--sherpa`, `--mic`, `--threshold`, `--reduce-noise`, `--speaker`, `--speed`, and `--tone` (or `--custom-tone`). Use `--input /path/to/recording.wav` to exercise the same detection path without a live microphone. The standalone runner declines approval and input requests; use the TUI if you need to respond to them.

## Logging

```toml
[logging]
level = "info" # "error", "warn", "info", "debug", or "trace"
```

Run logs are written to `~/.config/relay/logs/`. Override the level for one run with:

```sh
RELAY_LOG=debug relay --agent codex
```
