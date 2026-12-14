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
import { RelayError } from "../../effect/errors";
import { runEffect } from "../../effect/runtime";
import {
  defaultVoiceThreshold,
  listVoiceInputDevices,
  runLocalVoice,
  terminalText,
  voiceLevelDb,
  voiceSentenceBoundary,
  voiceThresholdFromDb,
  type VoiceReplyStream,
  type VoiceControls,
} from "../../platform/local-voice";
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
  qwenSizes,
  qwenSpeakers,
  speechProgressLabel,
  type QwenSpeechProgress,
  VoiceSetupError,
  type QwenVoice,
} from "../../platform/voice-qwen";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { uuid } from "../../platform/crypto";
import { getConfigDir } from "../../platform/paths";
import type { RelayCommand, RelayPluginFactory, RelayWidgetHandle } from "../types";

const modelHelp = "Open /voice models to download or add a speech recognition model.";
const usage = "on | off | status | models | settings | speaker | synthesis | replies | auto-submit | mute | test";
const managedModel = (path: string) => voiceModelCatalog.find(({ id }) => join(voiceModelRoot(), id) === path);
const modelLabel = (path: string) => managedModel(path)?.label ?? terminalText(basename(path));
const speakerPreviewDelayMs = 400;
const downloadConcurrency = 2;
const startDownloads = "start-downloads";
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
  "settings",
  "transcript",
  "noise",
  "speaker",
  "speed",
  "tone",
  "synthesis",
  "delivery",
  "language",
  "design",
  "edit-speaker",
  "cancel-design",
  "forget-speaker",
  "test",
  "mic",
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

  function playback(saved?: DesignedSpeaker): QwenVoice {
    const selected = storage.get("qwen.speaker");
    const configuredLanguage = storage.get("qwen.language");
    const delivery = storage.get("qwen.delivery");
    const speed = storage.get("qwen.speed");
    return {
      size: storage.get("qwen.size") === "1.7b" ? "1.7b" : "0.6b",
      speaker: qwenSpeakers.find(({ id }) => id === selected)?.id ?? "aiden",
      reference: saved?.reference,
      referenceText: saved?.settings?.sample,
      language: qwenLanguages.find((item) => item === configuredLanguage),
      delivery: typeof delivery === "string" ? delivery : undefined,
      speed: typeof speed === "number" ? parseQwenSpeed(String(speed)) : undefined,
    };
  }

  async function refreshPlayback() {
    const current = session;
    if (!current) return;
    const revision = (current.playbackRevision ?? 0) + 1;
    current.playbackRevision = revision;
    const selected = storage.get("qwen.speaker");
    const saved =
      typeof selected === "string" && /^[0-9a-f-]{36}$/u.test(selected)
        ? (await designedSpeakers()).find(({ id }) => id === selected)
        : undefined;
    if (session !== current || revision !== current.playbackRevision) return;
    current.playback = playback(saved);
    current.controls?.setPlayback(current.playback);
    showVoiceControls(current);
  }

  async function setSynthesis(value?: string) {
    const choice =
      value?.toLowerCase() ??
      (await relay.ui.select(
        "Qwen3-TTS synthesis checkpoint",
        qwenSizes.map((size) => ({
          value: size,
          label: `${size.toUpperCase()}${playback().size === size ? " (selected)" : ""}`,
          description:
            size === "0.6b"
              ? "Smaller; built-in voices without delivery instructions"
              : "Larger; built-in voices with delivery instructions",
        })),
        { signal: lifetime.signal },
      ));
    if (choice === undefined || disposed) return;
    if (!qwenSizes.some((size) => size === choice)) {
      relay.ui.toast("Use /voice synthesis 0.6b or 1.7b.", "warning");
      return;
    }
    storage.set("qwen.size", choice);
    await refreshPlayback();
    relay.ui.toast(`Qwen3-TTS ${choice.toUpperCase()}`);
  }

  async function setLanguage(value?: string) {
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
      const python = await findQwenPython(signal);
      const selected = storage.get("qwen.speaker");
      const saved = (await designedSpeakers()).find(({ id }) => id === selected);
      signal.throwIfAborted();
      const options = playback(saved);
      const builtin = qwenSpeakers.find(({ id }) => id === options.speaker);
      if (typeof selected === "string" && /^[0-9a-f-]{36}$/u.test(selected) && !saved) {
        return Promise.reject(
          new Error("Saved voice reference is missing. Select a different speaker with /voice speaker."),
        );
      }
      const language =
        options.language && options.language !== "auto"
          ? options.language
          : (saved?.settings?.language ?? builtin?.language ?? "english");
      await playQwen(
        speakerSamples[language === "auto" ? "english" : language],
        options,
        python,
        player,
        signal,
        (event) => {
          if (!disposed) relay.ui.setEditorStatus("voice-test", speechProgressLabel(event));
        },
      );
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
            playVoiceReference(file, playback().speed ?? 1, previewSignal),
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
                    description: "Hear how the Base playback model reproduces this draft",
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
            python ??= await findQwenPython(signal);
            const runtime = python;
            const voice = { ...playback(), reference: file, referenceText: settings.sample };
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
          if (!deliveryEdit) storage.set("qwen.speaker", original?.id ?? basename(pending).slice(".draft-".length));
          await refreshPlayback();
          relay.ui.toast(
            deliveryEdit ? `Saved delivery for ${terminalText(label)}.` : `Saved and selected ${terminalText(label)}.`,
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

  async function setMicrophone(value: string) {
    if (value === "default") {
      storage.delete("capture.mic");
      relay.ui.toast(`Microphone: system default${nextActivation()}`);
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
          { value: "", label: `System default${current ? "" : " (selected)"}` },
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
      relay.ui.toast(`Microphone: ${terminalText(name || "system default")}${nextActivation()}`);
    } catch (error) {
      await reportVoiceError(error, "Microphone", lifetime.signal);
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
      relay.ui.toast(`Speech threshold: ${voiceLevelDb(speechThreshold())} dBFS${nextActivation()}`);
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

  function nextActivation() {
    return session ? " (restart voice to apply)" : "";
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

  async function setSpeaker(filter: string, nested = false) {
    if (filter.toLowerCase() === "default") {
      storage.delete("qwen.speaker");
      await refreshPlayback();
      relay.ui.toast("Speaker: Aiden");
      return;
    }
    const selected = storage.get("qwen.speaker") ?? "aiden";
    const options = playback();
    const query = filter.toLowerCase();
    const speakers = qwenSpeakers.filter((item) => `${item.label} ${item.language}`.toLowerCase().includes(query));
    const saved = (await designedSpeakers()).filter(({ label }) => label.toLowerCase().includes(query));
    const groups = [...new Set(speakers.map(({ language }) => language)), ...(saved.length ? ["saved"] : [])];
    if (!groups.length) {
      relay.ui.toast("No matching Qwen3-TTS speakers.", "warning");
      return;
    }

    const dialog = { signal: lifetime.signal };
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
              if (design) await playVoiceReference(design.reference, options.speed ?? 1, signal);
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
        relay.ui.toast(`Voice reply wording: ${tone.label}${nextActivation()}. This does not change vocal pitch.`);
        return;
      }
      const tone = replyTones.find(({ value }) => value === choice.toLowerCase());
      if (!tone) {
        relay.ui.toast("Use /voice tone natural, warm, direct, formal, or custom.", "warning");
        return;
      }
      storage.set("tone", tone.value);
      relay.ui.toast(`Voice reply wording: ${tone.label}${nextActivation()}. This does not change vocal pitch.`);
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
    const managed = owned.has(path) ? managedModel(path) : undefined;
    if (managed) {
      const confirmed = await relay.ui.confirm("Remove voice model", `Delete Relay’s copy of ${managed.label}?`);
      if (!confirmed || disposed) return;
      await removeVoiceModel(managed.id);
    }
    if (disposed) return;
    storage.set(
      "models",
      registeredModels().filter((item) => item !== path),
    );
    if (storage.get("preferred") === path) storage.set("preferred", null);
    relay.ui.toast(`Removed voice model: ${modelLabel(path)}`);
  }

  async function addModel(cwd: string, supplied?: string) {
    const input = supplied ?? (await relay.ui.input("Add a local speech-to-text model", "/path/to/model"));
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
    storage.set("preferred", path);
    relay.ui.toast(`Added voice model: ${modelLabel(path)}${session ? " (next activation)" : ""}`);
  }

  async function manageModels(cwd: string, threadId: string | null, nested = false): Promise<void> {
    const step = async () => {
      const models = await installedModels();
      const removable =
        !session && (models.length > 0 || registeredModels().length > 0 || (await listManagedVoiceModels()).length > 0);
      if (disposed) return false;
      const next = preferredModel(models);
      const active = session?.recognitionModel;
      const unavailable = registeredModels().filter((path) => !models.includes(path));
      const chosen = await relay.ui.select(
        "Speech-to-text models",
        [
          ...models.map((path) => ({
            value: path,
            label: `${modelLabel(path)}${path === active ? (session?.controls ? " (in use)" : " (starting)") : ""}${path === next && path !== active ? (session ? " (next start)" : " (selected)") : ""}`,
            description: path === active && next !== active ? `${path} · select to keep using on next start` : path,
          })),
          { value: "download", label: "Download models…", description: "Browse models Relay can install" },
          { value: "add", label: "Add a local model…", description: "Register an existing model directory" },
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
          ...(nested ? [{ value: "back", label: "Back to voice settings" }] : []),
        ],
        { signal: lifetime.signal },
      );
      if (!chosen || chosen === "back" || disposed) return false;
      if (chosen === "download") await downloadModels(threadId);
      else if (chosen === "add") await addModel(cwd);
      else if (chosen === "remove" && removable) await removeModel();
      else if (models.includes(chosen)) {
        storage.set("preferred", chosen);
        relay.ui.toast(`Voice model: ${modelLabel(chosen)}${session && chosen !== active ? " (next activation)" : ""}`);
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

  async function configureTranscript(nested = false): Promise<void> {
    const step = async () => {
      const settings = transcriptSettings();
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
            description: "Share duration and input level; model-specific fields when available",
          },
          {
            value: "nemotron",
            label: `Nemotron 3.5 Transcribe mode · ${settings.nemotronMode}`,
            description: "Optional speaker attribution or style cues; not available on Nemotron Speech Streaming",
          },
          ...(nested ? [{ value: "back", label: "Back to voice settings" }] : []),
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
      relay.ui.toast(`Transcript settings saved${nextActivation()}.`);
      return true;
    };
    do {
      if (!(await step())) return;
    } while (nested && !disposed);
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

  async function chooseDownloads() {
    const root = voiceModelRoot();
    const installed = new Set(await listVoiceModels(root));
    const available = voiceModelCatalog.filter(({ id }) => !installed.has(join(root, id)));
    const selected = new Set<string>();
    if (disposed) return;
    if (!available.length) {
      relay.ui.toast("All voice models are installed. Use /voice models to select one.");
      return;
    }
    while (!disposed) {
      const count = selected.size;
      const choice = await relay.ui.select(
        `Select voice models (${count} selected)`,
        [
          ...(count
            ? [
                {
                  value: startDownloads,
                  label: `Start ${count} download${count === 1 ? "" : "s"}`,
                  description: "Download the selected models",
                },
              ]
            : []),
          ...available.map(({ id, label, description }) => ({
            value: id,
            label: `[${selected.has(id) ? "x" : " "}] ${label}`,
            description,
          })),
        ],
        { signal: lifetime.signal },
      );
      if (!choice || disposed) return;
      if (choice === startDownloads && count) return available.filter(({ id }) => selected.has(id));
      if (!available.some(({ id }) => id === choice)) return;
      if (!selected.delete(choice)) selected.add(choice);
    }
  }

  async function downloadModels(threadId: string | null) {
    const selected = (await chooseDownloads()) ?? [];
    if (!selected.length || disposed) return;
    const active = new Map<string, string>();
    const failures: string[] = [];
    let next = 0;
    let finished = 0;
    let widget: RelayWidgetHandle | undefined;
    function showProgress() {
      if (disposed) return;
      const lines = [
        {
          text: `Voice models · ${finished}/${selected.length} finished${next < selected.length ? ` · ${selected.length - next} queued` : ""}`,
          bold: true,
        },
        ...Array.from(active, ([id, progress]) => ({ text: `${id}: ${progress}` })),
      ];
      // ChatRoute tracks widget entries by identity. Replace the entry so Solid repaints the snapshot.
      widget = relay.ui.setWidget(downloadProgressKey, { placement: "aboveEditor", render: () => lines });
    }

    async function downloadOne(offer: (typeof selected)[number]) {
      if (lifetime.signal.aborted) return;
      next++;
      let lastUpdate = -Infinity;
      const update = (text: string) => {
        if (!disposed && active.get(offer.id) !== text) {
          active.set(offer.id, text);
          showProgress();
        }
      };
      const onProgress = (progress: VoiceModelDownloadProgress) => {
        if (progress.phase === "downloading") {
          const now = performance.now();
          if (progress.bytes > 0 && progress.bytes < progress.totalBytes && now - lastUpdate < 200) return;
          if (progress.bytes > 0) lastUpdate = now;
          const percent = Math.floor((progress.bytes * 100) / progress.totalBytes);
          const mib = (progress.bytes / (1024 * 1024)).toFixed(1);
          update(`Downloading ${percent}% (${mib} MiB)`);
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
        await downloadVoiceModel(offer.id, lifetime.signal, undefined, undefined, onProgress);
      } catch (error) {
        if (!disposed)
          failures.push(`${offer.id}: ${terminalText(error instanceof Error ? error.message : String(error))}`);
      } finally {
        active.delete(offer.id);
        finished++;
        if (finished < selected.length) showProgress();
      }
    }

    try {
      await runEffect(
        Effect.forEach(
          selected,
          (offer) =>
            Effect.tryPromise({
              try: () => downloadOne(offer),
              catch: (cause) => new RelayError({ message: `Could not run download for ${offer.id}`, cause }),
            }),
          { concurrency: downloadConcurrency, discard: true },
        ),
      );
    } finally {
      widget?.dispose();
    }
    if (disposed) return;
    const succeeded = selected.length - failures.length;
    const result = `Voice models: ${succeeded} of ${selected.length} downloaded.${failures.length ? ` ${failures.length} failed.` : ""}`;
    const selectHint = succeeded ? " Use /voice models to select one." : "";
    const detailsInChat =
      failures.length &&
      relay.ui.addChatBlock({
        ...(threadId ? { threadId } : {}),
        blockType: "warning",
        content: [result, ...failures].join("\n"),
      });
    relay.ui.toast(
      `${result}${detailsInChat ? " See chat for details." : failures[0] ? ` ${failures[0]}` : ""}${selectHint}`,
      failures.length ? "warning" : "info",
      12_000,
    );
  }

  function ttsLabel(options: QwenVoice): string {
    return `Qwen3-TTS ${options.size.toUpperCase()} ${options.reference ? "Base" : "CustomVoice"}`;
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

  async function start(threadId: string): Promise<void> {
    if (process.platform !== "darwin" || process.arch !== "arm64") {
      relay.ui.toast("Qwen3-TTS voice requires Apple Silicon and native arm64 Relay.", "warning");
      return;
    }
    const current: VoiceSession = {
      controller: new AbortController(),
      threadId,
      reduceNoise: storage.get("reduceNoise") === true,
      muted: false,
      spokenReplies: storage.get("spokenReplies") !== false,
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
      const selected = storage.get("qwen.speaker");
      const saved = (await designedSpeakers()).find(({ id }) => id === selected);
      if (signal.aborted || disposed || session !== current) return;
      if (typeof selected === "string" && /^[0-9a-f-]{36}$/u.test(selected) && !saved) {
        relay.ui.toast("Saved voice reference is missing. Using Aiden instead.", "warning");
      }
      const tone = configuredTone();
      const micName = microphone();
      const threshold = speechThreshold();
      const bargeIn = storage.get("capture.bargeIn") !== false;

      current.recognitionModel = model;
      current.playback ??= playback(saved);
      const initialPlayback = current.playback;
      await runLocalVoice(
        {
          model,
          reduceNoise: current.reduceNoise,
          playback: current.playback,
          micName,
          threshold,
          bargeIn,
          spokenReplies: current.spokenReplies,
          transcript: transcriptSettings(),
        },
        {
          started: (controls) => {
            if (signal.aborted) return;
            current.controls = controls;
            if (current.playback && current.playback !== initialPlayback) controls.setPlayback(current.playback);
            controls.setMuted(current.muted);
            controls.setSpokenReplies(current.spokenReplies);
            showVoiceControls(current);
            relay.ui.setEditorStatus("voice", undefined);
            relay.ui.toast(
              `Voice on · ${modelLabel(model)} · mic: ${terminalText(micName ?? "system default")}`,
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
            const meter = `Mic ${level} / ${voiceLevelDb(threshold)} dBFS`;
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
                  voiceReplyReminder(tone),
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
        const saved = (await designedSpeakers()).find(({ id }) => id === storage.get("qwen.speaker"));
        if (disposed) return;
        const models = await installedModels();
        if (disposed) return;
        const configured = preferredModel(models);
        const active = session?.recognitionModel;
        const stt = active ?? configured;
        const options = session?.playback ?? playback(saved);
        const next = active && configured && active !== configured ? ` · next start: ${modelLabel(configured)}` : "";
        relay.ui.toast(
          `Voice ${session?.controls ? "on" : session ? "starting" : "off"} · noise reduction configured ${storage.get("reduceNoise") === true ? "on" : "off"} · auto-submit ${autoSubmit() ? "on" : "off"}\n` +
            `Mic: ${session?.controls ? (session.muted ? "Muted" : "Listening") : "Inactive"} · Spoken replies ${(session?.spokenReplies ?? storage.get("spokenReplies") !== false) ? "on" : "off"}\n` +
            `STT: ${stt ? modelLabel(stt) : "No model selected"}${next}\n` +
            `TTS: ${ttsLabel(options)} · ${terminalText(saved?.label ?? options.speaker ?? "Aiden")} · ${options.speed ?? 1}× · ${configuredTone().label} wording`,
          "info",
          8000,
        );
      } else if (action === "mic" && rest.length <= 1) {
        await setMicrophone(rest[0] ?? "");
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
            relay.ui.toast(`Spoken replies ${enabled ? "on" : "off"} for the next voice session`);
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
          current.spokenReplies = value ? value === "on" : !current.spokenReplies;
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
        relay.ui.toast(
          `Barge-in ${enabled ? "on: speaking interrupts a reply" : "off: Relay ignores microphone speech until the reply finishes"}.${nextActivation()}`,
          "info",
          8000,
        );
      } else if (action === "test") {
        await testPlayback(ctx.threadId);
      } else if (action === "speaker") {
        await setSpeaker(rest.join(" "));
      } else if (action === "speed" && rest.length <= 1) {
        await setSpeed(rest[0]);
      } else if (action === "synthesis" && rest.length <= 1) {
        await setSynthesis(rest[0]);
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
        const when = session
          ? session.reduceNoise === configured
            ? " for this voice session"
            : ` next session (currently ${session.reduceNoise ? "on" : "off"}; restart voice to apply)`
          : " for the next voice session";
        relay.ui.toast(
          `Mic noise reduction ${setting}${when}. ${noiseHelp} ${configured ? "Disable: /voice noise off." : "Enable: /voice noise on."}`,
          "info",
          15_000,
        );
      } else if (action === "models") {
        await changeModels(() => manageModels(ctx.cwd, ctx.threadId));
      } else if (action === "download" || action === "available") {
        await changeModels(() => downloadModels(ctx.threadId));
      } else if (action === "remove") {
        await changeModels(removeModel);
      } else if (action === "add") {
        await changeModels(() => addModel(ctx.cwd, args.trim().slice(action.length).trim() || undefined));
      } else if (action === "transcript") {
        await configureTranscript();
      } else if (action === "settings") {
        while (!disposed) {
          const selected = await relay.ui.select(
            "Voice settings",
            [
              {
                value: "models",
                label: "Speech-to-text models",
                description: "Select, download, add, or remove a model",
              },
              { value: "transcript", label: "Transcript processing" },
              { value: "synthesis", label: "Text-to-speech model" },
              { value: "speaker", label: "Speaker" },
              { value: "speed", label: "Speaking speed" },
              { value: "language", label: "Spoken language" },
              { value: "tone", label: "Reply wording" },
              { value: "delivery", label: "Vocal delivery" },
              { value: "mic", label: "Microphone" },
              { value: "sensitivity", label: "Speech detection sensitivity" },
              { value: "noise", label: "Background noise reduction" },
              { value: "barge-in", label: "Barge-in" },
              { value: "design", label: "Design a custom voice" },
              { value: "edit-speaker", label: "Edit a custom voice" },
              { value: "forget-speaker", label: "Remove a custom voice" },
              { value: "replies", label: "Spoken replies" },
              {
                value: "auto-submit",
                label: `Auto-submit transcripts · ${autoSubmit() ? "On" : "Off"}`,
                description: "Turn off to review and edit speech in the prompt before sending",
              },
              ...(session ? [{ value: "mute", label: "Microphone mute" }] : []),
              { value: "test", label: "Test the current voice" },
              { value: "status", label: "Show voice status" },
              { value: "done", label: "Done" },
            ],
            { signal: lifetime.signal },
          );
          if (disposed || !selected || selected === "done") return;
          if (selected === "auto-submit") {
            const enabled = autoSubmit();
            const value = await relay.ui.select(
              "Auto-submit transcripts",
              [
                { value: "on", label: `On · Send after a pause${enabled ? " (selected)" : ""}` },
                { value: "off", label: `Off · Add to draft${enabled ? "" : " (selected)"}` },
                { value: "back", label: "Back to voice settings" },
              ],
              { signal: lifetime.signal },
            );
            if (!disposed && (value === "on" || value === "off")) await voiceCommand.run(`auto-submit ${value}`, ctx);
          } else if (["noise", "barge-in", "replies", "mute"].includes(selected)) {
            const enabled =
              selected === "noise"
                ? storage.get("reduceNoise") === true
                : selected === "replies"
                  ? storage.get("spokenReplies") !== false
                  : selected === "mute"
                    ? session?.muted === true
                    : storage.get("capture.bargeIn") !== false;
            const value = await relay.ui.select(
              selected === "noise"
                ? "Background noise reduction"
                : selected === "replies"
                  ? "Spoken replies"
                  : selected === "mute"
                    ? "Microphone mute"
                    : "Barge-in",
              [
                {
                  value: "on",
                  label: `On${enabled ? " (selected)" : ""}`,
                  description:
                    selected === "noise"
                      ? noiseHelp
                      : selected === "barge-in"
                        ? "Speak to interrupt replies"
                        : undefined,
                },
                { value: "off", label: `Off${enabled ? "" : " (selected)"}` },
                { value: "back", label: "Back to voice settings" },
              ],
              { signal: lifetime.signal },
            );
            if (!disposed && (value === "on" || value === "off")) await voiceCommand.run(`${selected} ${value}`, ctx);
          } else if (selected === "models") await changeModels(() => manageModels(ctx.cwd, ctx.threadId, true));
          else if (selected === "transcript") await configureTranscript(true);
          else if (selected === "speaker") await setSpeaker("", true);
          else if (selected === "delivery") await setDelivery("", true);
          else if (selected === "speed") await setSpeed(undefined, true);
          else if (selected === "sensitivity") await setSensitivity(undefined, true);
          else if (selected === "tone") await setTone(undefined, true);
          else if (selected === "design" || selected === "edit-speaker")
            await createDesign(selected === "design" ? "create" : "edit", true);
          else if (selected !== "settings") await voiceCommand.run(selected, ctx);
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
