import {
  parseVoiceVocabulary,
  validVoiceTurnPause,
  voiceTurnPause,
  type VoiceTranscriptSettings,
} from "../../core/voice-transcript";
import { Effect } from "effect";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  customReplyTone,
  maxCustomToneLength,
  replyTones,
  voiceCutoffReminder,
  voiceReplyReminder,
} from "../../core/voice-reply";
import { runEffect } from "../../effect/runtime";
import {
  defaultVoiceThreshold,
  isSherpaWhisperArgs,
  listVoiceInputDevices,
  listVoiceOutputDevices,
  runLocalVoice,
  terminalText,
  voiceLevelDb,
  voiceSentenceBoundary,
  voiceThresholdFromDb,
  type VoiceReplyStream,
  type VoiceControls,
} from "../../platform/local-voice";
import {
  cohereDefaults,
  cohereLanguages,
  nemotronAsrContextPresets,
  nemotronAsrDefaults,
  nemotronAsrDelayPresets,
  nemotronAsrLanguages,
  parakeetDecodingMethods,
  parseAttContextSize,
  parseHotwordsList,
  parseLanguageCode,
  parseSttDelayMs,
  parseWhisperFrameThreshold,
  voxtralDefaults,
  voxtralDelayPresets,
  whisperDefaults,
  whisperFrameThresholdPresets,
  whisperLanguages,
  type CohereTranscriptMode,
  type ParakeetDecodingMethod,
  type SttLanguageOption,
  type VoiceSttModelOptions,
} from "../../platform/voice-stt-options";
import {
  downloadVoiceModel,
  listManagedVoiceModels,
  listVoiceModels,
  removeVoiceModel,
  voiceRecognizer,
  voiceModelCatalog,
  voiceModelRoot,
  type VoiceModelDownloadProgress,
} from "../../platform/voice-models";
import {
  copyVoiceSetupText,
  designQwenVoice,
  defaultQwenDesign,
  findQwenPython,
  nativeVoicePlayer,
  parseQwenSpeed,
  playQwen,
  playVoiceReference,
  type QwenDesignSettings,
  qwenLanguages,
  qwenSpeakers,
  speechProgressLabel,
  type QwenSpeechProgress,
  VoiceSetupError,
  type QwenVoice,
} from "../../platform/voice-qwen";
import {
  audio8Defaults,
  blendWeightPresets,
  kokoroDefaults,
  kokoroLangCodeForVoice,
  kokoroLanguageGroups,
  kokoroLanguageSamples,
  kokoroVoices,
  nanoEdgeDefaults,
  nanoEdgeVoices,
  parseBlendWeight,
  parseNanoEdgeScale,
  parseQwenRepetitionPenalty,
  parseQwenStreamingInterval,
  parseTinyVocaPauseMs,
  parseTinyVocaPitchRange,
  parseTinyVocaPitchShift,
  parseTtsSeed,
  parseTtsTemperature,
  parseTtsTopK,
  parseTtsTopP,
  qwenPlaybackDefaults,
  qwenStreamingIntervalPresets,
  tinyVocaDefaults,
  tinyVocaPausePresets,
  tinyVocaVoices,
  ttsEngineLabel,
  ttsEngines,
  ttsSynthesisChoices,
  type KokoroVoice,
  type TtsEngine,
  type TtsSynthesisChoice,
} from "../../platform/voice-tts-models";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { uuid } from "../../platform/crypto";
import { getConfigDir } from "../../platform/paths";
import type { RelayCommand, RelayPluginFactory, RelayWidgetHandle } from "../types";

const modelHelp = "Open /voice models to download or add a speech recognition model.";
const usage =
  "on | off | status | models | settings | mic | output | stt-options | speaker | synthesis | tts-options | replies | barge-in | auto-submit | mute | test";
const managedModel = (path: string) => voiceModelCatalog.find(({ id }) => join(voiceModelRoot(), id) === path);
const modelLabel = (path: string) => managedModel(path)?.label ?? terminalText(basename(path));
const speakerPreviewDelayMs = 400;
const catalogDownloadPrefix = "download-catalog:";
const downloadProgressKey = "model-downloads";
const noiseHelp =
  "Reduces steady fan or AC noise. Does not cancel speaker echo or remove other voices. Use headphones for echo. Requires FFmpeg with afftdn.";
const speedChoices = [
  { value: "1", label: "Default · 1×" },
  { value: "0.85", label: "Slow · 0.85×" },
  { value: "1.1", label: "Medium · 1.1×" },
  { value: "1.25", label: "Fast · 1.25×" },
  { value: "custom", label: "Custom · 0.5–2×" },
];
const speakerSamples = {
  english: "Hello! This is how I sound in Relay.",
  chinese: "你好！这是我在 Relay 中的声音。",
  japanese: "こんにちは。これが Relay での私の声です。",
  korean: "안녕하세요. Relay에서 들리는 제 목소리입니다.",
  german: "Hallo! So klingt meine Stimme in Relay.",
  italian: "Ciao! Questa è la mia voce in Relay.",
  portuguese: "Olá! É assim que a minha voz soa no Relay.",
  spanish: "¡Hola! Así suena mi voz en Relay.",
  french: "Bonjour ! Voici ma voix dans Relay.",
  russian: "Привет! Вот как звучит мой голос в Relay.",
};
const designNumbers = [
  { key: "temperature", label: "Temperature", min: 0.05, max: 2 },
  { key: "topK", label: "Top-k", min: 0, max: 200, whole: true },
  { key: "topP", label: "Top-p", min: 0.05, max: 1 },
  { key: "repetitionPenalty", label: "Repetition penalty", min: 1, max: 2 },
  { key: "maxTokens", label: "Maximum generation tokens", min: 128, max: 2048, whole: true },
] as const;

type DesignedSpeaker = {
  id: string;
  label: string;
  reference: string;
  description?: string;
  settings?: QwenDesignSettings;
};

function readDesignSettings(source?: Partial<QwenDesignSettings>): QwenDesignSettings {
  const settings = {
    sample:
      typeof source?.sample === "string" && source.sample.trim() && source.sample.length <= 300
        ? source.sample
        : defaultQwenDesign.sample,
    language: qwenLanguages.find((value) => value === source?.language) ?? defaultQwenDesign.language,
  };
  for (const control of designNumbers) {
    const value = source?.[control.key];
    if (
      typeof value === "number" &&
      value >= control.min &&
      value <= control.max &&
      (!("whole" in control) || Number.isInteger(value))
    ) {
      Object.assign(settings, { [control.key]: value });
    }
  }
  return settings;
}
const choices = [
  "models",
  "download",
  "add",
  "remove",
  "settings",
  "transcript",
  "noise",
  "speaker",
  "speed",
  "tone",
  "stt-options",
  "synthesis",
  "tts-options",
  "delivery",
  "language",
  "design",
  "edit-speaker",
  "cancel-design",
  "forget-speaker",
  "test",
  "mic",
  "output",
  "sensitivity",
  "barge-in",
  "replies",
  "auto-submit",
  "mute",
  "on",
  "off",
  "status",
] as const;

interface PendingVoiceTurn {
  readonly admission: AbortController;
  readonly parts: Map<string, { text: string; spoken: number }>;
  readonly output: VoiceReplyStream;
  readonly finish: (reply: string) => void;
  dispatched: boolean;
}

interface VoiceSession {
  readonly controller: AbortController;
  readonly threadId: string;
  readonly reduceNoise: boolean;
  pending?: PendingVoiceTurn;
  typed?: PendingVoiceTurn;
  controls?: VoiceControls;
  playback?: QwenVoice;
  recognitionModel?: string;
  playbackRevision?: number;
  muted: boolean;
  spokenReplies: boolean;
  verifiedPlaybackKey?: string;
  speechRevision: number;
}

export const voicePlugin: RelayPluginFactory = (relay) => {
  let session: VoiceSession | undefined;
  let disposed = false;
  const storage = relay.storage.persisted;

  const lifetime = new AbortController();
  let changingModels = false;
  let previewPlayback: Promise<void> | undefined;

  const designedDir = join(getConfigDir(), "voice", "designed-speakers");
  let designing: AbortController | undefined;
  let settingsOpen = 0;
  let captureRevision = 0;
  let publishingDesign = false;

  async function designedSpeakers(): Promise<DesignedSpeaker[]> {
    const entries = await readdir(designedDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      return Promise.reject(error);
    });
    const speakers: DesignedSpeaker[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/u.test(entry.name)) continue;
      const directory = join(designedDir, entry.name);
      const metadata = (await Bun.file(join(directory, "design.json"))
        .json()
        .catch(() => undefined)) as
        | { label?: unknown; reference?: unknown; description?: unknown; settings?: Partial<QwenDesignSettings> }
        | undefined;
      if (
        metadata &&
        typeof metadata.label === "string" &&
        typeof metadata.reference === "string" &&
        /^[0-9a-f-]{36}\.wav$/u.test(metadata.reference)
      ) {
        const reference = join(directory, metadata.reference);
        if (await Bun.file(reference).exists()) {
          speakers.push({
            id: entry.name,
            label: metadata.label,
            reference,
            description: typeof metadata.description === "string" ? metadata.description : undefined,
            settings: readDesignSettings(metadata.settings),
          });
          continue;
        }
      }
      const label = await Bun.file(join(directory, "name.txt"))
        .text()
        .catch(() => "");
      const reference = join(directory, "reference.wav");
      if (label && (await Bun.file(reference).exists())) speakers.push({ id: entry.name, label, reference });
    }
    return speakers.sort((left, right) => left.label.localeCompare(right.label));
  }

  function configuredEngine(): TtsEngine {
    const engine = storage.get("tts.engine");
    return ttsEngines.find((value) => value === engine) ?? "qwen";
  }

  function configuredSize(): "0.6b" | "1.7b" {
    return storage.get("qwen.size") === "1.7b" ? "1.7b" : "0.6b";
  }

  function configuredSynthesis(): TtsSynthesisChoice {
    const engine = configuredEngine();
    if (engine === "qwen") return configuredSize();
    return engine;
  }

  function selectedDesignId(engine = configuredEngine()): string | undefined {
    const key = engine === "audio8" ? "audio8.speaker" : engine === "qwen" ? "qwen.speaker" : undefined;
    const value = key ? storage.get(key) : undefined;
    return typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value) ? value : undefined;
  }

  function outputDevice(): string | undefined {
    const name = storage.get("playback.outputDevice");
    return typeof name === "string" && name ? name : undefined;
  }

  function playback(saved?: DesignedSpeaker): QwenVoice {
    const engine = configuredEngine();
    const size = storage.get("qwen.size") === "1.7b" ? "1.7b" : "0.6b";
    const speedRaw = storage.get("qwen.speed");
    const speed = typeof speedRaw === "number" ? parseQwenSpeed(String(speedRaw)) : undefined;
    const output = outputDevice();
    if (engine === "tiny-voca") {
      const voice = storage.get("tinyVoca.voice");
      const pitchShiftRaw = storage.get("tinyVoca.pitchShift");
      const pitchRangeRaw = storage.get("tinyVoca.pitchRange");
      const pauseRaw = storage.get("tinyVoca.pauseMs");
      return {
        engine,
        size,
        speaker: tinyVocaVoices.find(({ id }) => id === voice)?.id ?? tinyVocaDefaults.voice,
        speed,
        ...(output ? { outputDevice: output } : {}),
        pitchShift:
          typeof pitchShiftRaw === "number"
            ? parseTinyVocaPitchShift(String(pitchShiftRaw))
            : tinyVocaDefaults.pitchShift,
        pitchRange:
          typeof pitchRangeRaw === "number"
            ? parseTinyVocaPitchRange(String(pitchRangeRaw))
            : tinyVocaDefaults.pitchRange,
        pauseMs: typeof pauseRaw === "number" ? parseTinyVocaPauseMs(String(pauseRaw)) : tinyVocaDefaults.pauseMs,
      };
    }
    if (engine === "kokoro") {
      const voice = storage.get("kokoro.voice");
      const primary = kokoroVoices.find(({ id }) => id === voice)?.id ?? kokoroDefaults.voice;
      const blendRaw = storage.get("kokoro.blendVoice");
      const blend = kokoroVoices.find(({ id }) => id === blendRaw && id !== primary)?.id;
      const weightRaw = storage.get("kokoro.blendWeight");
      return {
        engine,
        size,
        speaker: primary,
        ...(blend
          ? {
              blendVoice: blend,
              blendWeight:
                typeof weightRaw === "number" ? parseBlendWeight(String(weightRaw)) : kokoroDefaults.blendWeight,
            }
          : {}),
        speed,
        ...(output ? { outputDevice: output } : {}),
      };
    }
    if (engine === "nano-edge") {
      const voice = storage.get("nanoEdge.voice");
      const primary = nanoEdgeVoices.find(({ id }) => id === voice)?.id ?? nanoEdgeDefaults.voice;
      const blendRaw = storage.get("nanoEdge.blendVoice");
      const blend = nanoEdgeVoices.find(({ id }) => id === blendRaw && id !== primary)?.id;
      const weightRaw = storage.get("nanoEdge.blendWeight");
      const seedRaw = storage.get("nanoEdge.seed");
      const noiseRaw = storage.get("nanoEdge.noiseScale");
      const creakRaw = storage.get("nanoEdge.creakScale");
      return {
        engine,
        size,
        speaker: primary,
        ...(blend
          ? {
              blendVoice: blend,
              blendWeight:
                typeof weightRaw === "number" ? parseBlendWeight(String(weightRaw)) : nanoEdgeDefaults.blendWeight,
            }
          : {}),
        speed,
        ...(output ? { outputDevice: output } : {}),
        seed: typeof seedRaw === "number" ? parseTtsSeed(String(seedRaw)) : nanoEdgeDefaults.seed,
        noiseScale: typeof noiseRaw === "number" ? parseNanoEdgeScale(String(noiseRaw)) : nanoEdgeDefaults.noiseScale,
        creakScale: typeof creakRaw === "number" ? parseNanoEdgeScale(String(creakRaw)) : nanoEdgeDefaults.creakScale,
      };
    }
    if (engine === "audio8") {
      const tempRaw = storage.get("audio8.temperature");
      const topPRaw = storage.get("audio8.topP");
      const topKRaw = storage.get("audio8.topK");
      const seedRaw = storage.get("audio8.seed");
      const doSampleRaw = storage.get("audio8.doSample");
      const localRefAudio = storage.get("audio8.refAudio");
      const localRefText = storage.get("audio8.refText");
      const usingLocalRef =
        storage.get("audio8.speaker") === "local" && typeof localRefAudio === "string" && localRefAudio.length > 0;
      const seed = typeof seedRaw === "number" ? parseTtsSeed(String(seedRaw)) : undefined;
      return {
        engine,
        size,
        speed,
        ...(output ? { outputDevice: output } : {}),
        reference: usingLocalRef ? localRefAudio : saved?.reference,
        referenceText: usingLocalRef
          ? typeof localRefText === "string" && localRefText.trim()
            ? localRefText.trim()
            : undefined
          : saved?.settings?.sample,
        doSample: typeof doSampleRaw === "boolean" ? doSampleRaw : audio8Defaults.doSample,
        ...(seed !== undefined ? { seed } : {}),
        temperature: typeof tempRaw === "number" ? parseTtsTemperature(String(tempRaw)) : audio8Defaults.temperature,
        topP: typeof topPRaw === "number" ? parseTtsTopP(String(topPRaw)) : audio8Defaults.topP,
        topK: typeof topKRaw === "number" ? parseTtsTopK(String(topKRaw)) : audio8Defaults.topK,
      };
    }
    const selected = storage.get("qwen.speaker");
    const configuredLanguage = storage.get("qwen.language");
    const delivery = storage.get("qwen.delivery");
    const qTemp = storage.get("qwen.temperature");
    const qTopP = storage.get("qwen.topP");
    const qTopK = storage.get("qwen.topK");
    const qRep = storage.get("qwen.repetitionPenalty");
    const qStream = storage.get("qwen.stream");
    const qInterval = storage.get("qwen.streamingInterval");
    return {
      engine: "qwen",
      size,
      speaker: qwenSpeakers.find(({ id }) => id === selected)?.id ?? "aiden",
      reference: saved?.reference,
      referenceText: saved?.settings?.sample,
      language: qwenLanguages.find((item) => item === configuredLanguage),
      delivery: typeof delivery === "string" ? delivery : undefined,
      ...(typeof qTemp === "number" ? { temperature: parseTtsTemperature(String(qTemp)) } : {}),
      ...(typeof qTopP === "number" ? { topP: parseTtsTopP(String(qTopP)) } : {}),
      ...(typeof qTopK === "number" ? { topK: parseTtsTopK(String(qTopK)) } : {}),
      ...(typeof qRep === "number" ? { repetitionPenalty: parseQwenRepetitionPenalty(String(qRep)) } : {}),
      ...(typeof qStream === "boolean" ? { stream: qStream } : {}),
      ...(typeof qInterval === "number" ? { streamingInterval: parseQwenStreamingInterval(String(qInterval)) } : {}),
      speed,
      ...(output ? { outputDevice: output } : {}),
    };
  }

  async function refreshPlayback() {
    const current = session;
    if (!current) return;
    const revision = (current.playbackRevision ?? 0) + 1;
    current.playbackRevision = revision;
    const designId = selectedDesignId();
    const saved = designId ? (await designedSpeakers()).find(({ id }) => id === designId) : undefined;
    if (session !== current || revision !== current.playbackRevision) return;
    current.playback = playback(saved);
    current.controls?.setPlayback(current.playback);
    showVoiceControls(current);
  }

  async function setSynthesis(value?: string) {
    const current = configuredSynthesis();
    const synthesisOptions: readonly { value: TtsSynthesisChoice; label: string; description: string }[] = [
      {
        value: "0.6b",
        label: "Qwen3-TTS 0.6B",
        description: "Smaller Qwen MLX; 9 built-in voices + custom designs · 24 kHz",
      },
      {
        value: "1.7b",
        label: "Qwen3-TTS 1.7B",
        description: "Larger Qwen MLX; supports vocal delivery prompts + custom designs · 24 kHz",
      },
      {
        value: "tiny-voca",
        label: "Tiny Voca English (4.5M)",
        description: "Ultra-fast ONNX CPU (~27 MB); 8 voices in 4 styles, pitch controls · English",
      },
      {
        value: "kokoro",
        label: "Kokoro 82M",
        description: "Fast MLX (~327 MB); 54 voices across 9 languages · requires misaki[en]",
      },
      {
        value: "nano-edge",
        label: "Nano Edge TTS (3.3M)",
        description: "Ultra-fast ONNX Kokoro distill (~58 MB); 28 English voices, no espeak · English",
      },
      {
        value: "audio8",
        label: "Audio8 Realistic Air (0.6B)",
        description: "MLX DualAR (~2.5 GB); 23 languages, 44.1 kHz, zero-shot voice cloning",
      },
    ];
    const choice =
      value?.toLowerCase() ??
      (await relay.ui.select(
        "Text-to-speech synthesis model",
        synthesisOptions.map((item) => ({
          value: item.value,
          label: `${item.label}${current === item.value ? " (selected)" : ""}`,
          description: item.description,
        })),
        { signal: lifetime.signal },
      ));
    if (choice === undefined || disposed) return;
    const matched = ttsSynthesisChoices.find((item) => item === choice);
    if (!matched) {
      relay.ui.toast(`Use /voice synthesis ${ttsSynthesisChoices.join(" | ")}.`, "warning");
      return;
    }
    const nextEngine: TtsEngine = matched === "0.6b" || matched === "1.7b" ? "qwen" : matched;
    if (session && nextEngine !== "qwen") {
      const nextVoice =
        nextEngine === "kokoro"
          ? (kokoroVoices.find(({ id }) => id === storage.get("kokoro.voice"))?.id ?? kokoroDefaults.voice)
          : undefined;
      try {
        await findQwenPython(lifetime.signal, undefined, nextEngine, nextVoice);
      } catch (error) {
        await reportVoiceError(error, "Text-to-speech", lifetime.signal);
        return;
      }
      if (disposed) return;
    }
    if (choice === "0.6b" || choice === "1.7b") {
      storage.set("tts.engine", "qwen");
      storage.set("qwen.size", choice);
      await refreshPlayback();
      relay.ui.toast(`Qwen3-TTS ${choice.toUpperCase()}`);
      return;
    }
    storage.set("tts.engine", choice);
    await refreshPlayback();
    const picked = synthesisOptions.find((item) => item.value === choice);
    relay.ui.toast(`Text-to-speech: ${picked?.label ?? choice}`);
  }

  function configuredAudio8LocalReference(): { readonly path: string; readonly text?: string } | undefined {
    const refAudio = storage.get("audio8.refAudio");
    if (typeof refAudio !== "string" || !refAudio) return undefined;
    const refText = storage.get("audio8.refText");
    return {
      path: refAudio,
      ...(typeof refText === "string" && refText.trim() ? { text: refText.trim() } : {}),
    };
  }

  async function configureAudio8LocalReference(cwd: string): Promise<boolean> {
    const dialog = { signal: lifetime.signal };
    const existing = configuredAudio8LocalReference();
    let draftPath = existing?.path ?? "";
    let resolvedPath: string | undefined;
    while (!disposed) {
      const rawPath = await relay.ui.input(
        "Audio8 local reference audio file (zero-shot cloning)",
        "/path/to/reference.wav (blank to clear)",
        { ...dialog, defaultValue: draftPath },
      );
      if (rawPath === undefined || disposed) return false;
      const trimmedPath = rawPath.trim();
      if (!trimmedPath) {
        storage.delete("audio8.refAudio");
        storage.delete("audio8.refText");
        if (storage.get("audio8.speaker") === "local") storage.delete("audio8.speaker");
        await refreshPlayback();
        relay.ui.toast("Cleared Audio8 local reference audio.");
        return true;
      }
      draftPath = trimmedPath;
      const candidate = trimmedPath.startsWith("~/")
        ? join(homedir(), trimmedPath.slice(2))
        : resolve(cwd, trimmedPath);
      const info = await stat(candidate).catch(() => undefined);
      if (disposed) return false;
      if (!info?.isFile() || info.size <= 0) {
        relay.ui.toast("Expected an existing non-empty local audio file (e.g. WAV, MP3, M4A, or FLAC).", "warning");
        continue;
      }
      resolvedPath = candidate;
      break;
    }
    if (!resolvedPath || disposed) return false;
    let draftTranscript = existing?.text ?? "";
    while (!disposed) {
      const rawTranscript = await relay.ui.input(
        "Reference audio transcript (optional; improves cloning accuracy)",
        "Exact words spoken in the reference clip, or leave blank",
        { ...dialog, defaultValue: draftTranscript },
      );
      if (rawTranscript === undefined || disposed) return false;
      const transcript = rawTranscript.trim();
      if (transcript.length > 500) {
        draftTranscript = transcript;
        relay.ui.toast("Use at most 500 characters for the reference audio transcript.", "warning");
        continue;
      }
      storage.set("audio8.refAudio", resolvedPath);
      if (transcript) storage.set("audio8.refText", transcript);
      else storage.delete("audio8.refText");
      storage.set("audio8.speaker", "local");
      await refreshPlayback();
      relay.ui.toast(`Audio8 local reference: ${terminalText(basename(resolvedPath))}`);
      return true;
    }
    return false;
  }

  async function pickBlendVoice(
    title: string,
    primaryId: string,
    currentBlendId: string | undefined,
    catalog: readonly KokoroVoice[],
  ): Promise<string | undefined> {
    const primary = catalog.find(({ id }) => id === primaryId);
    const candidates = catalog
      .filter(({ id }) => id !== primaryId)
      .sort((a, b) => {
        const aSame = primary && a.langCode === primary.langCode ? 0 : 1;
        const bSame = primary && b.langCode === primary.langCode ? 0 : 1;
        return aSame - bSame;
      });
    return relay.ui.select(
      title,
      [
        {
          value: "",
          label: `Off (no blending)${currentBlendId ? "" : " (selected)"}`,
          description: "Use only the primary speaker",
        },
        ...candidates.map((voice) => ({
          value: voice.id,
          label: `${voice.label}${voice.id === currentBlendId ? " (selected)" : ""}`,
          description: `${voice.group} · ${voice.description}`,
        })),
      ],
      { signal: lifetime.signal },
    );
  }

  async function pickBlendWeight(title: string, currentWeight: number): Promise<number | undefined> {
    const dialog = { signal: lifetime.signal };
    while (!disposed) {
      const picked = await relay.ui.select(
        title,
        [
          ...blendWeightPresets.map((preset) => ({
            value: String(preset.value),
            label: `${preset.label}${Math.abs(currentWeight - preset.value) < 1e-6 ? " (selected)" : ""}`,
          })),
          { value: "custom", label: "Custom · 10%–90% (or 0.1–0.9)" },
        ],
        dialog,
      );
      if (picked === undefined || disposed) return undefined;
      const raw =
        picked === "custom"
          ? await relay.ui.input("Secondary voice weight (10%–90% or 0.1–0.9)", "e.g. 30% or 0.3", {
              ...dialog,
              defaultValue: `${Math.round(currentWeight * 100)}%`,
            })
          : picked;
      if (raw === undefined || disposed) continue;
      const parsed = parseBlendWeight(raw);
      if (parsed === undefined) {
        relay.ui.toast("Enter a blend weight from 10% to 90% (0.1 to 0.9).", "warning");
        continue;
      }
      return parsed;
    }
    return undefined;
  }

  async function configureTtsOptions(nested = false, cwd = process.cwd()): Promise<void> {
    const engine = configuredEngine();
    const dialog = { signal: lifetime.signal };
    if (engine === "qwen") {
      while (!disposed) {
        const current = playback();
        const supportsDelivery = current.size === "1.7b" || Boolean(selectedDesignId("qwen"));
        const temperature = current.temperature ?? qwenPlaybackDefaults.temperature;
        const topP = current.topP ?? qwenPlaybackDefaults.topP;
        const topK = current.topK ?? qwenPlaybackDefaults.topK;
        const repetitionPenalty = current.repetitionPenalty ?? qwenPlaybackDefaults.repetitionPenalty;
        const stream = current.stream ?? qwenPlaybackDefaults.stream;
        const streamingInterval = current.streamingInterval ?? qwenPlaybackDefaults.streamingInterval;
        const choice = await relay.ui.select(
          nested ? "Qwen3-TTS sampling & streaming" : "Qwen3-TTS options",
          [
            ...(!nested ? [{ value: "language", label: `Spoken language · ${current.language ?? "auto"}` }] : []),
            ...(!nested && supportsDelivery
              ? [
                  {
                    value: "delivery",
                    label: `Vocal delivery · ${current.delivery ? terminalText(current.delivery) : "default"}`,
                    description: "Applies to 1.7B built-in voices or regenerates a saved design",
                  },
                ]
              : []),
            {
              value: "temperature",
              label: `Temperature · ${temperature}${current.temperature === undefined ? " (default)" : ""}`,
              description:
                "Controls vocal randomness & expressiveness (0.05–2.0; lower is steadier, higher is livelier)",
            },
            {
              value: "topP",
              label: `Top-p · ${topP}${current.topP === undefined ? " (default)" : ""}`,
              description: "Nucleus sampling cutoff (0.05–1.0; lower trims unusual sounds)",
            },
            {
              value: "topK",
              label: `Top-k · ${topK}${current.topK === undefined ? " (default)" : ""}`,
              description: "Limits choices to top K audio tokens per step (0–200; 0 disables)",
            },
            {
              value: "repetitionPenalty",
              label: `Repetition penalty · ${repetitionPenalty}${current.repetitionPenalty === undefined ? " (default)" : ""}`,
              description: "Discourages repeated or stuck audio loops (1.0–2.0; 1.0 turns off)",
            },
            {
              value: "stream",
              label: `Streaming audio chunks · ${stream ? "On" : "Off"}`,
              description: "Decode audio in chunks during generation (faster codec decode) vs full utterance",
            },
            ...(stream
              ? [
                  {
                    value: "streamingInterval",
                    label: `Streaming chunk size · ${streamingInterval} s`,
                    description:
                      "Audio seconds per decoded chunk (0.2–10 s; smaller decodes sooner, larger sounds smoother)",
                  },
                ]
              : []),
            {
              value: "reset",
              label: "Reset sampling & streaming to defaults",
              description: "Temp 0.9 · Top-p 1 · Top-k 50 · Rep penalty 1.05 · Stream 0.4 s",
            },
            ...(nested ? [{ value: "back", label: "Back to text-to-speech" }] : []),
          ],
          dialog,
        );
        if (!choice || choice === "back" || disposed) return;
        if (choice === "language") await setLanguage();
        else if (choice === "delivery") await setDelivery("", true);
        else if (choice === "reset") {
          storage.delete("qwen.temperature");
          storage.delete("qwen.topP");
          storage.delete("qwen.topK");
          storage.delete("qwen.repetitionPenalty");
          storage.delete("qwen.stream");
          storage.delete("qwen.streamingInterval");
          await refreshPlayback();
          relay.ui.toast("Qwen3-TTS sampling and streaming reset to defaults.");
        } else if (choice === "temperature") {
          const input = await relay.ui.input(
            "Qwen3-TTS temperature (0.05–2.0; lower is steadier, higher is livelier)",
            `Blank resets to default (${qwenPlaybackDefaults.temperature})`,
            { ...dialog, defaultValue: String(temperature) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed ? qwenPlaybackDefaults.temperature : parseTtsTemperature(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a temperature from 0.05 to 2.0.", "warning");
            continue;
          }
          if (parsed === qwenPlaybackDefaults.temperature) storage.delete("qwen.temperature");
          else storage.set("qwen.temperature", parsed);
          await refreshPlayback();
          relay.ui.toast(`Qwen3-TTS temperature: ${parsed}`);
        } else if (choice === "topP") {
          const input = await relay.ui.input(
            "Qwen3-TTS top-p nucleus sampling (0.05–1.0; lower trims unusual sounds)",
            `Blank resets to default (${qwenPlaybackDefaults.topP})`,
            { ...dialog, defaultValue: String(topP) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed ? qwenPlaybackDefaults.topP : parseTtsTopP(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a top-p value from 0.05 to 1.0.", "warning");
            continue;
          }
          if (parsed === qwenPlaybackDefaults.topP) storage.delete("qwen.topP");
          else storage.set("qwen.topP", parsed);
          await refreshPlayback();
          relay.ui.toast(`Qwen3-TTS top-p: ${parsed}`);
        } else if (choice === "topK") {
          const input = await relay.ui.input(
            "Qwen3-TTS top-k token limit (0–200; 0 disables)",
            `Blank resets to default (${qwenPlaybackDefaults.topK})`,
            { ...dialog, defaultValue: String(topK) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed ? qwenPlaybackDefaults.topK : parseTtsTopK(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a whole number from 0 to 200 for top-k.", "warning");
            continue;
          }
          if (parsed === qwenPlaybackDefaults.topK) storage.delete("qwen.topK");
          else storage.set("qwen.topK", parsed);
          await refreshPlayback();
          relay.ui.toast(`Qwen3-TTS top-k: ${parsed}`);
        } else if (choice === "repetitionPenalty") {
          const input = await relay.ui.input(
            "Qwen3-TTS repetition penalty (1.0–2.0; discourages repeated audio loops)",
            `Blank resets to default (${qwenPlaybackDefaults.repetitionPenalty})`,
            { ...dialog, defaultValue: String(repetitionPenalty) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed ? qwenPlaybackDefaults.repetitionPenalty : parseQwenRepetitionPenalty(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a repetition penalty from 1.0 to 2.0.", "warning");
            continue;
          }
          if (parsed === qwenPlaybackDefaults.repetitionPenalty) storage.delete("qwen.repetitionPenalty");
          else storage.set("qwen.repetitionPenalty", parsed);
          await refreshPlayback();
          relay.ui.toast(`Qwen3-TTS repetition penalty: ${parsed}`);
        } else if (choice === "stream") {
          const picked = await relay.ui.select(
            "Qwen3-TTS streaming audio chunks",
            [
              {
                value: "on",
                label: `On (default)${stream ? " (selected)" : ""}`,
                description: "Decode audio in streaming chunks during generation",
              },
              {
                value: "off",
                label: `Off${!stream ? " (selected)" : ""}`,
                description: "Decode the full utterance at once before playback",
              },
            ],
            dialog,
          );
          if (picked === "on" || picked === "off") {
            if (picked === "on") storage.delete("qwen.stream");
            else storage.set("qwen.stream", false);
            await refreshPlayback();
            relay.ui.toast(`Qwen3-TTS streaming audio chunks: ${picked}`);
          }
        } else if (choice === "streamingInterval") {
          while (!disposed) {
            const picked = await relay.ui.select(
              "Qwen3-TTS streaming chunk size",
              [
                ...qwenStreamingIntervalPresets.map((preset) => ({
                  value: String(preset.value),
                  label: `${preset.label}${streamingInterval === preset.value ? " (selected)" : ""}`,
                })),
                { value: "custom", label: "Custom · 0.2–10 s" },
              ],
              dialog,
            );
            if (picked === undefined || disposed) break;
            const raw =
              picked === "custom"
                ? await relay.ui.input("Streaming chunk size in seconds (0.2–10)", "e.g. 0.8 or 1.5", {
                    ...dialog,
                    defaultValue: String(streamingInterval),
                  })
                : picked;
            if (raw === undefined || disposed) continue;
            const parsed = parseQwenStreamingInterval(raw);
            if (parsed === undefined) {
              relay.ui.toast("Enter a streaming chunk interval from 0.2 to 10 seconds.", "warning");
              continue;
            }
            if (parsed === qwenPlaybackDefaults.streamingInterval) storage.delete("qwen.streamingInterval");
            else storage.set("qwen.streamingInterval", parsed);
            await refreshPlayback();
            relay.ui.toast(`Qwen3-TTS streaming chunk size: ${parsed} s`);
            break;
          }
        }
      }
      return;
    }
    if (engine === "kokoro") {
      while (!disposed) {
        const current = playback();
        const primaryId = current.speaker ?? kokoroDefaults.voice;
        const primaryLabel = kokoroVoices.find(({ id }) => id === primaryId)?.label ?? primaryId;
        const blendId = current.blendVoice;
        const blendVoice = blendId ? kokoroVoices.find(({ id }) => id === blendId) : undefined;
        const blendWeight = current.blendWeight ?? kokoroDefaults.blendWeight;
        const item = await relay.ui.select(
          "Kokoro 82M voice blending",
          [
            {
              value: "blendVoice",
              label: `Blend voice · ${blendVoice ? `${blendVoice.label} (${blendVoice.group})` : "Off"}`,
              description: `Mix a second Kokoro voice with ${primaryLabel} (same language recommended)`,
            },
            ...(blendVoice
              ? [
                  {
                    value: "blendWeight",
                    label: `Blend ratio · ${Math.round((1 - blendWeight) * 100)}% primary / ${Math.round(blendWeight * 100)}% blend`,
                    description: "Share of the secondary voice in the blended timbre (10%–90%; default 50%)",
                  },
                ]
              : []),
            {
              value: "reset",
              label: "Reset voice blending",
              description: "Turn off secondary voice blending",
            },
            ...(nested ? [{ value: "back", label: "Back to text-to-speech" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("kokoro.blendVoice");
          storage.delete("kokoro.blendWeight");
          await refreshPlayback();
          relay.ui.toast("Kokoro voice blending turned off.");
        } else if (item === "blendVoice") {
          const picked = await pickBlendVoice("Kokoro blend voice", primaryId, blendId, kokoroVoices);
          if (picked === undefined || disposed) continue;
          if (!picked) {
            storage.delete("kokoro.blendVoice");
            await refreshPlayback();
            relay.ui.toast("Kokoro voice blending turned off.");
          } else {
            storage.set("kokoro.blendVoice", picked);
            await refreshPlayback();
            const label = kokoroVoices.find(({ id }) => id === picked)?.label ?? picked;
            relay.ui.toast(`Kokoro blend voice: ${label}`);
          }
        } else if (item === "blendWeight") {
          const parsed = await pickBlendWeight("Kokoro blend ratio", blendWeight);
          if (parsed === undefined || disposed) continue;
          if (Math.abs(parsed - kokoroDefaults.blendWeight) < 1e-6) storage.delete("kokoro.blendWeight");
          else storage.set("kokoro.blendWeight", parsed);
          await refreshPlayback();
          relay.ui.toast(
            `Kokoro blend ratio: ${Math.round((1 - parsed) * 100)}% primary / ${Math.round(parsed * 100)}% blend`,
          );
        }
      }
      return;
    }
    if (engine === "tiny-voca") {
      while (!disposed) {
        const current = playback();
        const pitchShift = current.pitchShift ?? tinyVocaDefaults.pitchShift;
        const pitchRange = current.pitchRange ?? tinyVocaDefaults.pitchRange;
        const pauseMs = current.pauseMs ?? tinyVocaDefaults.pauseMs;
        const item = await relay.ui.select(
          "Tiny Voca English options",
          [
            {
              value: "pitchShift",
              label: `Pitch shift · ${pitchShift > 0 ? `+${pitchShift}` : pitchShift} st`,
              description: "Semitone offset (−6 to +6); shifts baseline vocal pitch",
            },
            {
              value: "pitchRange",
              label: `Pitch range · ${pitchRange}×`,
              description: "Intonation expressiveness scale (0.5–2.0; 1.0 is default)",
            },
            {
              value: "pauseMs",
              label: `Inter-sentence pause · ${pauseMs} ms`,
              description: "Silence between sentences/clauses within an utterance (0–1000 ms; default 120 ms)",
            },
            {
              value: "reset",
              label: "Reset to defaults",
              description: "Pitch shift 0 st · Pitch range 1× · Pause 120 ms",
            },
            ...(nested ? [{ value: "back", label: "Back to text-to-speech" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("tinyVoca.pitchShift");
          storage.delete("tinyVoca.pitchRange");
          storage.delete("tinyVoca.pauseMs");
          await refreshPlayback();
          relay.ui.toast("Tiny Voca options reset to defaults.");
          continue;
        }
        if (item === "pitchShift") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Tiny Voca pitch shift (semitones)",
              [
                { value: "0", label: `Default · 0 st${pitchShift === 0 ? " (selected)" : ""}` },
                { value: "2", label: `Higher · +2 st${pitchShift === 2 ? " (selected)" : ""}` },
                { value: "1", label: `Slightly higher · +1 st${pitchShift === 1 ? " (selected)" : ""}` },
                { value: "-1", label: `Slightly lower · −1 st${pitchShift === -1 ? " (selected)" : ""}` },
                { value: "-2", label: `Lower · −2 st${pitchShift === -2 ? " (selected)" : ""}` },
                { value: "custom", label: "Custom · −6 to +6 st" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const input =
              choice === "custom"
                ? await relay.ui.input("Pitch shift in semitones (−6 to +6)", "e.g. 1.5 or -2", {
                    ...dialog,
                    defaultValue: String(pitchShift),
                  })
                : choice;
            if (input === undefined || disposed) continue;
            const parsed = parseTinyVocaPitchShift(input);
            if (parsed === undefined) {
              relay.ui.toast("Enter a pitch shift from -6 to +6 semitones.", "warning");
              continue;
            }
            if (parsed === tinyVocaDefaults.pitchShift) storage.delete("tinyVoca.pitchShift");
            else storage.set("tinyVoca.pitchShift", parsed);
            await refreshPlayback();
            relay.ui.toast(`Tiny Voca pitch shift: ${parsed > 0 ? `+${parsed}` : parsed} st`);
            break;
          }
        } else if (item === "pitchRange") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Tiny Voca pitch range (intonation)",
              [
                { value: "1", label: `Default · 1×${pitchRange === 1 ? " (selected)" : ""}` },
                { value: "0.75", label: `Calm · 0.75×${pitchRange === 0.75 ? " (selected)" : ""}` },
                { value: "1.25", label: `Expressive · 1.25×${pitchRange === 1.25 ? " (selected)" : ""}` },
                { value: "1.5", label: `Very expressive · 1.5×${pitchRange === 1.5 ? " (selected)" : ""}` },
                { value: "custom", label: "Custom · 0.5–2×" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const input =
              choice === "custom"
                ? await relay.ui.input("Pitch range multiplier (0.5–2.0)", "e.g. 1.2", {
                    ...dialog,
                    defaultValue: String(pitchRange),
                  })
                : choice;
            if (input === undefined || disposed) continue;
            const parsed = parseTinyVocaPitchRange(input);
            if (parsed === undefined) {
              relay.ui.toast("Enter a pitch range from 0.5 to 2.0.", "warning");
              continue;
            }
            if (parsed === tinyVocaDefaults.pitchRange) storage.delete("tinyVoca.pitchRange");
            else storage.set("tinyVoca.pitchRange", parsed);
            await refreshPlayback();
            relay.ui.toast(`Tiny Voca pitch range: ${parsed}×`);
            break;
          }
        } else if (item === "pauseMs") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Tiny Voca inter-sentence pause",
              [
                ...tinyVocaPausePresets.map((preset) => ({
                  value: String(preset.ms),
                  label: `${preset.label}${pauseMs === preset.ms ? " (selected)" : ""}`,
                })),
                { value: "custom", label: "Custom · 0–1000 ms" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const input =
              choice === "custom"
                ? await relay.ui.input("Inter-sentence pause in ms (0–1000)", "e.g. 150 or 0", {
                    ...dialog,
                    defaultValue: String(pauseMs),
                  })
                : choice;
            if (input === undefined || disposed) continue;
            const parsed = parseTinyVocaPauseMs(input);
            if (parsed === undefined) {
              relay.ui.toast("Enter a whole number from 0 to 1000 ms.", "warning");
              continue;
            }
            if (parsed === tinyVocaDefaults.pauseMs) storage.delete("tinyVoca.pauseMs");
            else storage.set("tinyVoca.pauseMs", parsed);
            await refreshPlayback();
            relay.ui.toast(`Tiny Voca inter-sentence pause: ${parsed} ms`);
            break;
          }
        }
      }
      return;
    }
    if (engine === "nano-edge") {
      while (!disposed) {
        const current = playback();
        const primaryId = current.speaker ?? nanoEdgeDefaults.voice;
        const primaryLabel = nanoEdgeVoices.find(({ id }) => id === primaryId)?.label ?? primaryId;
        const seed = current.seed ?? nanoEdgeDefaults.seed;
        const blendId = current.blendVoice;
        const blendVoice = blendId ? nanoEdgeVoices.find(({ id }) => id === blendId) : undefined;
        const blendWeight = current.blendWeight ?? nanoEdgeDefaults.blendWeight;
        const noiseScale = current.noiseScale ?? nanoEdgeDefaults.noiseScale;
        const creakScale = current.creakScale ?? nanoEdgeDefaults.creakScale;
        const item = await relay.ui.select(
          "Nano Edge TTS options",
          [
            {
              value: "seed",
              label: `Seed · ${seed}`,
              description: "Deterministic noise seed for prosody and intonation (0+; default 0)",
            },
            {
              value: "blendVoice",
              label: `Blend voice · ${blendVoice ? `${blendVoice.label} (${blendVoice.group})` : "Off"}`,
              description: `Mix a second Nano Edge voice with ${primaryLabel}`,
            },
            ...(blendVoice
              ? [
                  {
                    value: "blendWeight",
                    label: `Blend ratio · ${Math.round((1 - blendWeight) * 100)}% primary / ${Math.round(blendWeight * 100)}% blend`,
                    description: "Share of the secondary voice in the blended timbre (10%–90%; default 50%)",
                  },
                ]
              : []),
            {
              value: "noiseScale",
              label: `Noise scale · ${noiseScale}`,
              description: "Breathiness and decoder noise texture (0–2; default 1, 0 = cleanest)",
            },
            {
              value: "creakScale",
              label: `Creak scale · ${creakScale}`,
              description: "Vocal fry / glottal jitter intensity (0–2; default 1, 0 = smooth)",
            },
            {
              value: "reset",
              label: "Reset Nano Edge options to defaults",
              description: "Seed 0 · Blend off · Noise 1 · Creak 1",
            },
            ...(nested ? [{ value: "back", label: "Back to text-to-speech" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("nanoEdge.seed");
          storage.delete("nanoEdge.blendVoice");
          storage.delete("nanoEdge.blendWeight");
          storage.delete("nanoEdge.noiseScale");
          storage.delete("nanoEdge.creakScale");
          await refreshPlayback();
          relay.ui.toast("Nano Edge options reset to defaults.");
        } else if (item === "seed") {
          const input = await relay.ui.input(
            "Nano Edge deterministic noise seed (0 or higher)",
            "Blank or 0 uses the default seed",
            { ...dialog, defaultValue: String(seed) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed || trimmed === "default" ? nanoEdgeDefaults.seed : parseTtsSeed(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a whole number 0 or higher for the Nano Edge seed.", "warning");
            continue;
          }
          if (parsed === nanoEdgeDefaults.seed) storage.delete("nanoEdge.seed");
          else storage.set("nanoEdge.seed", parsed);
          await refreshPlayback();
          relay.ui.toast(`Nano Edge seed: ${parsed}`);
        } else if (item === "blendVoice") {
          const picked = await pickBlendVoice("Nano Edge blend voice", primaryId, blendId, nanoEdgeVoices);
          if (picked === undefined || disposed) continue;
          if (!picked) {
            storage.delete("nanoEdge.blendVoice");
            await refreshPlayback();
            relay.ui.toast("Nano Edge voice blending turned off.");
          } else {
            storage.set("nanoEdge.blendVoice", picked);
            await refreshPlayback();
            const label = nanoEdgeVoices.find(({ id }) => id === picked)?.label ?? picked;
            relay.ui.toast(`Nano Edge blend voice: ${label}`);
          }
        } else if (item === "blendWeight") {
          const parsed = await pickBlendWeight("Nano Edge blend ratio", blendWeight);
          if (parsed === undefined || disposed) continue;
          if (Math.abs(parsed - nanoEdgeDefaults.blendWeight) < 1e-6) storage.delete("nanoEdge.blendWeight");
          else storage.set("nanoEdge.blendWeight", parsed);
          await refreshPlayback();
          relay.ui.toast(
            `Nano Edge blend ratio: ${Math.round((1 - parsed) * 100)}% primary / ${Math.round(parsed * 100)}% blend`,
          );
        } else if (item === "noiseScale" || item === "creakScale") {
          const isNoise = item === "noiseScale";
          const currentVal = isNoise ? noiseScale : creakScale;
          const defaultVal = isNoise ? nanoEdgeDefaults.noiseScale : nanoEdgeDefaults.creakScale;
          const input = await relay.ui.input(
            isNoise
              ? "Nano Edge noise scale (0–2; 0 = cleanest, 1 = default)"
              : "Nano Edge creak scale (0–2; 0 = smooth, 1 = default)",
            "Blank resets to default (1)",
            { ...dialog, defaultValue: String(currentVal) },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          const parsed = !trimmed ? defaultVal : parseNanoEdgeScale(trimmed);
          if (parsed === undefined) {
            relay.ui.toast(`Enter a ${isNoise ? "noise" : "creak"} scale from 0 to 2.`, "warning");
            continue;
          }
          const key = isNoise ? "nanoEdge.noiseScale" : "nanoEdge.creakScale";
          if (parsed === defaultVal) storage.delete(key);
          else storage.set(key, parsed);
          await refreshPlayback();
          relay.ui.toast(`Nano Edge ${isNoise ? "noise" : "creak"} scale: ${parsed}`);
        }
      }
      return;
    }
    if (engine === "audio8") {
      while (!disposed) {
        const current = playback();
        const doSample = current.doSample ?? audio8Defaults.doSample;
        const seed = current.seed;
        const temperature = current.temperature ?? audio8Defaults.temperature;
        const topP = current.topP ?? audio8Defaults.topP;
        const topK = current.topK ?? audio8Defaults.topK;
        const localRef = configuredAudio8LocalReference();
        const usingLocalRef = storage.get("audio8.speaker") === "local" && Boolean(localRef);
        const item = await relay.ui.select(
          "Audio8 Realistic Air options",
          [
            {
              value: "mode",
              label: `Decoding mode · ${doSample ? "Sampling" : "Greedy"}`,
              description: "Sampling adds natural variation; greedy always picks the top token (deterministic)",
            },
            {
              value: "seed",
              label: `Seed · ${seed !== undefined ? seed : "Random"}`,
              description: "Fixed integer seed for reproducible speech, or blank for random",
            },
            {
              value: "temperature",
              label: `Temperature · ${temperature}`,
              description: doSample ? "0.05–2.0 (default 0.7)" : "0.05–2.0 · inactive in greedy mode",
            },
            {
              value: "topP",
              label: `Top-p · ${topP}`,
              description: doSample ? "0.05–1.0 (default 0.9)" : "0.05–1.0 · inactive in greedy mode",
            },
            {
              value: "topK",
              label: `Top-k · ${topK}`,
              description: doSample ? "0–200 (default 50)" : "0–200 · inactive in greedy mode",
            },
            {
              value: "reference",
              label: `Local reference audio · ${localRef ? `${terminalText(basename(localRef.path))}${usingLocalRef ? " (active)" : " (saved)"}` : "None"}`,
              description: "Zero-shot voice cloning from a local WAV/MP3/M4A/FLAC file",
            },
            {
              value: "reset",
              label: "Reset sampling & seed to defaults",
              description: "Sampling · Random seed · Temperature 0.7 · Top-p 0.9 · Top-k 50",
            },
            ...(nested ? [{ value: "back", label: "Back to text-to-speech" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("audio8.doSample");
          storage.delete("audio8.seed");
          storage.delete("audio8.temperature");
          storage.delete("audio8.topP");
          storage.delete("audio8.topK");
          await refreshPlayback();
          relay.ui.toast("Audio8 sampling and seed reset to defaults.");
          continue;
        }
        if (item === "mode") {
          const picked = await relay.ui.select(
            "Audio8 decoding mode",
            [
              {
                value: "sampling",
                label: `Sampling (default)${doSample ? " (selected)" : ""}`,
                description: "Natural variation using temperature, top-p, and top-k",
              },
              {
                value: "greedy",
                label: `Greedy (deterministic)${!doSample ? " (selected)" : ""}`,
                description: "Always picks the most likely audio token; ignores temperature/top-p/top-k",
              },
            ],
            dialog,
          );
          if (picked === "sampling" || picked === "greedy") {
            if (picked === "sampling") storage.delete("audio8.doSample");
            else storage.set("audio8.doSample", false);
            await refreshPlayback();
            relay.ui.toast(`Audio8 decoding mode: ${picked}`);
          }
          continue;
        }
        if (item === "seed") {
          const input = await relay.ui.input(
            "Audio8 random seed (0 or higher; blank for random)",
            "Blank uses a new random seed each utterance",
            { ...dialog, defaultValue: seed !== undefined ? String(seed) : "" },
          );
          if (input === undefined || disposed) continue;
          const trimmed = input.trim();
          if (!trimmed || trimmed.toLowerCase() === "random" || trimmed.toLowerCase() === "default") {
            storage.delete("audio8.seed");
            await refreshPlayback();
            relay.ui.toast("Audio8 seed: random");
          } else {
            const parsed = parseTtsSeed(trimmed);
            if (parsed === undefined) {
              relay.ui.toast("Enter a whole number 0 or higher, or leave blank for random.", "warning");
              continue;
            }
            storage.set("audio8.seed", parsed);
            await refreshPlayback();
            relay.ui.toast(`Audio8 seed: ${parsed}`);
          }
          continue;
        }
        if (item === "reference") {
          await configureAudio8LocalReference(cwd);
          continue;
        }
        const label =
          item === "temperature" ? "Temperature (0.05–2.0)" : item === "topP" ? "Top-p (0.05–1.0)" : "Top-k (0–200)";
        const currentValue = item === "temperature" ? temperature : item === "topP" ? topP : topK;
        const input = await relay.ui.input(`Audio8 ${label}`, "Blank resets to default", {
          ...dialog,
          defaultValue: String(currentValue),
        });
        if (input === undefined || disposed) continue;
        const trimmed = input.trim();
        if (item === "temperature") {
          const parsed = !trimmed ? audio8Defaults.temperature : parseTtsTemperature(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a temperature from 0.05 to 2.0.", "warning");
            continue;
          }
          if (parsed === audio8Defaults.temperature) storage.delete("audio8.temperature");
          else storage.set("audio8.temperature", parsed);
          await refreshPlayback();
          relay.ui.toast(`Audio8 temperature: ${parsed}`);
        } else if (item === "topP") {
          const parsed = !trimmed ? audio8Defaults.topP : parseTtsTopP(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a top-p value from 0.05 to 1.0.", "warning");
            continue;
          }
          if (parsed === audio8Defaults.topP) storage.delete("audio8.topP");
          else storage.set("audio8.topP", parsed);
          await refreshPlayback();
          relay.ui.toast(`Audio8 top-p: ${parsed}`);
        } else {
          const parsed = !trimmed ? audio8Defaults.topK : parseTtsTopK(trimmed);
          if (parsed === undefined) {
            relay.ui.toast("Enter a whole number from 0 to 200 for top-k.", "warning");
            continue;
          }
          if (parsed === audio8Defaults.topK) storage.delete("audio8.topK");
          else storage.set("audio8.topK", parsed);
          await refreshPlayback();
          relay.ui.toast(`Audio8 top-k: ${parsed}`);
        }
      }
    }
  }

  async function setLanguage(value?: string) {
    const engine = configuredEngine();
    if (engine !== "qwen") {
      relay.ui.toast(
        `Spoken language only applies to Qwen3-TTS (current engine: ${ttsEngineLabel(engine, configuredSize())}). Switch with /voice synthesis qwen.`,
        "warning",
      );
      return;
    }
    const choice =
      value?.toLowerCase() ??
      (await relay.ui.select(
        "Language spoken in replies",
        qwenLanguages.map((lang) => ({
          value: lang,
          label: lang === "auto" ? "Auto-detect" : `${lang[0]?.toUpperCase()}${lang.slice(1)}`,
        })),
        { signal: lifetime.signal },
      ));
    if (choice === undefined || disposed) return;
    if (!qwenLanguages.some((lang) => lang === choice)) {
      relay.ui.toast("Choose a language with /voice language.", "warning");
      return;
    }
    storage.set("qwen.language", choice);
    await refreshPlayback();
    relay.ui.toast(`Speech language: ${choice}`);
  }

  async function setDelivery(value: string, nested = false) {
    const engine = configuredEngine();
    if (engine !== "qwen") {
      relay.ui.toast(
        `Vocal delivery only applies to Qwen3-TTS (current engine: ${ttsEngineLabel(engine, configuredSize())}). Switch with /voice synthesis qwen.`,
        "warning",
      );
      return;
    }
    const selected = storage.get("qwen.speaker");
    if (typeof selected === "string" && /^[0-9a-f-]{36}$/u.test(selected)) {
      const saved = (await designedSpeakers()).find(({ id }) => id === selected);
      if (disposed) return;
      if (!saved) {
        relay.ui.toast("Saved voice reference is missing. Select a different speaker with /voice speaker.", "warning");
        return;
      }
      const delivery = value.trim();
      await createDesign({ original: saved, delivery: delivery === "default" ? "" : delivery }, nested);
      return;
    }
    const input =
      value ||
      (await relay.ui.input("Vocal delivery (1.7B built-in voices)", "Calm and unhurried, or default", {
        signal: lifetime.signal,
        defaultValue: playback().delivery,
      }));
    if (input === undefined || disposed) return;
    const description = input.trim();
    if (description.length > 240) {
      relay.ui.toast("Use at most 240 characters for vocal delivery.", "warning");
      return;
    }
    if (!description || description === "default") storage.delete("qwen.delivery");
    else storage.set("qwen.delivery", description);
    await refreshPlayback();
    const active = playback();
    relay.ui.toast(`Vocal delivery ${active.delivery ? "saved" : "reset"}. Applies only to 1.7B built-in voices.`);
  }

  let setupPopup = false;
  let playbackTest: AbortController | undefined;

  async function reportVoiceError(error: unknown, prefix: string, signal: AbortSignal) {
    if (disposed || signal.aborted) return;
    if (!(error instanceof VoiceSetupError)) {
      relay.ui.toast(`${prefix}: ${terminalText(String(error))}`, "error");
      return;
    }
    if (setupPopup) return;
    setupPopup = true;
    try {
      const message = `${terminalText(error.summary)}\n\n${error.instructions}\n${error.copyText}`;
      let detail = "";
      while (
        !disposed &&
        !signal.aborted &&
        (await relay.ui.confirm("Voice setup required", `${message}${detail}`, {
          signal,
          confirmLabel: error.copyLabel,
          cancelLabel: "Close",
        }))
      ) {
        if (disposed || signal.aborted) return;
        const copied = await copyVoiceSetupText(error.copyText, signal).catch(() => false);
        detail = copied ? "\nCopied to clipboard." : "\nClipboard unavailable. Copy the text above manually.";
      }
    } finally {
      setupPopup = false;
    }
  }

  function reportPlaybackFailure(error: unknown, threadId?: string) {
    const detail = terminalText(error instanceof Error ? error.message : String(error));
    relay.ui.setEditorStatus("voice-error", "Voice playback failed · /voice test");
    const block = relay.ui.addChatBlock({
      ...(threadId ? { threadId } : {}),
      blockType: "warning",
      content: `Voice playback failed: ${detail}\nRun /voice test with voice off to check the selected speaker without the microphone or agent.`,
    });
    relay.ui.toast(
      block ? "Voice playback failed. See chat for details." : `Voice playback failed: ${detail}`,
      "warning",
      10000,
    );
  }

  async function testPlayback(threadId: string | null) {
    if (session || designing || previewPlayback) {
      relay.ui.toast("Turn voice off and wait for the current preview or design before testing.", "warning");
      return;
    }
    relay.ui.setEditorStatus("voice-error", undefined);
    relay.ui.setEditorStatus("voice-test", "Preparing voice test");
    const current = new AbortController();
    playbackTest = current;
    const signal = AbortSignal.any([lifetime.signal, current.signal]); // effect-shape-allow: cancel the test on voice off or plugin shutdown.
    const work = async () => {
      const player = nativeVoicePlayer;
      const engine = configuredEngine();
      const designId = selectedDesignId(engine);
      const saved = designId ? (await designedSpeakers()).find(({ id }) => id === designId) : undefined;
      signal.throwIfAborted();
      if (designId && !saved) {
        return Promise.reject(
          new Error("Saved voice reference is missing. Select a different speaker with /voice speaker."),
        );
      }
      const options = playback(saved);
      if (engine === "audio8" && storage.get("audio8.speaker") === "local" && options.reference) {
        const refInfo = await stat(options.reference).catch(() => undefined);
        signal.throwIfAborted();
        if (!refInfo?.isFile() || refInfo.size <= 0) {
          return Promise.reject(
            new Error("Saved local reference audio file is missing. Choose another file with /voice speaker."),
          );
        }
      }
      const python = await findQwenPython(signal, undefined, engine, options.speaker);
      let sample = speakerSamples.english;
      if (engine === "kokoro") {
        const voice = kokoroVoices.find(({ id }) => id === options.speaker);
        sample = kokoroLanguageSamples[voice?.langCode ?? "a"];
      } else if (engine === "audio8") {
        const lang = saved?.settings?.language;
        sample = lang && lang !== "auto" ? speakerSamples[lang] : speakerSamples.english;
      } else if (engine === "qwen") {
        const builtin = qwenSpeakers.find(({ id }) => id === options.speaker);
        const language =
          options.language && options.language !== "auto"
            ? options.language
            : (saved?.settings?.language ?? builtin?.language ?? "english");
        sample = speakerSamples[language === "auto" ? "english" : language];
      }
      await playQwen(sample, options, python, player, signal, (event) => {
        if (!disposed) relay.ui.setEditorStatus("voice-test", speechProgressLabel(event));
      });
    };
    const attempt = work();
    previewPlayback = attempt;
    try {
      await attempt;
      if (!disposed && !signal.aborted)
        relay.ui.toast("Voice test finished. If you heard nothing, check your audio output and volume.", "info", 10000);
    } catch (error) {
      if (!disposed && !signal.aborted) {
        if (error instanceof VoiceSetupError) await reportVoiceError(error, "Voice test", signal);
        else reportPlaybackFailure(error, threadId ?? undefined);
      }
    } finally {
      if (playbackTest === current) playbackTest = undefined;
      if (previewPlayback === attempt) previewPlayback = undefined;
      if (!disposed) relay.ui.setEditorStatus("voice-test", undefined);
    }
  }

  async function withVoicePreview(signal: AbortSignal, play: (signal: AbortSignal) => Promise<void>) {
    await previewPlayback?.catch(() => {});
    signal.throwIfAborted();
    const current = session;
    if (current && !current.controls) return;
    const previewSignal = current ? AbortSignal.any([signal, current.controller.signal]) : signal; // effect-shape-allow: stop previews when the active voice session ends.
    const work = async () => {
      try {
        if (current) relay.ui.setEditorStatus("voice-preview", "Preview · mic paused, reply audio skipped");
        await current?.controls?.setPreviewing(true);
        previewSignal.throwIfAborted();
        await play(previewSignal);
      } finally {
        if (current && session === current) {
          await current.controls?.setPreviewing(false);
          relay.ui.setEditorStatus("voice-preview", undefined);
        }
      }
    };
    const playing = work();
    previewPlayback = playing;
    try {
      await playing;
    } finally {
      if (previewPlayback === playing) previewPlayback = undefined;
    }
  }

  async function createDesign(
    mode: "create" | "edit" | { original: DesignedSpeaker; delivery: string } = "create",
    nested = false,
  ) {
    const deliveryEdit = typeof mode === "object" ? mode : undefined;
    const edit = mode !== "create";
    if (designing) {
      relay.ui.toast("Finish or cancel the current design first.", "warning");
      return;
    }
    designing = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, designing.signal]); // effect-shape-allow: cancel dialogs, preview and generation together.
    let temporary: string | undefined;
    let uncommitted: string | undefined;
    try {
      const dialog = { signal };
      const saved = await designedSpeakers();
      const styleInput = (value?: string) =>
        relay.ui.input(
          deliveryEdit ? "Delivery for this saved voice" : "Voice design style prompt",
          "e.g. Speaks English with a noticeable French accent; never switches to French",
          { ...dialog, defaultValue: value },
        );
      const setupDraft = async () => {
        if (mode === "edit" && !saved.length) {
          relay.ui.toast("No saved voice designs.");
          return;
        }
        while (!signal.aborted) {
          const selected =
            mode === "edit"
              ? await relay.ui.select(
                  "Edit a saved voice design",
                  saved.map(({ id, label }) => ({ value: id, label: terminalText(label) })),
                  dialog,
                )
              : undefined;
          const original = deliveryEdit?.original ?? saved.find(({ id }) => id === selected);
          if ((edit && !original) || signal.aborted) return;
          let name = original?.label;
          while (!signal.aborted) {
            const label =
              deliveryEdit?.original.label ??
              (
                await relay.ui.input(edit ? "Name your edited voice" : "Name your new voice", "e.g. Calm narrator", {
                  ...dialog,
                  defaultValue: name,
                })
              )?.trim();
            if (!label || signal.aborted) break;
            if (
              label.length > 60 ||
              saved.some((entry) => entry.id !== original?.id && entry.label.toLowerCase() === label.toLowerCase())
            ) {
              relay.ui.toast("Use a unique voice name of at most 60 characters.", "warning");
              if (nested && !deliveryEdit) continue;
              return;
            }
            name = label;
            const description = (deliveryEdit?.delivery || (await styleInput(original?.description)))?.trim();
            if (signal.aborted) return;
            if (!description) {
              if (nested && !deliveryEdit) continue;
              return;
            }
            if (description.length > 400) {
              relay.ui.toast("Use at most 400 characters for a voice design.", "warning");
              return;
            }
            return { original, label, description };
          }
          if (!nested || mode !== "edit") return;
        }
      };
      const setup = await setupDraft();
      if (!setup) return;
      const { original, label } = setup;
      let description = setup.description;
      let settings = original?.settings ?? defaultQwenDesign;
      let draft: string | undefined;
      let python: string | undefined;
      async function previewDraft(file: string) {
        try {
          await withVoicePreview(signal, (previewSignal) =>
            playVoiceReference(
              file,
              playback().speed ?? 1,
              previewSignal,
              nativeVoicePlayer,
              undefined,
              outputDevice(),
            ),
          );
        } catch (error) {
          await reportVoiceError(error, "Voice draft preview", signal);
        }
      }

      await mkdir(designedDir, { recursive: true, mode: 0o700 });
      const pending = join(designedDir, `.draft-${uuid()}`);
      await mkdir(pending, { mode: 0o700 });
      temporary = pending;
      while (!signal.aborted) {
        const action = await relay.ui.select(
          `Voice draft · ${terminalText(label)}`,
          [
            {
              value: "generate",
              label: draft ? "Generate another sample" : "Generate draft audio",
              description: "Qwen3-TTS 1.7B VoiceDesign",
            },
            ...(draft
              ? [
                  { value: "preview", label: "Replay reference audio" },
                  {
                    value: "test-clone",
                    label: "Test on a new sentence",
                    description:
                      configuredEngine() === "audio8"
                        ? "Hear how Audio8 reproduces this draft"
                        : "Hear how the Qwen Base playback model reproduces this draft",
                  },
                  { value: "accept", label: edit ? "Accept changes" : "Save and select voice" },
                ]
              : []),
            { value: "prompt", label: "Edit voice and delivery prompt", description: terminalText(description) },
            { value: "sample", label: "Edit sample text", description: terminalText(settings.sample) },
            { value: "language", label: `Language · ${settings.language}` },
            ...designNumbers.map(({ key, label }) => ({
              value: key,
              label: `${label} · ${settings[key] ?? (key === "maxTokens" ? 512 : "Model default")}`,
            })),
            { value: "discard", label: nested ? "Discard draft and go back" : "Discard draft" },
          ],
          dialog,
        );
        if (!action || action === "discard" || signal.aborted) return;
        if (action === "generate") {
          python ??= await findQwenPython(signal);
          signal.throwIfAborted();
          const file = join(pending, `${uuid()}.wav`);
          const progress = relay.ui.setWidget("voice-design", {
            placement: "aboveEditor",
            render: () => [{ text: `Designing ${terminalText(label)} with Qwen3-TTS · /voice cancel-design to stop` }],
          });
          try {
            await designQwenVoice(description, file, python, signal, settings);
            signal.throwIfAborted();
            if (draft) await rm(draft, { force: true });
            draft = file;
          } finally {
            progress?.dispose();
          }
          await previewDraft(file);
          continue;
        }
        if (action === "preview" && draft) {
          await previewDraft(draft);
          continue;
        }
        if (action === "test-clone" && draft) {
          const file = draft;
          const previewStatus = (message: string | undefined) =>
            relay.ui.setEditorStatus("voice-draft-test", message && `${message} · /voice cancel-design to stop`);
          try {
            previewStatus("Preparing draft playback test");
            const activeEngine = configuredEngine();
            const testEngine = activeEngine === "audio8" ? "audio8" : "qwen";
            python ??= await findQwenPython(signal, undefined, testEngine);
            const runtime = python;
            const current = playback();
            const voice =
              testEngine === "audio8"
                ? { ...current, engine: "audio8" as const, reference: file, referenceText: settings.sample }
                : {
                    ...current,
                    engine: "qwen" as const,
                    size: configuredSize(),
                    reference: file,
                    referenceText: settings.sample,
                  };
            const language = voice.language && voice.language !== "auto" ? voice.language : settings.language;
            await withVoicePreview(signal, (previewSignal) =>
              playQwen(
                speakerSamples[language === "auto" ? "english" : language],
                voice,
                runtime,
                nativeVoicePlayer,
                previewSignal,
                (event) => {
                  if (!signal.aborted) previewStatus(speechProgressLabel(event));
                },
              ),
            );
          } catch (error) {
            await reportVoiceError(error, "Voice draft playback test", signal);
          } finally {
            if (!disposed) previewStatus(undefined);
          }
          continue;
        }
        if (action === "accept" && draft) {
          const metadata = JSON.stringify({ label, description, settings, reference: basename(draft) });
          const manifest = join(pending, "design.json");
          await Bun.write(manifest, metadata);
          if (original) {
            const directory = join(designedDir, original.id);
            const lock = join(directory, ".publishing");
            const acquired = await mkdir(lock).then(
              () => true,
              (error: NodeJS.ErrnoException) => (error.code === "EEXIST" ? false : Promise.reject(error)),
            );
            if (!acquired) {
              relay.ui.toast(
                "This voice is locked for editing. If a save was interrupted, close all Relay instances and see Voice configuration for recovery.",
                "warning",
              );
              continue;
            }
            try {
              const latest = (await designedSpeakers()).find(({ id }) => id === original.id);
              if (latest?.reference !== original.reference) {
                relay.ui.toast(
                  "The saved voice changed during editing. Start a new edit so you don’t overwrite it.",
                  "warning",
                );
                return;
              }
              signal.throwIfAborted();
              const reference = join(directory, basename(draft));
              await rename(draft, reference);
              uncommitted = reference;
              signal.throwIfAborted();
              publishingDesign = true;
              await rename(manifest, join(directory, "design.json"));
              uncommitted = undefined;
            } finally {
              await rm(lock, { force: true, recursive: true });
            }
          } else {
            signal.throwIfAborted();
            publishingDesign = true;
            await rename(pending, join(designedDir, basename(pending).slice(".draft-".length)));
            temporary = undefined;
          }
          if (disposed) return;
          const activeEngine = configuredEngine();
          const supportsDesign = activeEngine === "qwen" || activeEngine === "audio8";
          if (!deliveryEdit) {
            const designId = original?.id ?? basename(pending).slice(".draft-".length);
            storage.set(activeEngine === "audio8" ? "audio8.speaker" : "qwen.speaker", designId);
          }
          await refreshPlayback();
          relay.ui.toast(
            deliveryEdit
              ? `Saved delivery for ${terminalText(label)}.`
              : supportsDesign
                ? `Saved and selected ${terminalText(label)}.`
                : `Saved ${terminalText(label)}. Switch to Qwen3-TTS or Audio8 with /voice synthesis to use it.`,
          );
          return;
        }
        if (action === "prompt" || action === "sample") {
          const input = (
            action === "prompt"
              ? await styleInput(description)
              : await relay.ui.input(
                  "Text spoken in the draft sample",
                  "Use a short passage in the selected language",
                  { ...dialog, defaultValue: settings.sample },
                )
          )?.trim();
          const limit = action === "prompt" ? 400 : 300;
          if (!input || signal.aborted) continue;
          if (input.length > limit) {
            relay.ui.toast(`Use at most ${limit} characters.`, "warning");
            continue;
          }
          if (action === "prompt") description = input;
          else settings = { ...settings, sample: input };
        } else if (action === "language") {
          const choice = await relay.ui.select("Language for the reference sample", qwenLanguages, dialog);
          const language = qwenLanguages.find((value) => value === choice);
          if (!language || signal.aborted) continue;
          settings = { ...settings, language };
        } else {
          const control = designNumbers.find(({ key }) => key === action);
          if (!control) continue;
          const input = (
            await relay.ui.input(`${control.label} (${control.min}–${control.max})`, "Blank uses the default", {
              ...dialog,
              defaultValue: settings[control.key]?.toString(),
            })
          )?.trim();
          if (input === undefined || signal.aborted) continue;
          const value = input ? Number(input) : undefined;
          if (
            value !== undefined &&
            (!Number.isFinite(value) ||
              value < control.min ||
              value > control.max ||
              ("whole" in control && !Number.isInteger(value)))
          ) {
            relay.ui.toast(
              `Enter a value between ${control.min} and ${control.max}${"whole" in control ? " (whole numbers only)" : ""}.`,
              "warning",
            );
            continue;
          }
          settings = { ...settings, [control.key]: value };
        }
        if (draft) await rm(draft, { force: true });
        draft = undefined;
      }
    } catch (error) {
      await reportVoiceError(error, "Voice design", signal);
    } finally {
      try {
        if (uncommitted) await rm(uncommitted, { force: true });
        if (temporary) await rm(temporary, { force: true, recursive: true });
      } finally {
        publishingDesign = false;
        designing = undefined;
      }
    }
  }

  async function forgetSpeaker() {
    if (session || designing || previewPlayback) {
      relay.ui.toast("Stop voice and wait for previews and designs to finish first.", "warning");
      return;
    }
    const saved = await designedSpeakers();
    if (!saved.length) {
      relay.ui.toast("No saved voice designs.");
      return;
    }
    const id = await relay.ui.select(
      "Remove a saved voice design",
      saved.map(({ id, label }) => ({ value: id, label: terminalText(label) })),
      { signal: lifetime.signal },
    );
    const speaker = saved.find((item) => item.id === id);
    if (!speaker || disposed || session || designing || previewPlayback) return;
    if (
      !(await relay.ui.confirm("Remove voice design", `Delete ${terminalText(speaker.label)}?`)) ||
      disposed ||
      session ||
      designing ||
      previewPlayback
    )
      return;
    const retired = join(designedDir, `.removed-${uuid()}`);
    await rename(join(designedDir, speaker.id), retired);
    await rm(retired, { force: true, recursive: true });
    if (disposed) return;
    if (storage.get("qwen.speaker") === speaker.id) storage.delete("qwen.speaker");
    if (storage.get("audio8.speaker") === speaker.id) storage.delete("audio8.speaker");
    relay.ui.toast(`Removed ${terminalText(speaker.label)}.`);
  }

  function microphone() {
    const name = storage.get("capture.mic");
    return typeof name === "string" && name ? name : undefined;
  }

  function speechThreshold() {
    const db = storage.get("capture.thresholdDb");
    return typeof db === "number" && Number.isInteger(db) && db >= -60 && db <= -15
      ? voiceThresholdFromDb(db)
      : defaultVoiceThreshold;
  }

  async function restartActiveSession() {
    const active = session;
    if (!active || disposed) return;
    const { threadId, muted, spokenReplies } = active;
    stop(false);
    await start(threadId, { muted, spokenReplies });
  }

  async function setMicrophone(value: string) {
    const previous = microphone();
    if (value === "default") {
      storage.delete("capture.mic");
      if (session && previous !== undefined) await restartActiveSession();
      relay.ui.toast("Microphone: system default");
      return;
    }
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]); // effect-shape-allow: bound device discovery.
    try {
      const devices = await listVoiceInputDevices(signal);
      if (disposed) return;
      const current = microphone();
      const name = await relay.ui.select(
        "Microphone input",
        [
          {
            value: "",
            label: `System default${current ? "" : " (selected)"}`,
            description: "Follow macOS default input device",
          },
          ...Array.from(new Set(devices.map((entry) => entry.name))).map((device) => ({
            value: device,
            label: `${terminalText(device)}${device === current ? " (selected)" : ""}`,
          })),
        ],
        { signal: lifetime.signal },
      );
      if (name === undefined || disposed) return;
      if (!name) storage.delete("capture.mic");
      else if (devices.some((device) => device.name === name)) storage.set("capture.mic", name);
      else return;
      const next = microphone();
      if (session && next !== previous) await restartActiveSession();
      relay.ui.toast(`Microphone: ${terminalText(name || "system default")}`);
    } catch (error) {
      await reportVoiceError(error, "Microphone", lifetime.signal);
    }
  }

  async function setOutputDevice(value: string) {
    if (value === "default") {
      storage.delete("playback.outputDevice");
      await refreshPlayback();
      relay.ui.toast("Audio output: system default");
      return;
    }
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]); // effect-shape-allow: bound output device discovery.
    try {
      const devices = await listVoiceOutputDevices(signal);
      if (disposed) return;
      const current = outputDevice();
      const systemDefault = devices.find((entry) => entry.isDefault)?.name;
      const name = await relay.ui.select(
        "Audio output (speaker)",
        [
          {
            value: "",
            label: `System default${current ? "" : " (selected)"}`,
            description: systemDefault
              ? `Follow macOS default (${terminalText(systemDefault)})`
              : "Follow macOS default output device",
          },
          ...devices.map((device) => ({
            value: device.name,
            label: `${terminalText(device.name)}${device.name === current ? " (selected)" : ""}`,
            description: device.isDefault ? "Current macOS default" : undefined,
          })),
        ],
        { signal: lifetime.signal },
      );
      if (name === undefined || disposed) return;
      if (!name) storage.delete("playback.outputDevice");
      else if (devices.some((device) => device.name === name)) storage.set("playback.outputDevice", name);
      else return;
      await refreshPlayback();
      relay.ui.toast(`Audio output: ${terminalText(name || "system default")}`);
    } catch (error) {
      await reportVoiceError(error, "Audio output", lifetime.signal);
    }
  }

  async function setSensitivity(value?: string, nested = false): Promise<void> {
    while (!disposed) {
      const dialog = { signal: lifetime.signal };
      const choice =
        value ??
        (await relay.ui.select(
          "Speech detection sensitivity",
          [
            { value: "default", label: "Default · −37 dBFS" },
            { value: "-45", label: "More sensitive · −45 dBFS", description: "For quiet microphones or soft speech" },
            { value: "-52", label: "Most sensitive · −52 dBFS", description: "Use only in a quiet room" },
            { value: "-30", label: "Less sensitive · −30 dBFS", description: "For loud inputs or noisy rooms" },
            { value: "custom", label: "Custom · −60 to −15 dBFS" },
          ],
          dialog,
        ));
      if (choice === undefined || disposed) return;
      const input =
        choice === "custom"
          ? await relay.ui.input("Speech threshold (−60 to −15 dBFS)", "e.g. -45", {
              ...dialog,
              defaultValue: String(voiceLevelDb(speechThreshold())),
            })
          : choice;
      if (input === undefined || disposed) {
        if (nested && value === undefined && !disposed) continue;
        return;
      }
      if (input === "default") storage.delete("capture.thresholdDb");
      else {
        const db = Number(input);
        if (!Number.isInteger(db) || db < -60 || db > -15) {
          relay.ui.toast("Enter a whole number from -60 to -15 dBFS.", "warning");
          return;
        }
        storage.set("capture.thresholdDb", db);
      }
      const nextThreshold = speechThreshold();
      session?.controls?.setThreshold(nextThreshold);
      relay.ui.toast(`Speech threshold: ${voiceLevelDb(nextThreshold)} dBFS`);
      return;
    }
  }

  function savedCustomTone() {
    const style = storage.get("customTone");
    return typeof style === "string" ? customReplyTone(style) : undefined;
  }

  function configuredTone() {
    const tone = storage.get("tone");
    return (tone === "custom" ? savedCustomTone() : replyTones.find(({ value }) => value === tone)) ?? replyTones[0];
  }

  async function previewSpeaker(play: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    if (disposed || designing) return;
    try {
      const cancelled = Effect.callback<void>((resume) => {
        const onAbort = () => resume(Effect.void);
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener("abort", onAbort));
      });
      await runEffect(Effect.sleep(speakerPreviewDelayMs).pipe(Effect.race(cancelled)));
      if (signal.aborted || disposed || designing) return;
      await withVoicePreview(signal, play);
    } catch (error) {
      if (!signal.aborted && !disposed) relay.ui.toast(`Voice preview: ${terminalText(String(error))}`, "warning");
    }
  }

  async function setSpeaker(filter: string, nested = false, cwd = process.cwd()) {
    const engine = configuredEngine();
    const query = filter.trim().toLowerCase();
    const dialog = { signal: lifetime.signal };
    if (query === "default") {
      if (engine === "tiny-voca") {
        storage.delete("tinyVoca.voice");
        await refreshPlayback();
        relay.ui.toast("Speaker: Assistant (F)");
      } else if (engine === "kokoro") {
        storage.delete("kokoro.voice");
        await refreshPlayback();
        relay.ui.toast("Speaker: Heart (F)");
      } else if (engine === "nano-edge") {
        storage.delete("nanoEdge.voice");
        await refreshPlayback();
        relay.ui.toast("Speaker: Heart (F)");
      } else if (engine === "audio8") {
        storage.delete("audio8.speaker");
        await refreshPlayback();
        relay.ui.toast("Speaker: Audio8 default (no reference)");
      } else {
        storage.delete("qwen.speaker");
        await refreshPlayback();
        relay.ui.toast("Speaker: Aiden");
      }
      return;
    }

    const options = playback();

    if (engine === "tiny-voca") {
      const selected = options.speaker ?? tinyVocaDefaults.voice;
      const matches = tinyVocaVoices.filter((voice) =>
        `${voice.id} ${voice.label} ${voice.style} ${voice.gender}`.toLowerCase().includes(query),
      );
      if (!matches.length) {
        relay.ui.toast("No matching Tiny Voca voices.", "warning");
        return;
      }
      let python: string;
      try {
        python = await findQwenPython(lifetime.signal, undefined, "tiny-voca");
      } catch (error) {
        await reportVoiceError(error, "Voice preview", lifetime.signal);
        return;
      }
      const chosen = await relay.ui.select(
        "Tiny Voca English voices",
        matches.map((voice) => ({
          value: voice.id,
          label: `${voice.label}${voice.id === selected ? " (selected)" : ""}`,
          description: voice.description,
        })),
        {
          ...dialog,
          onHighlight(value) {
            const voice = matches.find(({ id }) => id === value);
            if (!voice) return;
            const preview = new AbortController();
            void previewSpeaker(
              (signal) =>
                playQwen(speakerSamples.english, { ...options, speaker: voice.id }, python, nativeVoicePlayer, signal),
              preview.signal,
            );
            return () => preview.abort();
          },
        },
      );
      if (disposed || !chosen) return;
      const picked = matches.find(({ id }) => id === chosen);
      if (!picked) return;
      storage.set("tinyVoca.voice", picked.id);
      await refreshPlayback();
      relay.ui.toast(`Speaker: ${picked.label}`);
      return;
    }

    if (engine === "kokoro" || engine === "nano-edge") {
      const catalog: readonly KokoroVoice[] = engine === "kokoro" ? kokoroVoices : nanoEdgeVoices;
      const storageKey = engine === "kokoro" ? "kokoro.voice" : "nanoEdge.voice";
      const titlePrefix = engine === "kokoro" ? "Kokoro 82M" : "Nano Edge TTS";
      const selected = options.speaker ?? (engine === "kokoro" ? kokoroDefaults.voice : nanoEdgeDefaults.voice);
      const matches = catalog.filter((voice) =>
        `${voice.id} ${voice.label} ${voice.group} ${voice.gender}`.toLowerCase().includes(query),
      );
      const groups = [...new Set(matches.map(({ langCode }) => langCode))];
      if (!groups.length) {
        relay.ui.toast(`No matching ${titlePrefix} voices.`, "warning");
        return;
      }
      let python: string;
      try {
        python = await findQwenPython(lifetime.signal, undefined, engine);
      } catch (error) {
        await reportVoiceError(error, "Voice preview", lifetime.signal);
        return;
      }
      const direct = Boolean(query && groups.length === 1);
      while (!disposed) {
        const group = direct
          ? groups[0]
          : await relay.ui.select(
              `${titlePrefix} · choose language or accent`,
              groups.map((langCode) => ({
                value: langCode,
                label: kokoroLanguageGroups[langCode],
                description:
                  langCode === "j"
                    ? "Requires misaki[ja]"
                    : langCode === "z"
                      ? "Requires misaki[zh]"
                      : `${matches.filter((v) => v.langCode === langCode).length} voices`,
              })),
              dialog,
            );
        if (!group || disposed) return;
        const langCode = groups.find((code) => code === group);
        if (!langCode) return;
        const entries = matches.filter((voice) => voice.langCode === langCode);
        const chosen = await relay.ui.select(
          `${titlePrefix} voices · ${kokoroLanguageGroups[langCode]}`,
          [
            ...(!direct ? [{ value: "", label: "Back to languages" }] : []),
            ...entries.map((voice) => ({
              value: voice.id,
              label: `${voice.label}${voice.id === selected ? " (selected)" : ""}`,
              description: voice.description,
            })),
          ],
          {
            ...dialog,
            onHighlight(value) {
              const voice = entries.find(({ id }) => id === value);
              if (!voice) return;
              const preview = new AbortController();
              void previewSpeaker(
                (signal) =>
                  playQwen(
                    kokoroLanguageSamples[voice.langCode],
                    { ...options, speaker: voice.id },
                    python,
                    nativeVoicePlayer,
                    signal,
                  ),
                preview.signal,
              );
              return () => preview.abort();
            },
          },
        );
        if (disposed) return;
        if ((chosen === "" || (chosen === undefined && nested)) && !direct) continue;
        if (chosen === undefined) return;
        const picked = entries.find(({ id }) => id === chosen);
        if (!picked) return;
        if (engine === "kokoro") {
          const code = kokoroLangCodeForVoice(picked.id);
          if (code === "j" || code === "z") {
            try {
              await findQwenPython(lifetime.signal, undefined, "kokoro", picked.id);
            } catch (error) {
              await reportVoiceError(error, "Kokoro voice setup", lifetime.signal);
              continue;
            }
          }
        }
        storage.set(storageKey, picked.id);
        await refreshPlayback();
        relay.ui.toast(`Speaker: ${picked.label}`);
        return;
      }
      return;
    }

    if (engine === "audio8") {
      const localRef = configuredAudio8LocalReference();
      const isLocalSelected = storage.get("audio8.speaker") === "local" && Boolean(localRef);
      const selected = isLocalSelected ? "local" : (selectedDesignId("audio8") ?? "");
      const saved = (await designedSpeakers()).filter(({ label }) => label.toLowerCase().includes(query));
      const includeDefault = !query || "default no reference unconditioned".includes(query);
      const includeLocal =
        !query ||
        `local reference audio file zero-shot clone ${localRef ? basename(localRef.path) : ""}`
          .toLowerCase()
          .includes(query);
      if (!includeDefault && !includeLocal && !saved.length) {
        relay.ui.toast("No matching Audio8 speakers or saved designs.", "warning");
        return;
      }
      let python: string | undefined;
      if (includeDefault) {
        try {
          python = await findQwenPython(lifetime.signal, undefined, "audio8");
        } catch (error) {
          await reportVoiceError(error, "Voice preview", lifetime.signal);
          return;
        }
      }
      const chosen = await relay.ui.select(
        "Audio8 Realistic Air voice",
        [
          ...(includeDefault
            ? [
                {
                  value: "default",
                  label: `Default (no reference)${selected ? "" : " (selected)"}`,
                  description:
                    saved.length || localRef
                      ? "Unconditioned realistic voice · 23 languages"
                      : "Unconditioned voice · choose a local file or /voice design to clone a voice",
                },
              ]
            : []),
          ...(includeLocal && localRef
            ? [
                {
                  value: "local",
                  label: `Local audio · ${terminalText(basename(localRef.path))}${isLocalSelected ? " (selected)" : ""}`,
                  description: `Zero-shot clone from ${terminalText(localRef.path)}`,
                },
              ]
            : []),
          ...(includeLocal
            ? [
                {
                  value: "choose-local",
                  label: localRef ? "Change local reference audio…" : "Use a local audio file…",
                  description: "Zero-shot voice cloning from a local WAV/MP3/M4A/FLAC clip",
                },
              ]
            : []),
          ...saved.map((entry) => ({
            value: entry.id,
            label: `${terminalText(entry.label)}${entry.id === selected ? " (selected)" : ""}`,
            description: "Zero-shot cloned voice from saved reference",
          })),
        ],
        {
          ...dialog,
          onHighlight(value) {
            const design = saved.find(({ id }) => id === value);
            const previewLocal = value === "local" && localRef ? localRef.path : undefined;
            if (!design && !previewLocal && (value !== "default" || !python)) return;
            const preview = new AbortController();
            const runtimePython = python;
            void previewSpeaker(async (signal) => {
              const refPath = design?.reference ?? previewLocal;
              if (refPath)
                await playVoiceReference(
                  refPath,
                  options.speed ?? 1,
                  signal,
                  nativeVoicePlayer,
                  undefined,
                  options.outputDevice,
                  runtimePython,
                );
              else if (runtimePython)
                await playQwen(
                  speakerSamples.english,
                  { ...options, reference: undefined, referenceText: undefined },
                  runtimePython,
                  nativeVoicePlayer,
                  signal,
                );
            }, preview.signal);
            return () => preview.abort();
          },
        },
      );
      if (disposed || !chosen) return;
      if (chosen === "default") {
        storage.delete("audio8.speaker");
        await refreshPlayback();
        relay.ui.toast("Speaker: Audio8 default (no reference)");
        return;
      }
      if (chosen === "local" && localRef) {
        storage.set("audio8.speaker", "local");
        await refreshPlayback();
        relay.ui.toast(`Speaker: ${terminalText(basename(localRef.path))} (local reference)`);
        return;
      }
      if (chosen === "choose-local") {
        await configureAudio8LocalReference(cwd);
        return;
      }
      const entry = saved.find(({ id }) => id === chosen);
      if (!entry) return;
      storage.set("audio8.speaker", entry.id);
      await refreshPlayback();
      relay.ui.toast(`Speaker: ${terminalText(entry.label)}`);
      return;
    }

    const selected = storage.get("qwen.speaker") ?? "aiden";
    const speakers = qwenSpeakers.filter((item) => `${item.label} ${item.language}`.toLowerCase().includes(query));
    const saved = (await designedSpeakers()).filter(({ label }) => label.toLowerCase().includes(query));
    const groups = [...new Set(speakers.map(({ language }) => language)), ...(saved.length ? ["saved"] : [])];
    if (!groups.length) {
      relay.ui.toast("No matching Qwen3-TTS speakers.", "warning");
      return;
    }

    let player: string | undefined;
    let python: string | undefined;
    if (speakers.length) {
      try {
        player = nativeVoicePlayer;
        python = await findQwenPython(lifetime.signal);
      } catch (error) {
        await reportVoiceError(error, "Voice preview", lifetime.signal);
        return;
      }
    }
    const previewRuntime = player && python ? { player, python } : undefined;
    const direct = Boolean(query && groups.length === 1);
    while (!disposed) {
      const group = direct
        ? groups[0]
        : await relay.ui.select(
            "Choose a speaker language or saved design",
            groups.map((value) => ({
              value,
              label: value === "saved" ? "Saved designs" : `${value[0]?.toUpperCase()}${value.slice(1)}`,
            })),
            dialog,
          );
      if (!group || disposed) return;
      const entries = group === "saved" ? saved : speakers.filter(({ language }) => language === group);
      const id = await relay.ui.select(
        group === "saved" ? "Saved voice designs" : `Qwen3-TTS speakers · ${group}`,
        [
          ...(!direct ? [{ value: "", label: "Back to languages" }] : []),
          ...entries.map((entry) => ({
            value: entry.id,
            label: `${terminalText(entry.label)}${entry.id === selected ? " (selected)" : ""}`,
            description: "description" in entry ? entry.description : "Designed voice · uses Qwen3-TTS Base",
          })),
        ],
        {
          ...dialog,
          onHighlight(value) {
            if (!entries.some(({ id }) => value === id)) return;
            const preview = new AbortController();
            const builtin = qwenSpeakers.find(({ id }) => id === value);
            const design = saved.find(({ id }) => id === value);
            if (!design && (!previewRuntime || !builtin)) return;
            void previewSpeaker(async (signal) => {
              if (design)
                await playVoiceReference(
                  design.reference,
                  options.speed ?? 1,
                  signal,
                  nativeVoicePlayer,
                  undefined,
                  options.outputDevice,
                  previewRuntime?.python,
                );
              else if (previewRuntime && builtin)
                await playQwen(
                  speakerSamples[builtin.language],
                  { ...options, speaker: builtin.id, language: builtin.language },
                  previewRuntime.python,
                  previewRuntime.player,
                  signal,
                );
            }, preview.signal);
            return () => preview.abort();
          },
        },
      );
      if (disposed) return;
      if ((id === "" || (id === undefined && nested)) && !direct) continue;
      if (id === undefined) return;
      const entry = entries.find((item) => item.id === id);
      if (!entry) return;
      storage.set("qwen.speaker", entry.id);
      await refreshPlayback();
      relay.ui.toast(`Speaker: ${terminalText(entry.label)}`);
      return;
    }
  }

  async function setSpeed(value?: string, nested = false): Promise<void> {
    while (!disposed) {
      const current = playback().speed ?? 1;
      const dialog = { signal: lifetime.signal };
      const choice =
        value ??
        (await relay.ui.select(
          "Speech speed",
          speedChoices.map((entry) => ({
            ...entry,
            label: `${entry.label}${Number(entry.value) === current ? " (selected)" : ""}`,
          })),
          dialog,
        ));
      if (choice === undefined || disposed) return;
      const input =
        choice === "custom"
          ? await relay.ui.input("Enter a speech speed multiplier (0.5–2)", "e.g. 1.15", {
              ...dialog,
              defaultValue: String(current),
            })
          : choice;
      if (input === undefined || disposed) {
        if (nested && value === undefined && !disposed) continue;
        return;
      }
      const rate = input === "default" ? 1 : parseQwenSpeed(input.trim());
      if (rate === undefined) {
        relay.ui.toast("Use a speed multiplier from 0.5 to 2.", "warning");
        return;
      }
      storage.set("qwen.speed", rate);
      await refreshPlayback();
      relay.ui.toast(`Speaking speed: ${rate}×`);
      return;
    }
  }

  async function setTone(value: string | undefined, nested = false): Promise<void> {
    while (!disposed) {
      const current = configuredTone();
      const dialog = { signal: lifetime.signal };
      const choice =
        value ??
        (await relay.ui.select(
          "Agent wording for spoken replies (not vocal pitch)",
          [
            ...replyTones,
            { value: "custom", label: "Custom", description: "Describe how the agent should word its replies" },
          ].map(({ value, label, description }) => ({
            value,
            label: `${label}${value === current.value ? " (selected)" : ""}`,
            description,
          })),
          dialog,
        ));
      if (choice === undefined || disposed) return;
      if (choice.toLowerCase() === "custom") {
        const saved = savedCustomTone();
        const input = await relay.ui.input("Describe your reply tone", "e.g. Calm, curious, and plainspoken", {
          ...dialog,
          ...(saved ? { defaultValue: saved.style } : {}),
        });
        if (input === undefined || disposed) {
          if (nested && value === undefined && !disposed) continue;
          return;
        }
        const tone = customReplyTone(input);
        if (!tone) {
          relay.ui.toast(`Enter a tone description of 1–${maxCustomToneLength} characters. Tone unchanged.`, "warning");
          return;
        }
        storage.set("customTone", tone.style);
        storage.set("tone", tone.value);
        relay.ui.toast(`Voice reply wording: ${tone.label}. This does not change vocal pitch.`);
        return;
      }
      const tone = replyTones.find(({ value }) => value === choice.toLowerCase());
      if (!tone) {
        relay.ui.toast("Use /voice tone natural, warm, direct, formal, or custom.", "warning");
        return;
      }
      storage.set("tone", tone.value);
      relay.ui.toast(`Voice reply wording: ${tone.label}. This does not change vocal pitch.`);
      return;
    }
  }

  function registeredModels(): string[] {
    const added = storage.get("models");
    return Array.isArray(added) ? added.filter((path): path is string => typeof path === "string") : [];
  }

  async function installedModels(): Promise<string[]> {
    const installed = await listVoiceModels();
    for (const path of registeredModels()) {
      if (installed.includes(path)) continue;
      const readable = await voiceRecognizer(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTDIR") return undefined;
        return Promise.reject(error);
      });
      if (readable) installed.push(path);
    }
    return installed;
  }

  function preferredModel(models: readonly string[]): string | undefined {
    const preferred = storage.get("preferred");
    return models.find((path) => path === preferred) ?? models[0];
  }

  async function removeModel() {
    if (session) {
      relay.ui.toast("Turn voice off before removing a model.", "warning");
      return;
    }
    const owned = new Set(await listManagedVoiceModels());
    const models = [...new Set([...owned, ...registeredModels()])];
    if (disposed) return;
    if (!models.length) {
      relay.ui.toast("No voice models to remove.");
      return;
    }
    const path = await relay.ui.select(
      "Remove a voice model",
      models.map((value) => ({
        value,
        label: modelLabel(value),
        description: owned.has(value) ? "Delete Relay’s downloaded copy" : "Unregister only; leave files in place",
      })),
    );
    if (!path || !models.includes(path) || disposed) return;
    if (owned.has(path)) {
      const id = managedModel(path)?.id ?? basename(path);
      const confirmed = await relay.ui.confirm("Remove voice model", `Delete Relay’s copy of ${modelLabel(path)}?`);
      if (!confirmed || disposed) return;
      await removeVoiceModel(id);
    }
    if (disposed) return;
    storage.set(
      "models",
      registeredModels().filter((item) => item !== path),
    );
    if (storage.get("preferred") === path) storage.set("preferred", null);
    relay.ui.toast(`Removed voice model: ${modelLabel(path)}`);
  }

  async function applyRecognitionModel(path: string, successToast: string) {
    storage.set("preferred", path);
    const current = session;
    if (!current || current.recognitionModel === path) {
      relay.ui.toast(successToast);
      return;
    }
    if (!current.controls) {
      relay.ui.toast(`${successToast} (applying once voice finishes starting)`);
      return;
    }
    try {
      await current.controls.setModel(path);
      if (disposed || session !== current) return;
      current.recognitionModel = path;
      showVoiceControls(current);
      relay.ui.toast(successToast);
    } catch (error) {
      await reportVoiceError(error, "Speech-to-text", lifetime.signal);
    }
  }

  async function addModel(cwd: string, supplied?: string) {
    const input =
      supplied ??
      (await relay.ui.input(
        "Local speech-to-text model directory (required)",
        "/path/to/model (Sherpa ONNX + tokens.txt, or MLX config.json + *.safetensors)",
      ));
    if (!input || disposed) return;
    const path = input.startsWith("~/") ? join(homedir(), input.slice(2)) : resolve(cwd, input);
    if (!(await voiceRecognizer(path))) {
      relay.ui.toast("Expected a complete supported Sherpa or MLX speech recognition model directory.", "warning");
      return;
    }
    if (disposed) return;
    if (!(await listManagedVoiceModels()).includes(path) && !disposed) {
      storage.set("models", [...new Set([...registeredModels(), path])]);
    }
    if (disposed) return;
    await applyRecognitionModel(path, `Added voice model: ${modelLabel(path)}`);
  }

  async function manageModels(cwd: string, threadId: string | null, nested = false): Promise<void> {
    const step = async () => {
      const models = await installedModels();
      const installedSet = new Set(models);
      const root = voiceModelRoot();
      const notDownloaded = voiceModelCatalog.filter(({ id }) => !installedSet.has(join(root, id)));
      const removable =
        !session && (models.length > 0 || registeredModels().length > 0 || (await listManagedVoiceModels()).length > 0);
      if (disposed) return false;
      const next = preferredModel(models);
      const active = session?.recognitionModel;
      const unavailable = registeredModels().filter((path) => !models.includes(path));
      const formatModelBytes = (bytes: number): string | undefined => {
        if (bytes <= 0) return undefined;
        if (bytes >= 1_000_000_000) return `~${(bytes / 1_000_000_000).toFixed(1)} GB`;
        if (bytes >= 1_000_000) return `~${Math.round(bytes / 1_000_000)} MB`;
        return "<1 MB";
      };
      const describeInstalled = async (path: string): Promise<string> => {
        const offer = managedModel(path);
        if (offer) return offer.description;
        const recognizer = await voiceRecognizer(path);
        const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
        let total = 0;
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          total += await stat(join(path, entry.name))
            .then((info) => info.size)
            .catch(() => 0);
        }
        const size = formatModelBytes(total);
        const kind = recognizer?.backend === "mlx" ? "Local MLX model" : "Local Sherpa model";
        return size ? `${kind} · ${size}` : kind;
      };
      const installedDescriptions: string[] = [];
      for (const path of models) installedDescriptions.push(await describeInstalled(path));
      if (disposed) return false;
      const chosen = await relay.ui.select(
        "Speech-to-text models",
        [
          ...models.map((path, index) => ({
            value: path,
            label: `${modelLabel(path)}${path === active ? (session?.controls ? " (in use)" : " (starting)") : ""}${path === next && path !== active ? (session ? " (next start)" : " (selected)") : ""}`,
            description: installedDescriptions[index]!,
          })),
          ...notDownloaded.map((offer) => ({
            value: `${catalogDownloadPrefix}${offer.id}`,
            label: `${offer.label} (not downloaded)`,
            description: `${offer.description} · select to download`,
          })),
          {
            value: "add",
            label: "Add a local model…",
            description: "Point to an existing local download of a supported model",
          },
          ...(removable
            ? [
                {
                  value: "remove",
                  label: "Remove a model…",
                  description: unavailable.length
                    ? `Includes ${unavailable.length} unavailable local registration${unavailable.length === 1 ? "" : "s"}`
                    : "Delete a download or unregister a local model",
                },
              ]
            : []),
          ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
        ],
        { signal: lifetime.signal },
      );
      if (!chosen || chosen === "back" || disposed) return false;
      if (chosen.startsWith(catalogDownloadPrefix)) {
        const offerId = chosen.slice(catalogDownloadPrefix.length);
        const offer = voiceModelCatalog.find(({ id }) => id === offerId);
        if (!offer) return true;
        const confirmed = await relay.ui.confirm(
          "Download voice model",
          `${offer.label}\n${offer.description}\n\nDownload and select this model?`,
          { signal: lifetime.signal, confirmLabel: "Download", cancelLabel: "Cancel" },
        );
        if (!confirmed || disposed) return true;
        const ok = await runModelDownload(offer.id, offer.label, threadId, async (onProgress) => {
          await downloadVoiceModel(offer.id, lifetime.signal, undefined, undefined, onProgress);
          return true;
        });
        if (ok && !disposed) {
          await applyRecognitionModel(join(root, offer.id), `Downloaded and selected ${offer.label}`);
        }
      } else if (chosen === "add") await addModel(cwd);
      else if (chosen === "remove" && removable) await removeModel();
      else if (models.includes(chosen)) {
        await applyRecognitionModel(chosen, `Voice model: ${modelLabel(chosen)}`);
      }
      return true;
    };
    do {
      if (!(await step())) return;
    } while (nested && !disposed);
  }

  function transcriptSettings(): VoiceTranscriptSettings {
    const vocabulary = storage.get("transcript.vocabulary");
    const pause = storage.get("transcript.pauseMs");
    const mode = storage.get("transcript.nemotronMode");
    return {
      cleanup:
        storage.get("transcript.cleanup") === "english"
          ? "english"
          : storage.get("transcript.cleanup") === "basic"
            ? "basic"
            : undefined,
      pauseMs: validVoiceTurnPause(pause) ? pause : voiceTurnPause.default,
      vocabulary: typeof vocabulary === "string" ? parseVoiceVocabulary(vocabulary) : undefined,
      sendCues: storage.get("transcript.sendCues") === true,
      nemotronMode: mode === "speakers" || mode === "style" ? mode : "plain",
    };
  }

  async function activeRecognizer() {
    const models = await installedModels();
    const selectedPath = session?.recognitionModel ?? preferredModel(models);
    return selectedPath ? voiceRecognizer(selectedPath) : undefined;
  }

  async function configureTranscript(nested = false): Promise<void> {
    const step = async () => {
      const settings = transcriptSettings();
      const recognizer = await activeRecognizer();
      if (disposed) return false;
      const isNemotronTranscribe = recognizer?.backend === "mlx" && recognizer.modelType === "nemotron_transcribe";
      const cuesDescription = isNemotronTranscribe
        ? "Share clip duration, input level, and Nemotron style cues"
        : recognizer?.backend === "sherpa"
          ? "Share clip duration, input level, and recognizer log score"
          : "Share clip duration and input level";
      const dialog = { signal: lifetime.signal };
      const item = await relay.ui.select(
        "Transcript processing",
        [
          {
            value: "cleanup",
            label: `Transcript cleanup · ${settings.cleanup ?? "Off"}`,
            description:
              "Filter fillers and explicit noise markers; conservative English number, casing and punctuation cleanup",
          },
          {
            value: "vocabulary",
            label: `Vocabulary replacements · ${settings.vocabulary?.length ?? 0}`,
            description: "Correct recurring names or ASR mistakes",
          },
          {
            value: "pause",
            label: `Turn stitching · ${settings.pauseMs} ms pause`,
            description: "Keep short pauses in a single prompt",
          },
          {
            value: "cues",
            label: `Send acoustic cues · ${settings.sendCues ? "On" : "Off"}`,
            description: cuesDescription,
          },
          ...(isNemotronTranscribe
            ? [
                {
                  value: "nemotron",
                  label: `Nemotron 3.5 Transcribe mode · ${settings.nemotronMode}`,
                  description: "Optional speaker attribution or style cues",
                },
              ]
            : []),
          ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
        ],
        dialog,
      );
      if (!item || item === "back" || disposed) return false;
      if (item === "cleanup") {
        const value = await relay.ui.select(
          "Transcript cleanup",
          [
            { value: "off", label: "Off" },
            {
              value: "basic",
              label: "Language-neutral",
              description: "Remove explicit noise markers and exact decoder loops",
            },
            {
              value: "english",
              label: "English only",
              description: "Also remove English fillers and apply basic English formatting",
            },
          ],
          dialog,
        );
        if (disposed || (value !== "off" && value !== "basic" && value !== "english")) return true;
        storage.set("transcript.cleanup", value);
      } else if (item === "cues") {
        const value = await relay.ui.select(
          "Send acoustic cues to the agent",
          [
            { value: "off", label: `Off${settings.sendCues ? "" : " (selected)"}` },
            { value: "on", label: `On${settings.sendCues ? " (selected)" : ""}` },
          ],
          dialog,
        );
        if (disposed || (value !== "off" && value !== "on")) return true;
        storage.set("transcript.sendCues", value === "on");
      } else if (item === "vocabulary") {
        const input = await relay.ui.editor(
          "Vocabulary replacements · one heard phrase => replacement per line",
          (settings.vocabulary ?? []).map(({ heard, replacement }) => `${heard} => ${replacement}`).join("\n"),
          dialog,
        );
        if (input === undefined || disposed) return true;
        if (!parseVoiceVocabulary(input)) {
          relay.ui.toast(
            "Use up to 50 unique rules: heard phrase => replacement. Each side must be nonempty and at most 100 characters.",
            "warning",
          );
          return true;
        }
        storage.set("transcript.vocabulary", input.trim());
      } else if (item === "pause") {
        const range = `${voiceTurnPause.min}–${voiceTurnPause.max.toLocaleString("en-US")} ms`;
        const presets = [
          { value: "500", label: "Quick · 500 ms" },
          { value: "900", label: "Conversational · 900 ms" },
          { value: "1300", label: "Long pauses · 1,300 ms" },
        ];
        while (!disposed) {
          const choice = await relay.ui.select(
            "Pause before ending a voice turn",
            [
              ...presets.map((preset) => ({
                ...preset,
                label: `${preset.label}${Number(preset.value) === settings.pauseMs ? " (selected)" : ""}`,
              })),
              { value: "custom", label: `Custom · ${range}` },
              { value: "back", label: "Back" },
            ],
            dialog,
          );
          if (choice === undefined || choice === "back" || disposed) return true;
          const input =
            choice === "custom"
              ? await relay.ui.input(`Custom turn pause (${range})`, "e.g. 200", {
                  ...dialog,
                  defaultValue: String(settings.pauseMs),
                })
              : choice;
          if (disposed) return true;
          if (input === undefined) continue;
          const pause = /^\d+$/u.test(input.trim()) ? Number(input) : undefined;
          if (!validVoiceTurnPause(pause)) {
            relay.ui.toast(
              `Enter a whole number of milliseconds between ${voiceTurnPause.min} and ${voiceTurnPause.max}.`,
              "warning",
            );
            continue;
          }
          storage.set("transcript.pauseMs", pause);
          break;
        }
        if (disposed) return true;
      } else if (item === "nemotron") {
        const mode = await relay.ui.select(
          "Nemotron 3.5 Transcribe only",
          [
            { value: "plain", label: "Plain transcript" },
            {
              value: "speakers",
              label: "Speaker attribution",
              description: "Merge adjacent segments from the same labeled speaker",
            },
            {
              value: "style",
              label: "Style and event tags",
              description: "Share model-reported tags only when acoustic cues are on",
            },
          ],
          dialog,
        );
        if (disposed || (mode !== "plain" && mode !== "speakers" && mode !== "style")) return true;
        storage.set("transcript.nemotronMode", mode);
      } else return true;
      session?.controls?.setTranscript(transcriptSettings());
      relay.ui.toast("Transcript settings saved.");
      return true;
    };
    do {
      if (!(await step())) return;
    } while (nested && !disposed);
  }

  function storedStringArray(key: string): string[] | undefined {
    const raw = storage.get(key);
    if (!Array.isArray(raw)) return undefined;
    const cleaned = raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return cleaned.length ? cleaned : undefined;
  }

  function storedContextSize(key: string): readonly [number, number] | undefined {
    const raw = storage.get(key);
    if (!Array.isArray(raw) || raw.length !== 2) return undefined;
    const [left, right] = raw;
    if (
      typeof left !== "number" ||
      typeof right !== "number" ||
      !Number.isInteger(left) ||
      !Number.isInteger(right) ||
      left < 1 ||
      right < 0
    ) {
      return undefined;
    }
    return [left, right];
  }

  function sttOptions(): VoiceSttModelOptions {
    const cohereMode = storage.get("stt.cohere.mode");
    const cohereLanguage = storage.get("stt.cohere.language");
    const nemotronAsrLanguage = storage.get("stt.nemotronAsr.language");
    const nemotronAsrDelayMs = storage.get("stt.nemotronAsr.delayMs");
    const voxtralDelayMs = storage.get("stt.voxtral.delayMs");
    const whisperLanguage = storage.get("stt.whisper.language");
    const whisperFrameThreshold = storage.get("stt.whisper.frameThreshold");
    const whisperPrompt = storage.get("stt.whisper.prompt");
    const nemotronTranscribeLanguage = storage.get("stt.nemotronTranscribe.language");
    const nemotronTranscribePrompt = storage.get("stt.nemotronTranscribe.prompt");
    const parakeetDecoding = storage.get("stt.parakeet.decoding");
    return {
      cohereMode: cohereMode === "verbatim" ? "verbatim" : cohereDefaults.mode,
      cohereLanguage: typeof cohereLanguage === "string" && cohereLanguage ? cohereLanguage : cohereDefaults.language,
      nemotronAsrLanguage:
        typeof nemotronAsrLanguage === "string" && nemotronAsrLanguage
          ? nemotronAsrLanguage
          : nemotronAsrDefaults.language,
      ...(typeof nemotronAsrDelayMs === "number" ? { nemotronAsrDelayMs } : {}),
      ...(storedContextSize("stt.nemotronAsr.contextSize")
        ? { nemotronAsrContextSize: storedContextSize("stt.nemotronAsr.contextSize") }
        : {}),
      ...(typeof voxtralDelayMs === "number" ? { voxtralDelayMs } : {}),
      whisperLanguage:
        typeof whisperLanguage === "string" && whisperLanguage ? whisperLanguage : whisperDefaults.language,
      whisperFrameThreshold:
        typeof whisperFrameThreshold === "number" ? whisperFrameThreshold : whisperDefaults.frameThreshold,
      ...(typeof whisperPrompt === "string" && whisperPrompt.trim() ? { whisperPrompt: whisperPrompt.trim() } : {}),
      ...(storedStringArray("stt.whisper.hotwords")
        ? { whisperHotwords: storedStringArray("stt.whisper.hotwords") }
        : {}),
      ...(typeof nemotronTranscribeLanguage === "string" && nemotronTranscribeLanguage
        ? { nemotronTranscribeLanguage }
        : {}),
      ...(typeof nemotronTranscribePrompt === "string" && nemotronTranscribePrompt.trim()
        ? { nemotronTranscribePrompt: nemotronTranscribePrompt.trim() }
        : {}),
      ...(storedStringArray("stt.nemotronTranscribe.hotwords")
        ? { nemotronTranscribeHotwords: storedStringArray("stt.nemotronTranscribe.hotwords") }
        : {}),
      nemotronTranscribeSpeculative: storage.get("stt.nemotronTranscribe.speculative") === true,
      parakeetDecoding: parakeetDecoding === "modified_beam_search" ? "modified_beam_search" : "greedy_search",
      ...(storedStringArray("stt.parakeet.hotwords")
        ? { parakeetHotwords: storedStringArray("stt.parakeet.hotwords") }
        : {}),
    };
  }

  function applySttOptions() {
    session?.controls?.setSttOptions(sttOptions());
  }

  function sttOptionsSummary(
    recognizer: Awaited<ReturnType<typeof voiceRecognizer>>,
    opts: VoiceSttModelOptions,
  ): { title: string; summary: string } | undefined {
    if (!recognizer) return undefined;
    if (recognizer.backend === "mlx") {
      if (recognizer.modelType === "cohere_asr_v2") {
        return {
          title: "Cohere Transcribe options",
          summary: `Mode: ${opts.cohereMode ?? cohereDefaults.mode} · Language: ${opts.cohereLanguage ?? cohereDefaults.language}`,
        };
      }
      if (recognizer.modelType === "nemotron_asr") {
        const latency = opts.nemotronAsrContextSize
          ? `Context [${opts.nemotronAsrContextSize[0]}, ${opts.nemotronAsrContextSize[1]}]`
          : `Delay ${opts.nemotronAsrDelayMs ?? nemotronAsrDefaults.delayMs} ms`;
        return {
          title: "Nemotron 3.5 ASR options",
          summary: `Language: ${opts.nemotronAsrLanguage ?? nemotronAsrDefaults.language} · ${latency}`,
        };
      }
      if (recognizer.modelType === "voxtral_realtime") {
        return {
          title: "Voxtral Realtime options",
          summary: `Transcription delay: ${opts.voxtralDelayMs ?? voxtralDefaults.delayMs} ms`,
        };
      }
      if (recognizer.modelType === "whisper") {
        const hotwords = opts.whisperHotwords?.length ? ` · ${opts.whisperHotwords.length} hotwords` : "";
        const prompt = opts.whisperPrompt ? " · prompt set" : "";
        return {
          title: "Whisper options",
          summary: `Language: ${opts.whisperLanguage ?? "auto"} · Sensitivity: ${opts.whisperFrameThreshold ?? whisperDefaults.frameThreshold}${prompt}${hotwords}`,
        };
      }
      if (recognizer.modelType === "nemotron_transcribe") {
        const mode = transcriptSettings().nemotronMode;
        const spec = opts.nemotronTranscribeSpeculative ? " · speculative" : "";
        const hw = opts.nemotronTranscribeHotwords?.length
          ? ` · ${opts.nemotronTranscribeHotwords.length} hotwords`
          : "";
        return {
          title: "Nemotron 3.5 Transcribe options",
          summary: `Mode: ${mode} · Language: ${opts.nemotronTranscribeLanguage ?? "auto"}${spec}${hw}`,
        };
      }
      return undefined;
    }
    if (isSherpaWhisperArgs(recognizer.args)) {
      return {
        title: "Whisper options",
        summary: `Language: ${opts.whisperLanguage ?? "auto"} (always transcribe)`,
      };
    }
    const effectiveDecoding = opts.parakeetHotwords?.length
      ? "modified_beam_search"
      : (opts.parakeetDecoding ?? "greedy_search");
    const hotwords = opts.parakeetHotwords?.length ? ` · ${opts.parakeetHotwords.length} hotwords` : "";
    return {
      title: "Parakeet options",
      summary: `Decoding: ${effectiveDecoding}${hotwords}`,
    };
  }

  async function pickSttLanguage(
    title: string,
    current: string,
    optionsList: readonly SttLanguageOption[],
    allowCustom: boolean,
  ): Promise<string | undefined> {
    const dialog = { signal: lifetime.signal };
    while (!disposed) {
      const choice = await relay.ui.select(
        title,
        [
          ...optionsList.map((item) => ({
            value: item.code,
            label: `${item.label} (${item.code})${current === item.code ? " (selected)" : ""}`,
          })),
          ...(allowCustom ? [{ value: "custom", label: "Custom language code…" }] : []),
        ],
        dialog,
      );
      if (choice === undefined || disposed) return undefined;
      if (choice !== "custom") return choice;
      const entered = await relay.ui.input("Language code (e.g. en, en-US, de, or auto)", "e.g. en", {
        ...dialog,
        defaultValue: current,
      });
      if (entered === undefined || disposed) continue;
      const parsed = parseLanguageCode(entered);
      if (!parsed) {
        relay.ui.toast("Enter 'auto' or a language code such as en, de, or en-US.", "warning");
        continue;
      }
      return parsed;
    }
    return undefined;
  }

  async function configureSttOptions(nested = false): Promise<void> {
    const dialog = { signal: lifetime.signal };
    const recognizer = await activeRecognizer();
    if (disposed) return;
    if (!recognizer) {
      relay.ui.toast("Select a speech-to-text model first with /voice models.", "warning");
      return;
    }
    if (recognizer.backend === "mlx" && recognizer.modelType === "cohere_asr_v2") {
      while (!disposed) {
        const current = sttOptions();
        const mode = current.cohereMode ?? cohereDefaults.mode;
        const lang = current.cohereLanguage ?? cohereDefaults.language;
        const item = await relay.ui.select(
          "Cohere Transcribe options",
          [
            {
              value: "mode",
              label: `Transcript mode · ${mode}`,
              description: "Clean strips fillers/stutters (recommended); verbatim keeps them",
            },
            {
              value: "language",
              label: `Language · ${lang}`,
              description: "Default en; auto detects across 14 languages (explicit language is better for <4s clips)",
            },
            { value: "reset", label: "Reset to defaults", description: "Mode: clean · Language: en" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("stt.cohere.mode");
          storage.delete("stt.cohere.language");
          applySttOptions();
          relay.ui.toast("Cohere Transcribe options reset to defaults (clean, en).");
        } else if (item === "mode") {
          const picked = await relay.ui.select(
            "Cohere transcript mode",
            [
              {
                value: "clean",
                label: `Clean (default)${mode === "clean" ? " (selected)" : ""}`,
                description: "Removes fillers (uh/um) and repetitions for dictation",
              },
              {
                value: "verbatim",
                label: `Verbatim${mode === "verbatim" ? " (selected)" : ""}`,
                description: "Preserves fillers and exact spoken disfluencies",
              },
            ],
            dialog,
          );
          if (picked === "clean" || picked === "verbatim") {
            if (picked === cohereDefaults.mode) storage.delete("stt.cohere.mode");
            else storage.set("stt.cohere.mode", picked as CohereTranscriptMode);
            applySttOptions();
            relay.ui.toast(`Cohere transcript mode: ${picked}`);
          }
        } else if (item === "language") {
          const picked = await pickSttLanguage("Cohere Transcribe language", lang, cohereLanguages, false);
          if (picked) {
            if (picked === cohereDefaults.language) storage.delete("stt.cohere.language");
            else storage.set("stt.cohere.language", picked);
            applySttOptions();
            relay.ui.toast(`Cohere language: ${picked}`);
          }
        }
      }
      return;
    }

    if (recognizer.backend === "mlx" && recognizer.modelType === "nemotron_asr") {
      while (!disposed) {
        const current = sttOptions();
        const lang = current.nemotronAsrLanguage ?? nemotronAsrDefaults.language;
        const delayMs = current.nemotronAsrDelayMs;
        const ctx = current.nemotronAsrContextSize;
        const item = await relay.ui.select(
          "Nemotron 3.5 ASR Streaming options",
          [
            {
              value: "language",
              label: `Language · ${lang}`,
              description: "Auto-detect or lock one of 32+ supported locales",
            },
            {
              value: "delay",
              label: `Transcription delay · ${delayMs !== undefined ? `${delayMs} ms` : ctx ? `from context [${ctx[0]}, ${ctx[1]}]` : `${nemotronAsrDefaults.delayMs} ms (default)`}`,
              description: "Presets (80–1120 ms) or custom delay in ms",
            },
            {
              value: "context",
              label: `Attention context size · ${ctx ? `[${ctx[0]}, ${ctx[1]}]` : `[${nemotronAsrDefaults.contextSize[0]}, ${nemotronAsrDefaults.contextSize[1]}] (default)`}`,
              description: "[left, right] in 80 ms frames (overrides delay when set)",
            },
            { value: "reset", label: "Reset to defaults", description: "Language: auto · Delay: 1120 ms ([56, 13])" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("stt.nemotronAsr.language");
          storage.delete("stt.nemotronAsr.delayMs");
          storage.delete("stt.nemotronAsr.contextSize");
          applySttOptions();
          relay.ui.toast("Nemotron 3.5 ASR options reset to defaults.");
        } else if (item === "language") {
          const picked = await pickSttLanguage("Nemotron 3.5 ASR language", lang, nemotronAsrLanguages, true);
          if (picked) {
            if (picked === nemotronAsrDefaults.language) storage.delete("stt.nemotronAsr.language");
            else storage.set("stt.nemotronAsr.language", picked);
            applySttOptions();
            relay.ui.toast(`Nemotron 3.5 ASR language: ${picked}`);
          }
        } else if (item === "delay") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Nemotron 3.5 ASR transcription delay",
              [
                ...nemotronAsrDelayPresets.map((preset) => ({
                  value: String(preset.ms),
                  label: `${preset.label}${!ctx && (delayMs ?? nemotronAsrDefaults.delayMs) === preset.ms ? " (selected)" : ""}`,
                })),
                { value: "custom", label: "Custom · 80–2400 ms" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const raw =
              choice === "custom"
                ? await relay.ui.input("Transcription delay in ms (80–2400)", "e.g. 320 or 560", {
                    ...dialog,
                    defaultValue: String(delayMs ?? nemotronAsrDefaults.delayMs),
                  })
                : choice;
            if (raw === undefined || disposed) continue;
            const parsed = parseSttDelayMs(raw);
            if (parsed === undefined) {
              relay.ui.toast("Enter a whole number from 80 to 2400 ms.", "warning");
              continue;
            }
            storage.delete("stt.nemotronAsr.contextSize");
            if (parsed === nemotronAsrDefaults.delayMs) storage.delete("stt.nemotronAsr.delayMs");
            else storage.set("stt.nemotronAsr.delayMs", parsed);
            applySttOptions();
            relay.ui.toast(`Nemotron 3.5 ASR delay: ${parsed} ms`);
            break;
          }
        } else if (item === "context") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Nemotron 3.5 ASR attention context [left, right]",
              [
                ...nemotronAsrContextPresets.map((preset) => ({
                  value: `${preset.value[0]},${preset.value[1]}`,
                  label: `${preset.label}${ctx && ctx[0] === preset.value[0] && ctx[1] === preset.value[1] ? " (selected)" : ""}`,
                })),
                { value: "custom", label: "Custom · left, right (e.g. 70, 6)" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const raw =
              choice === "custom"
                ? await relay.ui.input("Attention context size [left, right] in 80 ms frames", "e.g. 56, 6 or 70, 13", {
                    ...dialog,
                    defaultValue: ctx
                      ? `${ctx[0]}, ${ctx[1]}`
                      : `${nemotronAsrDefaults.contextSize[0]}, ${nemotronAsrDefaults.contextSize[1]}`,
                  })
                : choice;
            if (raw === undefined || disposed) continue;
            const parsed = parseAttContextSize(raw);
            if (!parsed) {
              relay.ui.toast("Enter two integers: left (1–256) and right (0–64), e.g. 56, 6.", "warning");
              continue;
            }
            storage.delete("stt.nemotronAsr.delayMs");
            storage.set("stt.nemotronAsr.contextSize", [...parsed]);
            applySttOptions();
            relay.ui.toast(`Nemotron 3.5 ASR context size: [${parsed[0]}, ${parsed[1]}]`);
            break;
          }
        }
      }
      return;
    }

    if (recognizer.backend === "mlx" && recognizer.modelType === "voxtral_realtime") {
      while (!disposed) {
        const currentDelay = sttOptions().voxtralDelayMs ?? voxtralDefaults.delayMs;
        const choice = await relay.ui.select(
          "Voxtral Realtime transcription delay",
          [
            ...voxtralDelayPresets.map((preset) => ({
              value: String(preset.ms),
              label: `${preset.label}${currentDelay === preset.ms ? " (selected)" : ""}`,
            })),
            { value: "custom", label: "Custom · 80–2400 ms" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!choice || choice === "back" || disposed) return;
        const raw =
          choice === "custom"
            ? await relay.ui.input("Transcription delay in ms (80–2400)", "e.g. 480 or 960", {
                ...dialog,
                defaultValue: String(currentDelay),
              })
            : choice;
        if (raw === undefined || disposed) continue;
        const parsed = parseSttDelayMs(raw);
        if (parsed === undefined) {
          relay.ui.toast("Enter a whole number from 80 to 2400 ms.", "warning");
          continue;
        }
        if (parsed === voxtralDefaults.delayMs) storage.delete("stt.voxtral.delayMs");
        else storage.set("stt.voxtral.delayMs", parsed);
        applySttOptions();
        relay.ui.toast(`Voxtral transcription delay: ${parsed} ms`);
      }
      return;
    }

    if (recognizer.backend === "mlx" && recognizer.modelType === "whisper") {
      while (!disposed) {
        const current = sttOptions();
        const lang = current.whisperLanguage ?? whisperDefaults.language;
        const ft = current.whisperFrameThreshold ?? whisperDefaults.frameThreshold;
        const prompt = current.whisperPrompt;
        const hotwords = current.whisperHotwords ?? [];
        const item = await relay.ui.select(
          "Whisper options (always transcribe)",
          [
            {
              value: "language",
              label: `Language · ${lang}`,
              description: "Auto-detect or lock a specific spoken language",
            },
            {
              value: "sensitivity",
              label: `Streaming sensitivity · ${ft} frames`,
              description: "AlignAtt frame threshold: lower is faster, higher is more stable (5–100)",
            },
            {
              value: "prompt",
              label: `Initial prompt · ${prompt ? terminalText(prompt).slice(0, 40) : "none"}`,
              description: "Context sentence or technical style hint for decoding",
            },
            {
              value: "hotwords",
              label: `Hotwords · ${hotwords.length ? `${hotwords.length} term${hotwords.length === 1 ? "" : "s"}` : "none"}`,
              description: "Comma-separated names, acronyms, or technical terms to bias",
            },
            {
              value: "reset",
              label: "Reset to defaults",
              description: "Language: auto · Sensitivity: 25 · No prompt/hotwords",
            },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("stt.whisper.language");
          storage.delete("stt.whisper.frameThreshold");
          storage.delete("stt.whisper.prompt");
          storage.delete("stt.whisper.hotwords");
          applySttOptions();
          relay.ui.toast("Whisper options reset to defaults.");
        } else if (item === "language") {
          const picked = await pickSttLanguage("Whisper language", lang, whisperLanguages, true);
          if (picked) {
            if (picked === whisperDefaults.language) storage.delete("stt.whisper.language");
            else storage.set("stt.whisper.language", picked);
            applySttOptions();
            relay.ui.toast(`Whisper language: ${picked}`);
          }
        } else if (item === "sensitivity") {
          while (!disposed) {
            const choice = await relay.ui.select(
              "Whisper streaming sensitivity (AlignAtt frame threshold)",
              [
                ...whisperFrameThresholdPresets.map((preset) => ({
                  value: String(preset.value),
                  label: `${preset.label}${ft === preset.value ? " (selected)" : ""}`,
                })),
                { value: "custom", label: "Custom · 5–100 frames" },
              ],
              dialog,
            );
            if (choice === undefined || disposed) break;
            const raw =
              choice === "custom"
                ? await relay.ui.input("AlignAtt frame threshold (5–100; default 25)", "e.g. 20 or 35", {
                    ...dialog,
                    defaultValue: String(ft),
                  })
                : choice;
            if (raw === undefined || disposed) continue;
            const parsed = parseWhisperFrameThreshold(raw);
            if (parsed === undefined) {
              relay.ui.toast("Enter a whole number from 5 to 100.", "warning");
              continue;
            }
            if (parsed === whisperDefaults.frameThreshold) storage.delete("stt.whisper.frameThreshold");
            else storage.set("stt.whisper.frameThreshold", parsed);
            applySttOptions();
            relay.ui.toast(`Whisper streaming sensitivity: ${parsed} frames`);
            break;
          }
        } else if (item === "prompt") {
          const entered = await relay.ui.input(
            "Whisper initial prompt (blank to clear)",
            "e.g. Relay, OpenTUI, TypeScript, Bitbucket",
            { ...dialog, defaultValue: prompt ?? "" },
          );
          if (entered !== undefined && !disposed) {
            const trimmed = entered.trim();
            if (!trimmed) storage.delete("stt.whisper.prompt");
            else storage.set("stt.whisper.prompt", trimmed);
            applySttOptions();
            relay.ui.toast(trimmed ? "Whisper prompt saved." : "Whisper prompt cleared.");
          }
        } else if (item === "hotwords") {
          const entered = await relay.ui.input(
            "Whisper hotwords (comma-separated; blank to clear)",
            "e.g. OpenTUI, Relay, Bitbucket, TypeScript",
            { ...dialog, defaultValue: hotwords.join(", ") },
          );
          if (entered !== undefined && !disposed) {
            const parsed = parseHotwordsList(entered);
            if (!parsed.length) storage.delete("stt.whisper.hotwords");
            else storage.set("stt.whisper.hotwords", parsed);
            applySttOptions();
            relay.ui.toast(
              parsed.length
                ? `Whisper hotwords saved (${parsed.length} term${parsed.length === 1 ? "" : "s"}).`
                : "Whisper hotwords cleared.",
            );
          }
        }
      }
      return;
    }

    if (recognizer.backend === "mlx" && recognizer.modelType === "nemotron_transcribe") {
      while (!disposed) {
        const current = sttOptions();
        const mode = transcriptSettings().nemotronMode;
        const lang = current.nemotronTranscribeLanguage ?? "auto";
        const prompt = current.nemotronTranscribePrompt;
        const hotwords = current.nemotronTranscribeHotwords ?? [];
        const speculative = current.nemotronTranscribeSpeculative === true;
        const item = await relay.ui.select(
          "Nemotron 3.5 Transcribe options",
          [
            {
              value: "mode",
              label: `Output mode · ${mode}`,
              description: "Plain text, speaker attribution, or style/event tags",
            },
            {
              value: "language",
              label: `Language · ${lang}`,
              description: "Auto-detect or lock a specific language code",
            },
            {
              value: "prompt",
              label: `System prompt · ${prompt ? terminalText(prompt).slice(0, 40) : "none"}`,
              description: "Optional context instruction for transcription",
            },
            {
              value: "hotwords",
              label: `Hotwords · ${hotwords.length ? `${hotwords.length} term${hotwords.length === 1 ? "" : "s"}` : "none"}`,
              description: "Comma-separated domain terms to bias during decoding",
            },
            {
              value: "speculative",
              label: `Speculative drafting · ${speculative ? "On" : "Off"}`,
              description: "MTP speculative decoding (requires retained MTP weights)",
            },
            { value: "reset", label: "Reset to defaults" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("transcript.nemotronMode");
          storage.delete("stt.nemotronTranscribe.language");
          storage.delete("stt.nemotronTranscribe.prompt");
          storage.delete("stt.nemotronTranscribe.hotwords");
          storage.delete("stt.nemotronTranscribe.speculative");
          session?.controls?.setTranscript(transcriptSettings());
          applySttOptions();
          relay.ui.toast("Nemotron 3.5 Transcribe options reset to defaults.");
        } else if (item === "mode") {
          const picked = await relay.ui.select(
            "Nemotron 3.5 Transcribe mode",
            [
              { value: "plain", label: `Plain text${mode === "plain" ? " (selected)" : ""}` },
              { value: "speakers", label: `Speaker attribution${mode === "speakers" ? " (selected)" : ""}` },
              { value: "style", label: `Style cues${mode === "style" ? " (selected)" : ""}` },
            ],
            dialog,
          );
          if (picked === "plain" || picked === "speakers" || picked === "style") {
            storage.set("transcript.nemotronMode", picked);
            session?.controls?.setTranscript(transcriptSettings());
            relay.ui.toast(`Nemotron 3.5 Transcribe mode: ${picked}`);
          }
        } else if (item === "language") {
          const picked = await pickSttLanguage("Nemotron 3.5 Transcribe language", lang, whisperLanguages, true);
          if (picked) {
            if (picked === "auto") storage.delete("stt.nemotronTranscribe.language");
            else storage.set("stt.nemotronTranscribe.language", picked);
            applySttOptions();
            relay.ui.toast(`Nemotron 3.5 Transcribe language: ${picked}`);
          }
        } else if (item === "prompt") {
          const entered = await relay.ui.input(
            "Nemotron 3.5 Transcribe system prompt (blank to clear)",
            "e.g. Transcribe software engineering terms accurately.",
            { ...dialog, defaultValue: prompt ?? "" },
          );
          if (entered !== undefined && !disposed) {
            const trimmed = entered.trim();
            if (!trimmed) storage.delete("stt.nemotronTranscribe.prompt");
            else storage.set("stt.nemotronTranscribe.prompt", trimmed);
            applySttOptions();
            relay.ui.toast(trimmed ? "System prompt saved." : "System prompt cleared.");
          }
        } else if (item === "hotwords") {
          const entered = await relay.ui.input(
            "Nemotron 3.5 Transcribe hotwords (comma-separated; blank to clear)",
            "e.g. OpenTUI, Relay, Bitbucket",
            { ...dialog, defaultValue: hotwords.join(", ") },
          );
          if (entered !== undefined && !disposed) {
            const parsed = parseHotwordsList(entered);
            if (!parsed.length) storage.delete("stt.nemotronTranscribe.hotwords");
            else storage.set("stt.nemotronTranscribe.hotwords", parsed);
            applySttOptions();
            relay.ui.toast(
              parsed.length
                ? `Hotwords saved (${parsed.length} term${parsed.length === 1 ? "" : "s"}).`
                : "Hotwords cleared.",
            );
          }
        } else if (item === "speculative") {
          const picked = await relay.ui.select(
            "Speculative drafting (MTP)",
            [
              { value: "on", label: `On${speculative ? " (selected)" : ""}` },
              { value: "off", label: `Off (default)${speculative ? "" : " (selected)"}` },
            ],
            dialog,
          );
          if (picked === "on" || picked === "off") {
            if (picked === "on") storage.set("stt.nemotronTranscribe.speculative", true);
            else storage.delete("stt.nemotronTranscribe.speculative");
            applySttOptions();
            relay.ui.toast(`Speculative drafting: ${picked}`);
          }
        }
      }
      return;
    }

    if (recognizer.backend === "sherpa" && isSherpaWhisperArgs(recognizer.args)) {
      while (!disposed) {
        const lang = sttOptions().whisperLanguage ?? whisperDefaults.language;
        const item = await relay.ui.select(
          "Sherpa Whisper options (always transcribe)",
          [
            {
              value: "language",
              label: `Language · ${lang}`,
              description: "Auto-detect or lock a language (multilingual models; .en checkpoints are English-only)",
            },
            { value: "reset", label: "Reset to default", description: "Language: auto" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("stt.whisper.language");
          applySttOptions();
          relay.ui.toast("Whisper language reset to auto.");
        } else if (item === "language") {
          const picked = await pickSttLanguage("Whisper language", lang, whisperLanguages, true);
          if (picked) {
            if (picked === whisperDefaults.language) storage.delete("stt.whisper.language");
            else storage.set("stt.whisper.language", picked);
            applySttOptions();
            relay.ui.toast(`Whisper language: ${picked}`);
          }
        }
      }
      return;
    }

    if (recognizer.backend === "sherpa") {
      while (!disposed) {
        const current = sttOptions();
        const decoding = current.parakeetDecoding ?? "greedy_search";
        const hotwords = current.parakeetHotwords ?? [];
        const item = await relay.ui.select(
          "Sherpa Parakeet options (always transcribe)",
          [
            {
              value: "decoding",
              label: `Decoding method · ${hotwords.length ? "modified_beam_search (for hotwords)" : decoding}`,
              description: "greedy_search (fastest) or modified_beam_search (required for hotwords)",
            },
            {
              value: "hotwords",
              label: `Hotwords · ${hotwords.length ? `${hotwords.length} term${hotwords.length === 1 ? "" : "s"}` : "none"}`,
              description: "Comma-separated terms boosted via --hotwords-file (enables modified_beam_search)",
            },
            { value: "reset", label: "Reset to defaults", description: "Decoding: greedy_search · No hotwords" },
            ...(nested ? [{ value: "back", label: "Back to speech-to-text" }] : []),
          ],
          dialog,
        );
        if (!item || item === "back" || disposed) return;
        if (item === "reset") {
          storage.delete("stt.parakeet.decoding");
          storage.delete("stt.parakeet.hotwords");
          applySttOptions();
          relay.ui.toast("Parakeet options reset to defaults.");
        } else if (item === "decoding") {
          const picked = await relay.ui.select(
            "Parakeet decoding method",
            parakeetDecodingMethods.map((method) => ({
              value: method.value,
              label: `${method.label}${decoding === method.value ? " (selected)" : ""}`,
              description: method.description,
            })),
            dialog,
          );
          if (picked === "greedy_search" || picked === "modified_beam_search") {
            if (picked === "greedy_search") storage.delete("stt.parakeet.decoding");
            else storage.set("stt.parakeet.decoding", picked as ParakeetDecodingMethod);
            applySttOptions();
            relay.ui.toast(`Parakeet decoding method: ${picked}`);
          }
        } else if (item === "hotwords") {
          const entered = await relay.ui.input(
            "Parakeet hotwords (comma-separated; blank to clear)",
            "e.g. OpenTUI, Relay, Bitbucket",
            { ...dialog, defaultValue: hotwords.join(", ") },
          );
          if (entered !== undefined && !disposed) {
            const parsed = parseHotwordsList(entered);
            if (!parsed.length) storage.delete("stt.parakeet.hotwords");
            else storage.set("stt.parakeet.hotwords", parsed);
            applySttOptions();
            relay.ui.toast(
              parsed.length
                ? `Parakeet hotwords saved (${parsed.length} term${parsed.length === 1 ? "" : "s"}; using modified_beam_search).`
                : "Parakeet hotwords cleared.",
            );
          }
        }
      }
      return;
    }

    relay.ui.toast("The current speech-to-text model has no additional model-specific options.");
  }

  async function changeModels(action: () => Promise<void>): Promise<void> {
    if (changingModels) {
      relay.ui.toast("A voice model change is already in progress.", "warning");
      return;
    }
    changingModels = true;
    try {
      await action();
    } catch (error) {
      if (!disposed) relay.ui.toast(`Voice: ${terminalText(String(error))}`, "error");
    } finally {
      changingModels = false;
    }
  }

  async function runModelDownload<T>(
    id: string,
    label: string,
    threadId: string | null,
    download: (onProgress: (progress: VoiceModelDownloadProgress) => void) => Promise<T>,
  ): Promise<T | undefined> {
    let widget: RelayWidgetHandle | undefined;
    let status = "";
    let lastUpdate = -Infinity;
    const update = (text: string) => {
      if (disposed || status === text) return;
      status = text;
      const lines = [
        { text: `Downloading voice model · ${terminalText(label)}`, bold: true },
        { text: `${terminalText(id)}: ${text}` },
      ];
      // ChatRoute tracks widget entries by identity. Replace the entry so Solid repaints the snapshot.
      widget = relay.ui.setWidget(downloadProgressKey, { placement: "aboveEditor", render: () => lines });
    };
    const onProgress = (progress: VoiceModelDownloadProgress) => {
      if (progress.phase === "downloading") {
        const now = performance.now();
        if (
          progress.bytes > 0 &&
          (progress.totalBytes === 0 || progress.bytes < progress.totalBytes) &&
          now - lastUpdate < 200
        )
          return;
        if (progress.bytes > 0) lastUpdate = now;
        const mib = (progress.bytes / (1024 * 1024)).toFixed(1);
        if (progress.totalBytes > 0) {
          const percent = Math.floor((progress.bytes * 100) / progress.totalBytes);
          update(`Downloading ${percent}% (${mib} MiB)`);
        } else {
          update(`Downloading (${mib} MiB)`);
        }
      } else {
        update(
          progress.phase === "verifying"
            ? "Verifying checksum"
            : progress.phase === "extracting"
              ? "Extracting"
              : "Installing",
        );
      }
    };
    update("Connecting…");
    try {
      return await download(onProgress);
    } catch (error) {
      if (!disposed) {
        const detail = `${terminalText(id)}: ${terminalText(error instanceof Error ? error.message : String(error))}`;
        const summary = `Voice model download failed for ${terminalText(label)}.`;
        const detailsInChat = relay.ui.addChatBlock({
          ...(threadId ? { threadId } : {}),
          blockType: "warning",
          content: `${summary}\n${detail}`,
        });
        relay.ui.toast(`${summary}${detailsInChat ? " See chat for details." : ` ${detail}`}`, "warning", 12_000);
      }
      return undefined;
    } finally {
      widget?.dispose();
    }
  }

  function ttsLabel(options: QwenVoice): string {
    return ttsEngineLabel(options.engine ?? "qwen", options.size, Boolean(options.reference));
  }

  function ttsStatusDetails(options: QwenVoice, saved?: DesignedSpeaker): string {
    const engine = options.engine ?? "qwen";
    if (engine === "tiny-voca") {
      const voice = tinyVocaVoices.find(({ id }) => id === options.speaker);
      const extras: string[] = [];
      const pitchShift = options.pitchShift ?? tinyVocaDefaults.pitchShift;
      const pitchRange = options.pitchRange ?? tinyVocaDefaults.pitchRange;
      const pauseMs = options.pauseMs ?? tinyVocaDefaults.pauseMs;
      if (pitchShift !== tinyVocaDefaults.pitchShift)
        extras.push(`pitch ${pitchShift > 0 ? `+${pitchShift}` : pitchShift} st`);
      if (pitchRange !== tinyVocaDefaults.pitchRange) extras.push(`range ${pitchRange}×`);
      if (pauseMs !== tinyVocaDefaults.pauseMs) extras.push(`pause ${pauseMs} ms`);
      return [
        voice ? `${voice.label} (${voice.id})` : (options.speaker ?? tinyVocaDefaults.voice),
        `${options.speed ?? 1}×`,
        ...extras,
      ].join(" · ");
    }
    if (engine === "kokoro") {
      const voice = kokoroVoices.find(({ id }) => id === options.speaker);
      const blend = options.blendVoice ? kokoroVoices.find(({ id }) => id === options.blendVoice) : undefined;
      const weightPct = Math.round((options.blendWeight ?? kokoroDefaults.blendWeight) * 100);
      return [
        voice ? `${voice.label} (${voice.id})` : (options.speaker ?? kokoroDefaults.voice),
        `${options.speed ?? 1}×`,
        ...(blend ? [`blend ${blend.label} (${weightPct}%)`] : []),
      ].join(" · ");
    }
    if (engine === "nano-edge") {
      const voice = nanoEdgeVoices.find(({ id }) => id === options.speaker);
      const blend = options.blendVoice ? nanoEdgeVoices.find(({ id }) => id === options.blendVoice) : undefined;
      const weightPct = Math.round((options.blendWeight ?? nanoEdgeDefaults.blendWeight) * 100);
      const seed = options.seed ?? nanoEdgeDefaults.seed;
      const noiseScale = options.noiseScale ?? nanoEdgeDefaults.noiseScale;
      const creakScale = options.creakScale ?? nanoEdgeDefaults.creakScale;
      return [
        voice ? `${voice.label} (${voice.id})` : (options.speaker ?? nanoEdgeDefaults.voice),
        `${options.speed ?? 1}×`,
        ...(blend ? [`blend ${blend.label} (${weightPct}%)`] : []),
        ...(seed !== nanoEdgeDefaults.seed ? [`seed ${seed}`] : []),
        ...(noiseScale !== nanoEdgeDefaults.noiseScale ? [`noise ${noiseScale}`] : []),
        ...(creakScale !== nanoEdgeDefaults.creakScale ? [`creak ${creakScale}`] : []),
      ].join(" · ");
    }
    if (engine === "audio8") {
      const doSample = options.doSample ?? audio8Defaults.doSample;
      const temp = options.temperature ?? audio8Defaults.temperature;
      const topP = options.topP ?? audio8Defaults.topP;
      const topK = options.topK ?? audio8Defaults.topK;
      const extras: string[] = [];
      if (!doSample) {
        extras.push("greedy");
      } else {
        if (temp !== audio8Defaults.temperature) extras.push(`temp ${temp}`);
        if (topP !== audio8Defaults.topP) extras.push(`top-p ${topP}`);
        if (topK !== audio8Defaults.topK) extras.push(`top-k ${topK}`);
      }
      if (options.seed !== undefined) extras.push(`seed ${options.seed}`);
      const speakerLabel = saved
        ? terminalText(saved.label)
        : options.reference
          ? `local:${terminalText(basename(options.reference))}`
          : "default (no reference)";
      return [speakerLabel, `${options.speed ?? 1}×`, ...extras].join(" · ");
    }
    const extras: string[] = [];
    if (options.temperature !== undefined && options.temperature !== qwenPlaybackDefaults.temperature)
      extras.push(`temp ${options.temperature}`);
    if (options.topP !== undefined && options.topP !== qwenPlaybackDefaults.topP) extras.push(`top-p ${options.topP}`);
    if (options.topK !== undefined && options.topK !== qwenPlaybackDefaults.topK) extras.push(`top-k ${options.topK}`);
    if (options.repetitionPenalty !== undefined && options.repetitionPenalty !== qwenPlaybackDefaults.repetitionPenalty)
      extras.push(`rep ${options.repetitionPenalty}`);
    if (options.stream === false) extras.push("stream off");
    else if (
      options.streamingInterval !== undefined &&
      options.streamingInterval !== qwenPlaybackDefaults.streamingInterval
    )
      extras.push(`chunk ${options.streamingInterval} s`);
    return [terminalText(saved?.label ?? options.speaker ?? "Aiden"), `${options.speed ?? 1}×`, ...extras].join(" · ");
  }

  function stop(show = false): void {
    const current = session;
    session = undefined;
    current?.controller.abort();
    playbackTest?.abort();
    current?.pending?.finish("");
    current?.typed?.finish("");
    relay.ui.setEditorStatus("voice", undefined);
    relay.ui.setEditorStatus("voice-mic", undefined);
    relay.ui.setEditorStatus("voice-preload", undefined);
    relay.ui.setEditorStatus("voice-preview", undefined);
    relay.ui.setEditorStatus("voice-interrupted", undefined);
    relay.ui.setWidget("voice-controls", undefined);
    relay.editor.setPreview(undefined);
    if (show) relay.ui.toast("Voice off");
  }

  function currentTurn(threadId: string): PendingVoiceTurn | undefined {
    return session?.threadId === threadId ? (session.typed ?? session.pending) : undefined;
  }

  const autoSubmit = () => storage.get("capture.autoSubmit") !== false;

  function showVoiceControls(current: VoiceSession) {
    if (current.controls && current.recognitionModel && current.playback) {
      const state = `${current.muted ? "Muted" : "Listening"} · Spoken replies ${current.spokenReplies ? "on" : "off"}${autoSubmit() ? "" : " · Draft only"}`;
      const stt = `STT: ${modelLabel(current.recognitionModel)}`;
      const tts = `TTS: ${ttsLabel(current.playback)}`;
      const models = `${stt} · ${tts}`;
      const full = `${state} · ${models}`;
      relay.ui.setWidget("voice-controls", {
        placement: "aboveEditor",
        render: (context) => {
          const width = context?.width ?? Infinity;
          const rows =
            Bun.stringWidth(full) <= width
              ? [full]
              : [state, ...(Bun.stringWidth(models) <= width ? [models] : [stt, tts])];
          return rows.map((text) => ({ text }));
        },
      });
    }
    if (current.muted) relay.ui.setEditorStatus("voice-mic", undefined);
  }

  relay.on("turn:start", (event) => {
    const current = session;
    if (!current?.controls || event.threadId !== current.threadId || event.source === "plugin") return;
    captureRevision++;
    relay.editor.setPreview(undefined);
    current.typed?.finish("");
    const result = Promise.withResolvers<string>();
    let stream: VoiceReplyStream | undefined;
    let backlog: { text: string; revision: number }[] | undefined = [];
    const typed: PendingVoiceTurn = {
      admission: new AbortController(),
      parts: new Map(),
      dispatched: true,
      output: {
        push(text) {
          if (!current.spokenReplies || !text.trim()) return;
          if (stream) stream.push(text);
          else backlog?.push({ text, revision: current.speechRevision });
        },
        discard() {
          backlog = undefined;
          stream?.discard();
        },
      },
      finish(reply) {
        if (current.spokenReplies && reply.trim()) typed.output.push(reply);
        result.resolve("");
      },
    };
    current.typed = typed;
    current.controls.followReply(async (output) => {
      stream = output;
      if (!backlog) output.discard();
      for (const chunk of backlog ?? []) if (chunk.revision === current.speechRevision) output.push(chunk.text);
      backlog = undefined;
      return result.promise;
    });
  });

  for (const type of ["message:start", "message:update", "message:end"] as const) {
    relay.on(type, (event) => {
      const pending = currentTurn(event.threadId);
      if (!pending?.dispatched || event.blockType !== "content") return;
      let part = pending.parts.get(event.blockId);
      if (!part) {
        // Finish the previous prose block before starting a new one.
        for (const previous of pending.parts.values()) {
          pending.output.push(previous.text.slice(previous.spoken));
          previous.spoken = previous.text.length;
        }
        part = { text: "", spoken: 0 };
        pending.parts.set(event.blockId, part);
      }
      part.text = event.content;
      if (!session?.spokenReplies) {
        part.spoken = part.text.length;
        return;
      }
      const unspoken = part.text.slice(part.spoken);
      const boundary = voiceSentenceBoundary(unspoken);
      if (boundary > 0) {
        pending.output.push(unspoken.slice(0, boundary));
        part.spoken += boundary;
      }
    });
  }
  relay.on("turn:end", (event) => {
    const pending = currentTurn(event.threadId);
    if (!pending?.dispatched) return;
    if (event.outcome !== "complete") pending.output.discard();
    else if (session?.spokenReplies && ![...pending.parts.values()].some((part) => part.text.trim())) {
      relay.ui.addChatBlock({
        threadId: event.threadId,
        blockType: "warning",
        content: "The agent turn ended without a text reply to speak.",
      });
    }
    pending.finish(
      event.outcome === "complete"
        ? [...pending.parts.values()]
            .map((part) => part.text.slice(part.spoken))
            .join("\n\n")
            .trim()
        : "",
    );
    if (session?.typed === pending) session.typed = undefined;
  });
  relay.on("thread:change", (event) => {
    if (!session) return;
    if (
      (event.action === "selected" && event.threadId !== session.threadId) ||
      (event.action === "archived" && event.threadId === session.threadId)
    )
      stop(true);
  });
  relay.on("agent:process:exit", (event) => {
    if (session && (!event.threadId || event.threadId === session.threadId)) stop(true);
  });
  relay.on("session:load", (event) => {
    if (session && event.threadId === session.threadId) stop(true);
  });
  relay.on("ui:unmount", () => {
    disposed = true;
    lifetime.abort();
    stop();
  });
  relay.on("relay:shutdown", () => {
    disposed = true;
    lifetime.abort();
    stop();
  });

  async function start(threadId: string, overrides?: { muted?: boolean; spokenReplies?: boolean }): Promise<void> {
    if (process.platform !== "darwin" || process.arch !== "arm64") {
      relay.ui.toast("Qwen3-TTS voice requires Apple Silicon and native arm64 Relay.", "warning");
      return;
    }
    const current: VoiceSession = {
      controller: new AbortController(),
      threadId,
      reduceNoise: storage.get("reduceNoise") === true,
      muted: overrides?.muted ?? false,
      spokenReplies: overrides?.spokenReplies ?? storage.get("spokenReplies") !== false,
      speechRevision: 0,
    };
    session = current;
    const { signal } = current.controller;
    relay.ui.setEditorStatus("voice-error", undefined);
    relay.ui.setEditorStatus("voice", "Voice starting");
    try {
      // Let a just-cancelled sample finish shutting down before opening the microphone.
      await previewPlayback?.catch(() => {});
      if (signal.aborted || disposed || session !== current) return;
      const models = await installedModels();
      if (signal.aborted || disposed || session !== current) return;
      const model = preferredModel(models);
      if (!model) {
        relay.ui.toast(`No voice model found. ${modelHelp}`, "warning");
        return;
      }
      const engine = configuredEngine();
      const designId = selectedDesignId(engine);
      const saved = designId ? (await designedSpeakers()).find(({ id }) => id === designId) : undefined;
      if (signal.aborted || disposed || session !== current) return;
      if (designId && !saved) {
        relay.ui.toast(
          engine === "audio8"
            ? "Saved voice reference is missing. Using Audio8 default voice instead."
            : "Saved voice reference is missing. Using Aiden instead.",
          "warning",
        );
      }
      const micName = microphone();
      const initialThreshold = speechThreshold();
      const initialBargeIn = storage.get("capture.bargeIn") !== false;

      current.recognitionModel = model;
      let resolvedPlayback = current.playback ?? playback(saved);
      if (engine === "audio8" && storage.get("audio8.speaker") === "local" && resolvedPlayback.reference) {
        const refInfo = await stat(resolvedPlayback.reference).catch(() => undefined);
        if (signal.aborted || disposed || session !== current) return;
        if (!refInfo?.isFile() || refInfo.size <= 0) {
          relay.ui.toast("Saved local reference audio file is missing. Using Audio8 default voice instead.", "warning");
          resolvedPlayback = { ...resolvedPlayback, reference: undefined, referenceText: undefined };
        }
      }
      current.playback = resolvedPlayback;
      if (current.spokenReplies) {
        current.verifiedPlaybackKey = `${resolvedPlayback.engine ?? "qwen"}:${resolvedPlayback.speaker ?? ""}`;
      }
      const initialPlayback = current.playback;
      await runLocalVoice(
        {
          model,
          reduceNoise: current.reduceNoise,
          playback: current.playback,
          micName,
          threshold: initialThreshold,
          bargeIn: initialBargeIn,
          spokenReplies: current.spokenReplies,
          transcript: transcriptSettings(),
          sttOptions: sttOptions(),
        },
        {
          started: (controls) => {
            if (signal.aborted) return;
            current.controls = controls;
            if (current.playback && current.playback !== initialPlayback) controls.setPlayback(current.playback);
            controls.setMuted(current.muted);
            controls.setSpokenReplies(current.spokenReplies);
            controls.setThreshold(speechThreshold());
            controls.setBargeIn(storage.get("capture.bargeIn") !== false);
            controls.setTranscript(transcriptSettings());
            controls.setSttOptions(sttOptions());
            showVoiceControls(current);
            relay.ui.setEditorStatus("voice", undefined);
            const preferred = storage.get("preferred");
            if (typeof preferred === "string" && preferred && preferred !== current.recognitionModel) {
              void applyRecognitionModel(preferred, `Voice model: ${modelLabel(preferred)}`);
            }
            const out = outputDevice();
            relay.ui.toast(
              `Voice on · ${modelLabel(model)} · mic: ${terminalText(micName ?? "system default")}${out ? ` · output: ${terminalText(out)}` : ""}`,
              "info",
              7000,
            );
          },
          hasTypedTurn: () => current.typed !== undefined,
          captureTarget() {
            const target = relay.ui.dialogTextTarget();
            if (target)
              return {
                key: `${captureRevision}:${target.id}`,
                kind: "dictation",
                signal: target.signal,
                insert: target.insert,
              };
            const key = String(captureRevision);
            if (settingsOpen || target === null) return { key, kind: "blocked" };
            if (autoSubmit()) return { key, kind: "chat" };
            return {
              key,
              kind: "draft",
              signal,
              insert(text) {
                if (
                  session !== current ||
                  signal.aborted ||
                  current.muted ||
                  autoSubmit() ||
                  settingsOpen ||
                  key !== String(captureRevision) ||
                  relay.thread.current()?.id !== threadId ||
                  relay.ui.dialogTextTarget() !== undefined
                )
                  return false;
                const transcript = terminalText(text).trim();
                if (!transcript) return false;
                const draft = relay.editor.getText();
                relay.editor.setText(`${draft}${draft && !/\s$/u.test(draft) ? " " : ""}${transcript}`);
                return true;
              },
            };
          },
          transcriptPreview: (text) => {
            if (session === current && !signal.aborted && !settingsOpen && !current.muted)
              relay.editor.setPreview(text ? `Voice: ${terminalText(text).slice(-600)}` : undefined);
          },
          inputLevel: (rms) => {
            if (signal.aborted || current.muted) return;
            const level = rms < 33 ? "<−60" : String(voiceLevelDb(rms));
            const meter = `Mic ${level} / ${voiceLevelDb(speechThreshold())} dBFS`;
            relay.ui.setEditorStatus("voice-mic", meter);
          },
          stage: (stage) => {
            if (signal.aborted) return;
            const labels = {
              listening: undefined,
              detected: "Speech detected · pause to send",
              recognizing: "Recognizing speech",
              waiting: "Waiting for agent reply",
            };
            relay.ui.setEditorStatus("voice", labels[stage]);
          },
          replyInterrupted: () => {
            if (signal.aborted) return;
            relay.ui.setEditorStatus("voice-interrupted", "Reply interrupted by mic");
          },
          preload: (event, error) => {
            if (signal.aborted) return;
            relay.ui.setEditorStatus("voice-preload", event ? speechProgressLabel(event) : undefined);
            if (error !== undefined) reportPlaybackFailure(error, threadId);
          },
          progress: (event: QwenSpeechProgress) => {
            if (signal.aborted) return;
            relay.ui.setEditorStatus("voice-error", undefined);
            if (event.phase === "playing") relay.ui.setEditorStatus("voice-interrupted", undefined);
            relay.ui.setEditorStatus("voice", speechProgressLabel(event));
          },
          playbackError: (error) => {
            if (!signal.aborted) reportPlaybackFailure(error, threadId);
          },
          log: (text) => {
            if (
              !signal.aborted &&
              (text.startsWith("Voice turn:") || text.startsWith("Voice dictation:") || text.startsWith("Cancel:"))
            ) {
              relay.ui.toast(terminalText(text), "warning");
            }
          },
          async prompt(text, output, turnSignal, cutoff, onDispatch, cues) {
            turnSignal.throwIfAborted();
            if (!autoSubmit() || relay.thread.current()?.id !== threadId) return "";
            if (relay.agent.isRunning() || relay.agent.hasQueuedPrompts()) {
              relay.ui.toast("Agent is busy; voice transcript was not queued.", "warning");
              return "";
            }
            const result = Promise.withResolvers<string>();
            const pending: PendingVoiceTurn = {
              admission: new AbortController(),
              parts: new Map(),
              output,
              finish: result.resolve,
              dispatched: false,
            };
            current.pending = pending;
            relay.editor.setPreview(`Voice: ${terminalText(text).slice(-600)}`);
            const clearPreview = () => {
              if (session === current && current.pending === pending) relay.editor.setPreview(undefined);
            };
            const timeout = AbortSignal.timeout(60_000);
            const onTimeout = () => {
              if (session !== current) return;
              relay.ui.addChatBlock({
                threadId,
                blockType: "warning",
                content: "Voice stopped waiting for the agent turn to finish.",
              });
              relay.ui.toast("Voice stopped waiting for the agent turn to finish.", "warning");
              stop();
            };
            timeout.addEventListener("abort", onTimeout, { once: true });
            const ended = Promise.withResolvers<string>();
            const onAbort = () => ended.resolve("");
            turnSignal.addEventListener("abort", onAbort, { once: true });
            try {
              const dispatch = relay.agent.prompt(text, {
                targetThreadId: threadId,
                queueIfBusy: false,
                waitForTurn: true,
                systemReminders: [
                  voiceReplyReminder(configuredTone()),
                  ...voiceCutoffReminder(cutoff),
                  ...(cues
                    ? [`Optional speech metadata (approximate; do not assume emotion or identity): ${cues}`]
                    : []),
                ],
                // effect-shape-allow: compose OS capture and prompt admission cancellation.
                signal: AbortSignal.any([turnSignal, pending.admission.signal]),
                onDispatch: () => {
                  pending.dispatched = true;
                  clearPreview();
                  onDispatch();
                },
              });
              // effect-shape-allow: plugin Promise bridge must stop waiting even when ACP is unresponsive.
              return await Promise.race([
                dispatch.then(() => (pending.dispatched ? result.promise : "")),
                ended.promise,
              ]);
            } catch (error) {
              if (!pending.admission.signal.aborted && !turnSignal.aborted)
                relay.ui.toast(`Voice: ${terminalText(String(error))}`, "warning");
              return "";
            } finally {
              turnSignal.removeEventListener("abort", onAbort);
              timeout.removeEventListener("abort", onTimeout);
              if (!pending.dispatched) clearPreview();
              if (current.pending === pending) current.pending = undefined;
            }
          },
          async cancel(turnSignal) {
            const pending = current.typed ?? current.pending;
            if (!pending || turnSignal.aborted || relay.thread.current()?.id !== threadId) return;
            if (!pending.dispatched) {
              pending.admission.abort();
              return;
            }
            const timeout = AbortSignal.timeout(60_000);
            const stopWaiting = AbortSignal.any([turnSignal, timeout]); // effect-shape-allow: bound cancelled turn settlement without submitting while the agent is busy.
            const ended = Promise.withResolvers<void>();
            const onAbort = () => ended.resolve();
            stopWaiting.addEventListener("abort", onAbort, { once: true });
            try {
              await Promise.race([relay.agent.cancel({ waitForTurn: true }), ended.promise]); // effect-shape-allow: release voice shutdown while ACP cancellation is outstanding.
              if (timeout.aborted && !turnSignal.aborted) {
                relay.ui.addChatBlock({
                  threadId,
                  blockType: "warning",
                  content:
                    "Voice stopped because the interrupted agent turn did not settle. Restart the agent or open a new thread before retrying.",
                });
                stop();
              }
            } finally {
              stopWaiting.removeEventListener("abort", onAbort);
            }
          },
        },
        signal,
      );
    } catch (error) {
      if (!signal.aborted && !(error instanceof VoiceSetupError)) {
        relay.ui.addChatBlock({
          threadId,
          blockType: "warning",
          content: `Voice stopped: ${terminalText(String(error))}`,
        });
      }
      await reportVoiceError(error, "Voice", signal);
    } finally {
      if (session === current) stop();
    }
  }

  const voiceCommand: RelayCommand = {
    description: "Toggle local voice chat or manage speech models",
    argumentPlaceholder: usage,
    getArgumentCompletions: (prefix) =>
      choices
        .filter((choice) => choice !== prefix && choice.startsWith(prefix))
        .map((value) => ({ label: value, value })),
    async run(args, ctx) {
      const [action = "", ...rest] = args.trim().split(/\s+/);
      if (action === "status") {
        const designId = selectedDesignId();
        const saved = designId ? (await designedSpeakers()).find(({ id }) => id === designId) : undefined;
        if (disposed) return;
        const models = await installedModels();
        if (disposed) return;
        const configured = preferredModel(models);
        const active = session?.recognitionModel;
        const stt = active ?? configured;
        const options = session?.playback ?? playback(saved);
        const next = active && configured && active !== configured ? ` · next start: ${modelLabel(configured)}` : "";
        const micLabel = terminalText(microphone() ?? "system default");
        const outLabel = terminalText(outputDevice() ?? "system default");
        relay.ui.toast(
          `Voice ${session?.controls ? "on" : session ? "starting" : "off"} · noise reduction configured ${storage.get("reduceNoise") === true ? "on" : "off"} · auto-submit ${autoSubmit() ? "on" : "off"}\n` +
            `Mic: ${session?.controls ? (session.muted ? "Muted" : "Listening") : "Inactive"} · Spoken replies ${(session?.spokenReplies ?? storage.get("spokenReplies") !== false) ? "on" : "off"}\n` +
            `Input: ${micLabel} · Output: ${outLabel}\n` +
            `STT: ${stt ? modelLabel(stt) : "No model selected"}${next}\n` +
            `TTS: ${ttsLabel(options)} · ${ttsStatusDetails(options, saved)} · ${configuredTone().label} wording`,
          "info",
          8000,
        );
      } else if (action === "mic" && rest.length <= 1) {
        await setMicrophone(rest[0] ?? "");
      } else if (action === "output" && rest.length <= 1) {
        await setOutputDevice(rest[0] ?? "");
      } else if (action === "sensitivity" && rest.length <= 1) {
        await setSensitivity(rest[0]);
      } else if ((action === "mute" || action === "replies") && rest.length <= 1) {
        const current = session;
        const value = rest[0];
        if (value && value !== "on" && value !== "off") {
          relay.ui.toast(`Use /voice ${action} on or off.`, "warning");
          return;
        }
        if (!current) {
          if (action === "replies") {
            const enabled = value ? value === "on" : storage.get("spokenReplies") === false;
            storage.set("spokenReplies", enabled);
            relay.ui.toast(`Spoken replies ${enabled ? "on" : "off"}`);
          } else relay.ui.toast("Start /voice on first.", "warning");
          return;
        }
        if (action === "mute") {
          current.muted = value ? value === "on" : !current.muted;
          if (current.muted) {
            relay.editor.setPreview(undefined);
            if (current.pending && !current.pending.dispatched) current.pending.admission.abort();
          }
          current.controls?.setMuted(current.muted);
          relay.ui.toast(current.muted ? "Microphone muted" : "Microphone unmuted");
        } else {
          const nextSpoken = value ? value === "on" : !current.spokenReplies;
          if (nextSpoken && !current.spokenReplies) {
            const activePlayback = current.playback ?? playback();
            const playbackKey = `${activePlayback.engine ?? "qwen"}:${activePlayback.speaker ?? ""}`;
            if (current.verifiedPlaybackKey !== playbackKey) {
              try {
                await findQwenPython(
                  lifetime.signal,
                  undefined,
                  activePlayback.engine ?? "qwen",
                  activePlayback.speaker,
                );
              } catch (error) {
                await reportVoiceError(error, "Voice playback setup", lifetime.signal);
                return;
              }
              if (disposed || session !== current) return;
              current.verifiedPlaybackKey = playbackKey;
            }
          }
          current.spokenReplies = nextSpoken;
          if (!current.spokenReplies) {
            current.speechRevision++;
            const pending = current.typed ?? current.pending;
            for (const part of pending?.parts.values() ?? []) part.spoken = part.text.length;
          }
          storage.set("spokenReplies", current.spokenReplies);
          current.controls?.setSpokenReplies(current.spokenReplies);
          relay.ui.toast(`Spoken replies ${current.spokenReplies ? "on" : "off"}`);
        }
        showVoiceControls(current);
      } else if (action === "auto-submit" && rest.length <= 1) {
        const value = rest[0];
        if (value === "on" || value === "off") storage.set("capture.autoSubmit", value === "on");
        else if (value) {
          relay.ui.toast("Use /voice auto-submit on or off.", "warning");
          return;
        }
        if (session) showVoiceControls(session);
        relay.ui.toast(
          autoSubmit()
            ? "Voice auto-submit on: speech sends after a pause."
            : "Voice auto-submit off: edit the draft and press Enter to send.",
        );
      } else if (action === "barge-in" && rest.length <= 1) {
        const value = rest[0];
        if (value === "on" || value === "off") storage.set("capture.bargeIn", value === "on");
        else if (value) {
          relay.ui.toast("Use /voice barge-in on or /voice barge-in off.", "warning");
          return;
        }
        const enabled = storage.get("capture.bargeIn") !== false;
        session?.controls?.setBargeIn(enabled);
        relay.ui.toast(
          `Barge-in ${enabled ? "on: speaking interrupts a reply" : "off: Relay ignores microphone speech until the reply finishes"}.`,
          "info",
          8000,
        );
      } else if (action === "test") {
        await testPlayback(ctx.threadId);
      } else if (action === "speaker") {
        await setSpeaker(rest.join(" "), false, ctx.cwd);
      } else if (action === "speed" && rest.length <= 1) {
        await setSpeed(rest[0]);
      } else if (action === "stt-options" && rest.length === 0) {
        await configureSttOptions();
      } else if (action === "synthesis" && rest.length <= 1) {
        await setSynthesis(rest[0]);
      } else if (action === "tts-options" && rest.length === 0) {
        await configureTtsOptions(false, ctx.cwd);
      } else if (action === "language" && rest.length <= 1) {
        await setLanguage(rest[0]);
      } else if (action === "delivery") {
        await setDelivery(rest.join(" "));
      } else if (action === "design") {
        await createDesign();
      } else if (action === "edit-speaker") {
        await createDesign("edit");
      } else if (action === "cancel-design") {
        if (publishingDesign) {
          relay.ui.toast("The accepted design is already being saved.");
          return;
        }
        designing?.abort();
        relay.ui.toast(designing ? "Voice design cancelled." : "No voice design in progress.");
      } else if (action === "forget-speaker") {
        await forgetSpeaker();
      } else if (action === "tone" && rest.length <= 1) {
        await setTone(rest[0]);
      } else if (
        action === "noise" &&
        (rest.length === 0 || (rest.length === 1 && (rest[0] === "on" || rest[0] === "off")))
      ) {
        if (rest.length) storage.set("reduceNoise", rest[0] === "on");
        const configured = storage.get("reduceNoise") === true;
        const setting = configured ? "on" : "off";
        if (session && session.reduceNoise !== configured) await restartActiveSession();
        relay.ui.toast(
          `Mic noise reduction ${setting}. ${noiseHelp} ${configured ? "Disable: /voice noise off." : "Enable: /voice noise on."}`,
          "info",
          15_000,
        );
      } else if (action === "models") {
        await changeModels(() => manageModels(ctx.cwd, ctx.threadId));
      } else if (action === "download" || action === "available") {
        await changeModels(() => manageModels(ctx.cwd, ctx.threadId));
      } else if (action === "remove") {
        await changeModels(removeModel);
      } else if (action === "add") {
        await changeModels(() => addModel(ctx.cwd, args.trim().slice(action.length).trim() || undefined));
      } else if (action === "transcript") {
        await configureTranscript();
      } else if (action === "settings") {
        const dialog = { signal: lifetime.signal };
        const speakerSummary = (options: QwenVoice, saved?: DesignedSpeaker): string => {
          const engine = options.engine ?? "qwen";
          if (engine === "tiny-voca") {
            return tinyVocaVoices.find(({ id }) => id === options.speaker)?.label ?? options.speaker ?? "Assistant (F)";
          }
          if (engine === "kokoro") {
            return kokoroVoices.find(({ id }) => id === options.speaker)?.label ?? options.speaker ?? "Heart (F)";
          }
          if (engine === "nano-edge") {
            return nanoEdgeVoices.find(({ id }) => id === options.speaker)?.label ?? options.speaker ?? "Heart (F)";
          }
          if (engine === "audio8") {
            return saved
              ? terminalText(saved.label)
              : options.reference
                ? `Local: ${terminalText(basename(options.reference))}`
                : "Default (no reference)";
          }
          return saved
            ? terminalText(saved.label)
            : (qwenSpeakers.find(({ id }) => id === options.speaker)?.label ?? "Aiden");
        };
        const toggleSetting = async (
          key: "noise" | "barge-in" | "replies" | "mute",
          title: string,
          enabled: boolean,
          backLabel: string,
          onDescription?: string,
        ) => {
          const value = await relay.ui.select(
            title,
            [
              { value: "on", label: `On${enabled ? " (selected)" : ""}`, description: onDescription },
              { value: "off", label: `Off${enabled ? "" : " (selected)"}` },
              { value: "back", label: backLabel },
            ],
            dialog,
          );
          if (!disposed && (value === "on" || value === "off")) await voiceCommand.run(`${key} ${value}`, ctx);
        };
        const speechToTextMenu = async () => {
          while (!disposed) {
            const models = await installedModels();
            const recognizer = await activeRecognizer();
            if (disposed) return;
            const stt = session?.recognitionModel ?? preferredModel(models);
            const transcript = transcriptSettings();
            const modelOpts = sttOptionsSummary(recognizer, sttOptions());
            const choice = await relay.ui.select(
              "Speech-to-text settings",
              [
                {
                  value: "models",
                  label: "Model",
                  description: stt ? modelLabel(stt) : "None selected · download or add a model",
                },
                ...(modelOpts
                  ? [
                      {
                        value: "stt-options",
                        label: modelOpts.title,
                        description: modelOpts.summary,
                      },
                    ]
                  : []),
                {
                  value: "transcript",
                  label: "Transcript processing",
                  description: `Cleanup: ${transcript.cleanup ?? "Off"} · Pause: ${transcript.pauseMs} ms`,
                },
                {
                  value: "auto-submit",
                  label: `Auto-submit transcripts · ${autoSubmit() ? "On" : "Off"}`,
                  description: autoSubmit() ? "Send after a pause" : "Add to draft before sending",
                },
                { value: "back", label: "Back to voice settings" },
              ],
              dialog,
            );
            if (disposed || !choice || choice === "back") return;
            if (choice === "models") await changeModels(() => manageModels(ctx.cwd, ctx.threadId, true));
            else if (choice === "stt-options") await configureSttOptions(true);
            else if (choice === "transcript") await configureTranscript(true);
            else if (choice === "auto-submit") {
              const enabled = autoSubmit();
              const value = await relay.ui.select(
                "Auto-submit transcripts",
                [
                  { value: "on", label: `On · Send after a pause${enabled ? " (selected)" : ""}` },
                  { value: "off", label: `Off · Add to draft${enabled ? "" : " (selected)"}` },
                  { value: "back", label: "Back to speech-to-text" },
                ],
                dialog,
              );
              if (!disposed && (value === "on" || value === "off")) await voiceCommand.run(`auto-submit ${value}`, ctx);
            }
          }
        };
        const customVoicesMenu = async () => {
          while (!disposed) {
            const designs = await designedSpeakers();
            if (disposed) return;
            const choice = await relay.ui.select(
              "Custom voices",
              [
                { value: "design", label: "Design a custom voice" },
                ...(designs.length
                  ? [
                      { value: "edit-speaker", label: "Edit a custom voice" },
                      { value: "forget-speaker", label: "Remove a custom voice" },
                    ]
                  : []),
                { value: "back", label: "Back to text-to-speech" },
              ],
              dialog,
            );
            if (disposed || !choice || choice === "back") return;
            if (choice === "design" || choice === "edit-speaker")
              await createDesign(choice === "design" ? "create" : "edit", true);
            else if (choice === "forget-speaker") await forgetSpeaker();
          }
        };
        const textToSpeechMenu = async () => {
          while (!disposed) {
            const engine = configuredEngine();
            const designId = selectedDesignId(engine);
            const designs = engine === "qwen" || engine === "audio8" ? await designedSpeakers() : [];
            if (disposed) return;
            const saved = designId ? designs.find(({ id }) => id === designId) : undefined;
            const currentPlayback = playback(saved);
            const supportsDelivery = engine === "qwen" && (currentPlayback.size === "1.7b" || Boolean(designId));
            const supportsDesigns = engine === "qwen" || engine === "audio8";
            const repliesOn = (session?.spokenReplies ?? storage.get("spokenReplies") !== false) === true;
            const engineOptions =
              engine === "qwen"
                ? [
                    {
                      value: "language",
                      label: "Spoken language",
                      description: currentPlayback.language ?? "auto",
                    },
                    ...(supportsDelivery
                      ? [
                          {
                            value: "delivery",
                            label: "Vocal delivery",
                            description: currentPlayback.delivery ? terminalText(currentPlayback.delivery) : "default",
                          },
                        ]
                      : []),
                    {
                      value: "tts-options",
                      label: "Sampling & streaming",
                      description: `Temp ${currentPlayback.temperature ?? qwenPlaybackDefaults.temperature} · top-p ${currentPlayback.topP ?? qwenPlaybackDefaults.topP} · top-k ${currentPlayback.topK ?? qwenPlaybackDefaults.topK} · rep ${currentPlayback.repetitionPenalty ?? qwenPlaybackDefaults.repetitionPenalty} · ${currentPlayback.stream === false ? "stream off" : `stream ${currentPlayback.streamingInterval ?? qwenPlaybackDefaults.streamingInterval} s`}`,
                    },
                  ]
                : engine === "tiny-voca"
                  ? [
                      {
                        value: "tts-options",
                        label: "Tiny Voca voice controls",
                        description: `Pitch shift ${currentPlayback.pitchShift ?? 0} st · pitch range ${currentPlayback.pitchRange ?? 1}× · pause ${currentPlayback.pauseMs ?? tinyVocaDefaults.pauseMs} ms`,
                      },
                    ]
                  : engine === "kokoro"
                    ? [
                        {
                          value: "tts-options",
                          label: "Voice blending",
                          description: currentPlayback.blendVoice
                            ? `${kokoroVoices.find(({ id }) => id === currentPlayback.blendVoice)?.label ?? currentPlayback.blendVoice} (${Math.round((currentPlayback.blendWeight ?? kokoroDefaults.blendWeight) * 100)}%)`
                            : "Off",
                        },
                      ]
                    : engine === "nano-edge"
                      ? [
                          {
                            value: "tts-options",
                            label: "Nano Edge voice controls",
                            description: [
                              `Seed ${currentPlayback.seed ?? nanoEdgeDefaults.seed}`,
                              ...(currentPlayback.blendVoice
                                ? [
                                    `blend ${nanoEdgeVoices.find(({ id }) => id === currentPlayback.blendVoice)?.label ?? currentPlayback.blendVoice} (${Math.round((currentPlayback.blendWeight ?? nanoEdgeDefaults.blendWeight) * 100)}%)`,
                                  ]
                                : ["blend off"]),
                              `noise ${currentPlayback.noiseScale ?? nanoEdgeDefaults.noiseScale}`,
                              `creak ${currentPlayback.creakScale ?? nanoEdgeDefaults.creakScale}`,
                            ].join(" · "),
                          },
                        ]
                      : engine === "audio8"
                        ? [
                            {
                              value: "tts-options",
                              label: "Audio8 decoding & cloning",
                              description:
                                currentPlayback.doSample === false
                                  ? `Greedy${currentPlayback.seed !== undefined ? ` · seed ${currentPlayback.seed}` : ""}`
                                  : `Sampling · temp ${currentPlayback.temperature ?? audio8Defaults.temperature} · top-p ${currentPlayback.topP ?? audio8Defaults.topP} · top-k ${currentPlayback.topK ?? audio8Defaults.topK}${currentPlayback.seed !== undefined ? ` · seed ${currentPlayback.seed}` : ""}`,
                            },
                          ]
                        : [];
            const choice = await relay.ui.select(
              "Text-to-speech settings",
              [
                {
                  value: "replies",
                  label: `Spoken replies · ${repliesOn ? "On" : "Off"}`,
                  description: "Read assistant replies aloud",
                },
                {
                  value: "synthesis",
                  label: "Model",
                  description: ttsLabel(currentPlayback),
                },
                {
                  value: "speaker",
                  label: "Voice / speaker",
                  description: speakerSummary(currentPlayback, saved),
                },
                {
                  value: "speed",
                  label: "Speaking speed",
                  description: `${currentPlayback.speed ?? 1}×`,
                },
                ...engineOptions,
                ...(supportsDesigns
                  ? [
                      {
                        value: "custom-voices",
                        label: "Custom voices",
                        description: designs.length ? `${designs.length} saved` : "Design a custom voice",
                      },
                    ]
                  : []),
                {
                  value: "tone",
                  label: "Reply wording",
                  description: configuredTone().label,
                },
                { value: "test", label: "Test current voice" },
                { value: "back", label: "Back to voice settings" },
              ],
              dialog,
            );
            if (disposed || !choice || choice === "back") return;
            if (choice === "replies") {
              await toggleSetting("replies", "Spoken replies", repliesOn, "Back to text-to-speech");
            } else if (choice === "synthesis") await setSynthesis();
            else if (choice === "speaker") await setSpeaker("", true, ctx.cwd);
            else if (choice === "speed") await setSpeed(undefined, true);
            else if (choice === "language") await setLanguage();
            else if (choice === "delivery") await setDelivery("", true);
            else if (choice === "tts-options") await configureTtsOptions(true, ctx.cwd);
            else if (choice === "custom-voices") await customVoicesMenu();
            else if (choice === "tone") await setTone(undefined, true);
            else if (choice === "test") await testPlayback(ctx.threadId);
          }
        };
        const audioMenu = async () => {
          while (!disposed) {
            const noiseOn = storage.get("reduceNoise") === true;
            const bargeInOn = storage.get("capture.bargeIn") !== false;
            const choice = await relay.ui.select(
              "Audio & microphone settings",
              [
                {
                  value: "mic",
                  label: "Microphone",
                  description: terminalText(microphone() ?? "System default"),
                },
                {
                  value: "output",
                  label: "Audio output (speaker)",
                  description: terminalText(outputDevice() ?? "System default"),
                },
                {
                  value: "sensitivity",
                  label: "Speech detection sensitivity",
                  description: `${voiceLevelDb(speechThreshold())} dBFS`,
                },
                {
                  value: "noise",
                  label: `Background noise reduction · ${noiseOn ? "On" : "Off"}`,
                  description: "Reduce steady fan or AC noise",
                },
                {
                  value: "barge-in",
                  label: `Barge-in · ${bargeInOn ? "On" : "Off"}`,
                  description: "Interrupt spoken replies when you speak",
                },
                ...(session
                  ? [
                      {
                        value: "mute",
                        label: `Microphone mute · ${session.muted ? "Muted" : "Listening"}`,
                      },
                    ]
                  : []),
                { value: "back", label: "Back to voice settings" },
              ],
              dialog,
            );
            if (disposed || !choice || choice === "back") return;
            if (choice === "mic") await setMicrophone("");
            else if (choice === "output") await setOutputDevice("");
            else if (choice === "sensitivity") await setSensitivity(undefined, true);
            else if (choice === "noise") {
              await toggleSetting(
                "noise",
                "Background noise reduction",
                noiseOn,
                "Back to audio & microphone",
                noiseHelp,
              );
            } else if (choice === "barge-in") {
              await toggleSetting(
                "barge-in",
                "Barge-in",
                bargeInOn,
                "Back to audio & microphone",
                "Speak to interrupt replies",
              );
            } else if (choice === "mute" && session) {
              await toggleSetting("mute", "Microphone mute", session.muted, "Back to audio & microphone");
            }
          }
        };
        while (!disposed) {
          const models = await installedModels();
          const engine = configuredEngine();
          const designId = selectedDesignId(engine);
          const saved = designId ? (await designedSpeakers()).find(({ id }) => id === designId) : undefined;
          if (disposed) return;
          const stt = session?.recognitionModel ?? preferredModel(models);
          const currentPlayback = playback(saved);
          const selected = await relay.ui.select(
            "Voice settings",
            [
              {
                value: "stt",
                label: "Speech-to-text",
                description: stt ? modelLabel(stt) : "Model, transcript processing, auto-submit",
              },
              {
                value: "tts",
                label: "Text-to-speech",
                description: `${ttsLabel(currentPlayback)} · ${speakerSummary(currentPlayback, saved)}`,
              },
              {
                value: "audio",
                label: "Audio & microphone",
                description: `Mic: ${terminalText(microphone() ?? "System default")} · Output: ${terminalText(outputDevice() ?? "System default")}`,
              },
              { value: "test", label: "Test current voice" },
              { value: "status", label: "Show voice status" },
              { value: "done", label: "Done" },
            ],
            dialog,
          );
          if (disposed || !selected || selected === "done") return;
          if (selected === "stt") await speechToTextMenu();
          else if (selected === "tts") await textToSpeechMenu();
          else if (selected === "audio") await audioMenu();
          else if (selected === "test") await testPlayback(ctx.threadId);
          else if (selected === "status") await voiceCommand.run("status", ctx);
        }
      } else if (action === "off" || (!action && session)) {
        stop(true);
      } else if (action === "on" || !action) {
        if (session) relay.ui.toast("Voice is already on");
        else if (designing) relay.ui.toast("Wait for the current voice design to finish.", "warning");
        else if (changingModels) relay.ui.toast("Wait for the current voice model change to finish.", "warning");
        else if (ctx.threadId) void start(ctx.threadId);
        else relay.ui.toast("Open an agent thread before enabling voice.", "warning");
      } else {
        relay.ui.toast(`Usage: /voice [${usage}]`, "warning");
      }
    },
  };
  relay.commands.register("voice", {
    ...voiceCommand,
    async run(args, ctx) {
      const action = args.trim().split(/\s+/u, 1)[0];
      if (!action || ["on", "off", "status", "mute", "replies", "cancel-design"].includes(action)) {
        return voiceCommand.run(args, ctx);
      }
      settingsOpen++;
      captureRevision++;
      relay.editor.setPreview(undefined);
      const pending = session?.pending;
      if (pending && !pending.dispatched) pending.admission.abort();
      try {
        await voiceCommand.run(args, ctx);
      } finally {
        settingsOpen--;
        captureRevision++;
      }
    },
  });
};
