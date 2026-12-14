import {
  mergeVoiceSpeakers,
  processVoiceText,
  voiceStyleTags,
  validVoiceTurnPause,
  voiceTurnPause,
  type VoiceTranscriptSettings,
} from "../core/voice-transcript";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  findQwenPython,
  nativeVoicePlayer,
  startQwenPlayback,
  qwenModel,
  requireVoiceMediaTool,
  VoiceSetupError,
  type QwenVoice,
  type PreparedSpeech,
  type QwenSpeechProgress,
} from "./voice-qwen";
import { startLiveRecognition, type LiveRecognition } from "./voice-live-stt";
import { voiceRecognizer } from "./voice-models";

const rovoSherpa =
  "/Applications/Rovo.app/Contents/Resources/app.asar.unpacked/native/voice/runtime/bin/sherpa-onnx-offline";
const frameMs = 20;
const frameBytes = frameMs * 32; // Mono 16 kHz signed PCM.
const maxUtteranceSeconds = 12;
const maxUtteranceFrames = (maxUtteranceSeconds * 1000) / frameMs;

export const defaultVoiceThreshold = 450;

export function voiceLevelDb(rms: number): number {
  return Math.round(20 * Math.log10(Math.max(1, rms) / 32768));
}

export function voiceThresholdFromDb(value: number): number {
  return Math.round(32768 * Math.pow(10, value / 20));
}

export interface VoiceInputDevice {
  readonly index: number;
  readonly name: string;
}

export function parseVoiceInputDevices(text: string): VoiceInputDevice[] {
  const audio = text.split("AVFoundation audio devices:")[1] ?? "";
  return audio.split("\n").flatMap((line) => {
    const match = /\] \[(\d+)\] (.+)$/u.exec(line);
    return match ? [{ index: Number(match[1]), name: match[2]!.trim() }] : [];
  });
}

export async function listVoiceInputDevices(signal: AbortSignal): Promise<VoiceInputDevice[]> {
  const ffmpeg = requireVoiceMediaTool("ffmpeg");
  const child = Bun.spawn([ffmpeg, "-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], {
    stdout: "ignore",
    stderr: "pipe",
    signal,
  });
  // Listing exits nonzero by design because there is no input to open.
  const output = await new Response(child.stderr).text();
  await child.exited;
  signal.throwIfAborted();
  const devices = parseVoiceInputDevices(output);
  if (!devices.length)
    throw new Error("FFmpeg did not list any AVFoundation audio inputs. Check microphone access and FFmpeg support."); // effect-shape-allow: platform capture adapter validates device enumeration.
  return devices;
}

export class UtteranceDetector {
  #tail = Buffer.alloc(0);
  #frames: Buffer[] = [];
  #preroll: Buffer[] = [];
  #quiet = 0;
  #voiced = 0;
  #truncated = false;
  #meterFrames = 0;
  #peakRms = 0;

  constructor(
    private readonly threshold: number,
    private readonly onset: (prefix: readonly Buffer[]) => void,
    private readonly utterance: (pcm: Buffer, truncated: boolean) => void,
    private readonly meter?: (rms: number) => void,
    private readonly begin?: () => void,
    private readonly pauseFrames = voiceTurnPause.default / frameMs,
    private readonly frame?: (pcm: Buffer) => void,
  ) {}

  push(chunk: Uint8Array): void {
    const data = Buffer.concat([this.#tail, chunk]);
    let offset = 0;
    for (; offset + frameBytes <= data.length; offset += frameBytes) {
      const frame = data.subarray(offset, offset + frameBytes);
      let energy = 0;
      for (let i = 0; i < frameBytes; i += 2) energy += frame.readInt16LE(i) ** 2;
      const rms = Math.sqrt(energy / (frameBytes / 2));
      if (this.meter) {
        this.#peakRms = Math.max(this.#peakRms, rms);
        if (++this.#meterFrames >= 12) {
          this.meter(this.#peakRms);
          this.#meterFrames = 0;
          this.#peakRms = 0;
        }
      }
      const loud = rms >= this.threshold;
      if (this.#frames.length === 0) {
        if (!loud) {
          this.#preroll.push(Buffer.from(frame));
          if (this.#preroll.length > 10) this.#preroll.shift();
          continue;
        }
        this.#frames = this.#preroll;
        this.#preroll = [];
      }
      // Bound memory without splitting one uninterrupted utterance into two turns.
      if (this.#frames.length < maxUtteranceFrames) {
        const pcm = Buffer.from(frame);
        this.#frames.push(pcm);
        this.frame?.(pcm);
      } else if (loud) this.#truncated = true;
      if (loud) {
        this.#quiet = 0;
        if (++this.#voiced === 1) this.begin?.();
        if (this.#voiced === 8) this.onset(this.#frames);
      } else {
        this.#quiet++;
      }
      if (this.#quiet >= this.pauseFrames) this.flush();
    }
    this.#tail = Buffer.from(data.subarray(offset));
  }

  reset(): void {
    this.#tail = Buffer.alloc(0);
    this.#preroll = [];
    this.#frames = [];
    this.#quiet = 0;
    this.#voiced = 0;
    this.#meterFrames = 0;
    this.#peakRms = 0;
    this.#truncated = false;
  }

  flush(): void {
    const frames = this.#frames;
    const truncated = this.#truncated;
    const enoughSpeech = this.#voiced >= 8;
    this.#frames = [];
    this.#quiet = 0;
    this.#voiced = 0;
    this.#truncated = false;
    if (enoughSpeech) this.utterance(Buffer.concat(frames), truncated);
  }
}

export interface VoiceReplyStream {
  push(text: string): void;
  discard(): void;
}

/** Take completed sentences, preserving unfinished text for the next update. */
export function voiceSentenceBoundary(text: string): number {
  let boundary = 0;
  for (const match of text.matchAll(/[.!?。！？]+["'”’)]*(?=\s|$)|\n{2,}/gu)) {
    boundary = match.index + match[0].length;
  }
  return boundary;
}

type RecognizedSpeech = { readonly text: string; readonly cues?: string };

interface TurnIO {
  transcribe(
    pcm: Buffer,
    signal: AbortSignal,
    dictation?: boolean,
    liveText?: string,
  ): Promise<string | RecognizedSpeech>;
  prompt(
    text: string,
    output: VoiceReplyStream,
    cutoff: string | undefined,
    onDispatch: () => void,
    cues?: string,
  ): Promise<string>;
  cancel(): Promise<void>;
  speak(text: string, signal: AbortSignal, clip?: PreparedSpeech): Promise<boolean | void>;
  prepare?(text: string, signal: AbortSignal): Promise<PreparedSpeech | undefined>;
  silence(): boolean;
  log(text: string): void;
  stage?(stage: "listening" | "detected" | "recognizing" | "waiting"): void;
  replyInterrupted?(): void;
  hasTypedTurn?(): boolean;
  playbackError?(error: unknown): void;
}

type FollowReply = (output: VoiceReplyStream) => Promise<string>;

type FinishedLiveRecognition = { result: Promise<string | undefined>; cancel(): void };

type VoiceWork = { revision: number } & (
  | { pcm: Buffer; micRevision: number; valid?: () => boolean; live?: FinishedLiveRecognition }
  | { follow: FollowReply }
);

export interface VoiceControls {
  setMuted(muted: boolean): void;
  setSpokenReplies(enabled: boolean): void;
  followReply(follow: FollowReply): void;
  setPlayback(options: QwenVoice): void;
  setPreviewing(active: boolean): Promise<void>;
}

export class VoiceTurns {
  #revision = 0;
  #active = false;
  #cancel: Promise<void> = Promise.resolve();
  #work: Promise<void> = Promise.resolve();
  #pendingMic: VoiceWork | undefined;
  #followed: VoiceWork[] = [];
  #muted = false;
  #micRevision = 0;
  #spokenReplies = true;
  #speech = new AbortController();
  #running = false;
  #reply?: { heard: string; interrupted: boolean; dispatched: boolean };
  #cutoff?: string;
  #recognition?: AbortController;

  constructor(
    private readonly io: TurnIO,
    private readonly bargeIn = true,
  ) {}

  onset(): boolean {
    if (this.#muted) return false;
    const hasActiveTurn = this.#active || this.io.hasTypedTurn?.() === true;
    if (!this.bargeIn && (hasActiveTurn || this.#reply)) return false;
    this.#revision++;
    this.#pendingMic = undefined;
    this.#followed = [];
    this.#recognition?.abort();
    if (this.#reply?.dispatched && !this.#reply.interrupted) {
      this.#reply.interrupted = true;
      this.#cutoff = this.#reply.heard;
      this.io.replyInterrupted?.();
    }
    const interrupted = this.io.silence();
    this.#resetSpeech();
    if (interrupted) this.io.log("[interrupted playback]");
    this.io.stage?.("detected");
    if (hasActiveTurn) {
      this.#active = false;
      this.io.log("[cancelling agent turn]");
      this.#cancel = this.io.cancel().catch((error: unknown) => this.io.log(`Cancel: ${error}`));
    }
    return true;
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
    if (!muted) return;
    this.#micRevision++;
    this.#pendingMic = undefined;
    if (!this.#reply) this.io.stage?.("listening");
    this.#recognition?.abort();
  }

  setSpokenReplies(enabled: boolean): void {
    if (this.#spokenReplies === enabled) return;
    this.#spokenReplies = enabled;
    if (!enabled) {
      const interrupted = this.io.silence();
      this.#resetSpeech();
      if (interrupted) this.io.stage?.(this.#active ? "waiting" : "listening");
    }
  }

  #resetSpeech(): void {
    this.#speech.abort();
    this.#speech = new AbortController();
  }

  followReply(follow: FollowReply): void {
    this.#recognition?.abort();
    this.#enqueue({ follow, revision: this.#revision });
  }

  enqueue(pcm: Buffer, valid?: () => boolean, live?: FinishedLiveRecognition): void {
    if (!this.#muted) this.#enqueue({ pcm, revision: this.#revision, micRevision: this.#micRevision, valid, live });
  }

  #enqueue(work: VoiceWork): void {
    if ("follow" in work) this.#followed.push(work);
    else this.#pendingMic = work;
    if (this.#running) return;
    this.#running = true;
    this.#work = this.#process();
  }

  async #process(): Promise<void> {
    try {
      for (;;) {
        const followed = this.#followed.shift();
        const work = followed ?? this.#pendingMic;
        if (!work) break;
        if (!followed) this.#pendingMic = undefined;
        const { revision } = work;
        try {
          await this.#cancel;
          if (revision !== this.#revision) continue;
          let text: string | undefined;
          let cues: string | undefined;
          if ("pcm" in work) {
            if (this.#muted || work.micRevision !== this.#micRevision || work.valid?.() === false) continue;
            const recognition = new AbortController();
            this.#recognition = recognition;
            try {
              this.io.stage?.("recognizing");
              let liveText: string | undefined;
              if (work.live) {
                const interrupt = work.live.cancel;
                recognition.signal.addEventListener("abort", interrupt, { once: true });
                try {
                  liveText = await work.live.result;
                } finally {
                  recognition.signal.removeEventListener("abort", interrupt);
                }
                if (recognition.signal.aborted || work.valid?.() === false) {
                  this.io.stage?.("listening");
                  continue;
                }
              }
              const recognized = await this.io.transcribe(work.pcm, recognition.signal, false, liveText);
              text = typeof recognized === "string" ? recognized : recognized.text;
              cues = typeof recognized === "string" ? undefined : recognized.cues;
            } catch (error) {
              if (!recognition.signal.aborted) throw error; // effect-shape-allow: surface unexpected recognition failures.
            } finally {
              this.#recognition = undefined;
            }
            if (revision !== this.#revision) continue;
            if (recognition.signal.aborted || work.valid?.() === false || !text) {
              this.io.stage?.("listening");
              continue;
            }
          }
          this.io.stage?.("waiting");
          if (text !== undefined) this.io.log(`You: ${text}`);
          const replyState = { heard: "", interrupted: false, dispatched: false };
          this.#reply = replyState;
          const cutoff = this.#cutoff;
          const onDispatch = () => {
            if (revision !== this.#revision || replyState.dispatched) return;
            replyState.dispatched = true;
            this.#cutoff = undefined;
          };
          let playback = Promise.resolve();
          let beforePreviousPlayback = playback;
          let previousPreparation: Promise<unknown> = playback;
          let discarded = false;
          const output: VoiceReplyStream = {
            push: (chunk) => {
              const reply = chunk.trim();
              if (!reply || discarded || revision !== this.#revision) return;
              onDispatch();
              if (!this.#spokenReplies) return;
              const speech = this.#speech.signal;
              const current = () => !discarded && !speech.aborted && revision === this.#revision;
              const sentences = reply.split(/(?<=[.!?。！？])\s+|\n{2,}/u).filter(Boolean);
              for (const sentence of sentences) {
                const priorPreparation = previousPreparation;
                // Generate serially, with at most one sentence prepared ahead of the player.
                const preparation = beforePreviousPlayback
                  .then(async () => {
                    await priorPreparation;
                    return current() ? this.io.prepare?.(sentence, speech) : undefined;
                  })
                  .then(
                    (clip) => ({ ok: true as const, clip }),
                    (error: unknown) => ({ ok: false as const, error }),
                  );
                previousPreparation = preparation;
                beforePreviousPlayback = playback;
                playback = playback
                  .then(async () => {
                    const result = await preparation;
                    const clip = result.ok ? result.clip : undefined;
                    try {
                      if (!current()) return;
                      if (!result.ok) throw result.error; // effect-shape-allow: report a preparation failure in playback order.
                      this.io.log(`Relay: ${sentence}`);
                      const completed = await this.io.speak(sentence, speech, clip);
                      if (current()) this.io.stage?.(this.#active ? "waiting" : "listening");
                      if (completed !== false && current()) {
                        replyState.heard = `${replyState.heard} ${terminalText(sentence)}`.trim().slice(-1200);
                      }
                    } finally {
                      await clip?.dispose();
                    }
                  })
                  .catch((error: unknown) => {
                    if (!current()) return;
                    output.discard();
                    this.io.stage?.(this.#active ? "waiting" : "listening");
                    if (this.io.playbackError) this.io.playbackError(error);
                    else this.io.log(`Voice turn: ${error}`);
                  });
              }
            },
            discard: () => {
              discarded = true;
              if (revision !== this.#revision) return;
              this.io.silence();
              this.#resetSpeech();
            },
          };
          this.#active = true;
          try {
            if ("follow" in work) {
              replyState.dispatched = true;
              output.push(await work.follow(output));
            } else if (text !== undefined) output.push(await this.io.prompt(text, output, cutoff, onDispatch, cues));
          } catch (error) {
            output.discard();
            this.io.log(`Voice turn: ${error}`);
          } finally {
            this.#active = false;
            await this.#cancel;
            await playback;
            if (revision === this.#revision) this.io.stage?.("listening");
            this.#reply = undefined;
          }
        } catch (error) {
          if (revision === this.#revision) {
            this.io.log(`Voice turn: ${error}`);
            this.io.stage?.("listening");
          }
        }
      }
    } finally {
      this.#running = false;
    }
  }

  drain(): Promise<void> {
    return this.#work;
  }
}

export type VoiceCaptureTarget = { readonly key: string } & (
  | { readonly kind: "chat" | "blocked" }
  | { readonly kind: "dictation" | "draft"; readonly signal?: AbortSignal; insert(text: string): boolean }
);

const chatCaptureTarget: VoiceCaptureTarget = { kind: "chat", key: "chat" };

/** Latch the destination at the first voiced frame so a dialog transition cannot leak speech to chat. */
export function createVoiceCapture(options: {
  threshold: number;
  pauseMs?: number;
  turns: VoiceTurns;
  target?: () => VoiceCaptureTarget;
  transcribe: TurnIO["transcribe"];
  meter?: (rms: number) => void;
  live?: (partial: (text: string) => void) => LiveRecognition | undefined;
  preview?: (text?: string) => void;
  onTruncated?: () => void;
  onError(error: unknown): void;
}) {
  const current = options.target ?? (() => chatCaptureTarget);
  let observed = current();
  let targetVersion = 0;
  let destination = observed;
  let destinationVersion = targetVersion;
  let accepted = false;
  let invalidated = false;
  let dictation = Promise.resolve();
  let recognition = new AbortController();
  const sameTarget = (left: VoiceCaptureTarget, right: VoiceCaptureTarget) =>
    left.kind === right.kind && left.key === right.key;
  const matches = (target: VoiceCaptureTarget) => sameTarget(target, current());
  let live: LiveRecognition | undefined;
  let feeding = false;
  let previewVisible = false;
  let previewTarget: VoiceCaptureTarget | undefined;
  const clearPreview = () => {
    if (!previewVisible) return;
    previewVisible = false;
    options.preview?.();
  };
  const cancelLive = () => {
    live?.cancel();
    live = undefined;
    feeding = false;
    previewTarget = undefined;
    clearPreview();
  };
  const detector = new UtteranceDetector(
    options.threshold,
    (prefix) => {
      accepted =
        !invalidated &&
        matches(destination) &&
        (destination.kind === "dictation" ||
          destination.kind === "draft" ||
          (destination.kind === "chat" && options.turns.onset()));
      if (accepted && (destination.kind === "chat" || destination.kind === "draft") && options.live) {
        cancelLive();
        const target = destination;
        previewTarget = target;
        const version = destinationVersion;
        const stream = options.live((text) => {
          if (version !== targetVersion || !matches(target)) return;
          previewVisible = true;
          options.preview?.(text);
        });
        live = stream;
        feeding = Boolean(stream);
        if (stream) {
          void stream.result.then(() => {
            if (live === stream) clearPreview();
          });
          for (const frame of prefix) stream.feed(frame);
        }
      }
    },
    (pcm, truncated) => {
      const target = destination;
      if (!accepted || invalidated || !matches(target)) return;
      if (truncated) options.onTruncated?.();
      const version = destinationVersion;
      const valid = () => version === targetVersion && matches(target);
      const active = feeding ? live : undefined;
      feeding = false;
      active?.finish();
      if (target.kind === "chat") {
        options.turns.enqueue(pcm, valid, active && { cancel: () => active.cancel(), result: active.result });
      } else if (target.kind === "dictation" || target.kind === "draft") {
        const signal = target.signal ? AbortSignal.any([recognition.signal, target.signal]) : recognition.signal; // effect-shape-allow: cancel recognition when either capture or the field closes.
        dictation = dictation
          .then(async () => {
            if (signal.aborted || !valid()) return;
            const liveText = active ? await active.result : undefined;
            if (signal.aborted || !valid()) return;
            const result = await options.transcribe(pcm, signal, target.kind === "dictation", liveText);
            const text = typeof result === "string" ? result : result.text;
            if (!signal.aborted && valid() && text) target.insert(text);
          })
          .catch((error: unknown) => {
            if (!signal.aborted && valid()) options.onError(error);
          });
      }
    },
    options.meter,
    () => {
      destination = current();
      destinationVersion = targetVersion;
      accepted = false;
      invalidated = false;
    },
    validVoiceTurnPause(options.pauseMs) ? Math.ceil(options.pauseMs / frameMs) : undefined,
    (frame) => {
      if (feeding) live?.feed(frame);
    },
  );
  return {
    push(pcm: Uint8Array) {
      const next = current();
      if (!sameTarget(next, observed)) {
        observed = next;
        targetVersion++;
      }
      if (!sameTarget(next, destination)) invalidated = true;
      if (previewTarget && !sameTarget(next, previewTarget)) cancelLive();
      detector.push(pcm);
    },
    flush: () => detector.flush(),
    drain: () => dictation,
    reset() {
      detector.reset();
      targetVersion++;
      cancelLive();
      accepted = false;
      recognition.abort();
      recognition = new AbortController();
    },
  };
}

function wav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function terminalText(text: string): string {
  return Array.from(text, (character) => {
    const code = character.charCodeAt(0);
    return code === 10 || (code >= 32 && (code < 127 || code > 159)) ? character : "";
  }).join("");
}

export interface LocalVoiceOptions {
  readonly model: string;
  readonly sherpa?: string;
  readonly mic?: string;
  readonly micName?: string;
  readonly input?: string;
  readonly threshold?: number;
  readonly reduceNoise?: boolean;
  readonly bargeIn?: boolean;
  readonly spokenReplies?: boolean;
  readonly playback: QwenVoice;
  readonly transcript?: VoiceTranscriptSettings;
}

const mlxTranscription = `
import contextlib, json, sys
with contextlib.redirect_stdout(sys.stderr):
    from mlx_audio.stt import load
    model = load(sys.argv[1], strict=True)
    mode = sys.argv[3]
    options = {"task": mode} if mode != "plain" else {}
    result = model.generate(sys.argv[2], max_tokens=512, **options)
    segments = getattr(result, "segments", None) if mode == "saa" else None
print(json.dumps({"text": result.text, "segments": segments}))
`;

export async function runLocalVoice(
  options: LocalVoiceOptions,
  io: Pick<TurnIO, "log" | "stage" | "playbackError" | "replyInterrupted"> & {
    progress?: (event: QwenSpeechProgress) => void;
    preload?: (event?: QwenSpeechProgress, error?: unknown) => void;
    inputLevel?: (rms: number) => void;
    hasTypedTurn?: () => boolean;
    captureTarget?: () => VoiceCaptureTarget;
    transcriptPreview?: (text?: string) => void;
    started?: (controls: VoiceControls) => void;
    prompt(
      text: string,
      output: VoiceReplyStream,
      signal: AbortSignal,
      cutoff: string | undefined,
      onDispatch: () => void,
      cues?: string,
    ): Promise<string>;
    cancel(signal: AbortSignal): Promise<void>;
  },
  signal: AbortSignal,
): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Local voice requires macOS."); // effect-shape-allow: platform adapter reports unsupported audio capture to its Promise caller.
  const recognizer = await voiceRecognizer(options.model);
  if (!recognizer) throw new Error("The voice model is missing required files."); // effect-shape-allow: platform adapter validates model files before spawning.
  const selected = recognizer;
  const sherpa = options.sherpa ?? Bun.which("sherpa-onnx-offline") ?? rovoSherpa;
  if (selected.backend === "sherpa" && !Bun.which(sherpa))
    // effect-shape-allow: platform adapter reports missing recognizer dependencies.
    throw new VoiceSetupError(
      "Sherpa speech recognition was not found.",
      "Install Rovo.app or put sherpa-onnx-offline on PATH, then retry.",
      "https://k2-fsa.github.io/sherpa/onnx/install/index.html",
      "Copy install link",
    );
  const ffmpeg = requireVoiceMediaTool("ffmpeg");
  const player = nativeVoicePlayer;
  const python = await findQwenPython(signal);
  let micIndex: number | undefined;
  if (!options.input && options.micName) {
    micIndex = (await listVoiceInputDevices(signal)).find(({ name }) => name === options.micName)?.index;
    if (micIndex === undefined)
      throw new Error(`Microphone ${terminalText(options.micName)} is unavailable. Select an input with /voice mic.`); // effect-shape-allow: do not silently capture from the wrong input.
  }
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "relay-voice-"));
  const controller = new AbortController();
  signal = AbortSignal.any([signal, controller.signal]); // effect-shape-allow: AbortSignal.any composes caller and platform subprocess lifetimes.
  let turns: VoiceTurns | undefined;
  let capture: ReturnType<typeof Bun.spawn> | undefined;
  let routedCapture: ReturnType<typeof createVoiceCapture> | undefined;
  let liveSTT: ReturnType<typeof startLiveRecognition> | undefined;
  let speech: { worker: ReturnType<typeof startQwenPlayback>; key: string; controller: AbortController } | undefined;
  try {
    let settings = options.playback;
    let playback: AbortController | undefined;
    let playbackFinished: Promise<void> | undefined;
    let generating: QwenSpeechProgress | undefined;
    let replies = options.spokenReplies !== false;
    let previewing = false;
    const keyFor = (value: QwenVoice) => qwenModel(value.size, value.reference ? "Base" : "CustomVoice");
    const warmSpeech = (value: QwenVoice) => {
      if (speech) return speech.worker;
      const owner = new AbortController();
      const workerSignal = AbortSignal.any([signal, owner.signal]); // effect-shape-allow: replace only the synthesis worker without restarting capture.
      const worker = startQwenPlayback(value, python, player, workerSignal, io.preload);
      speech = { worker, key: keyFor(value), controller: owner };
      return worker;
    };
    if (replies) warmSpeech(settings);
    const log = io.log;
    let utteranceId = 0;
    let recognitionFailure: { error: unknown } | undefined;
    async function transcribe(
      pcm: Buffer,
      recognition: AbortSignal,
      dictation = false,
      liveText?: string,
    ): Promise<RecognizedSpeech> {
      const transcript = options.transcript ?? {};
      const mode =
        !dictation && selected.backend === "mlx" && selected.modelType === "nemotron_transcribe"
          ? transcript.nemotronMode === "speakers"
            ? "saa"
            : transcript.nemotronMode === "style"
              ? "rich"
              : "plain"
          : "plain";
      const recognitionSignal = AbortSignal.any([signal, recognition]); // effect-shape-allow: compose capture and recognition cancellation.
      recognitionSignal.throwIfAborted();
      function processResult(result: { text: string; segments?: unknown; ys_log_probs?: unknown }): RecognizedSpeech {
        let text = result.text;
        let tags: readonly string[] = [];
        if (mode === "rich") ({ text, tags } = voiceStyleTags(text));
        const speakers = mode === "saa" && /^\s*<spk:[0-7]>/u.test(text) ? mergeVoiceSpeakers(result.segments) : [];
        if (mode === "saa") text = text.replace(/<spk:[0-7]>/gu, " ");
        const words = (value: string) => value.trim().replace(/\s+/gu, " ");
        const complete = speakers.length > 0 && words(speakers.map((part) => part.text).join(" ")) === words(text);
        text = complete
          ? speakers
              .flatMap((part) => {
                const cleaned = processVoiceText(part.text, transcript);
                return cleaned ? [`Speaker ${part.speaker + 1}: ${cleaned}`] : [];
              })
              .join("\n")
          : processVoiceText(text, transcript, dictation);
        let cues: string | undefined;
        if (text && transcript.sendCues && !dictation) {
          let energy = 0;
          for (let i = 0; i + 1 < pcm.length; i += 2) energy += pcm.readInt16LE(i) ** 2;
          const measured = `Captured clip: ${(pcm.length / 32000).toFixed(1)} seconds; RMS ${voiceLevelDb(Math.sqrt(energy / (pcm.length / 2)))} dBFS.`;
          const scores: unknown[] =
            selected.backend === "sherpa" && Array.isArray(result.ys_log_probs) ? result.ys_log_probs : [];
          const finite = scores.filter(
            (value): value is number => typeof value === "number" && Number.isFinite(value) && value <= 0,
          );
          const score =
            finite.length && finite.length === scores.length
              ? ` Recognizer mean token log score: ${(finite.reduce((sum, value) => sum + value, 0) / finite.length).toFixed(2)} (not calibrated confidence).`
              : "";
          cues = `${measured}${score}${tags.length ? ` Nemotron reported style/event tags: ${tags.join(", ")}.` : ""}`;
        }
        return { text, cues };
      }
      if (liveText !== undefined) return processResult({ text: liveText });
      const path = join(dir, `utterance-${++utteranceId}.wav`);
      try {
        await Bun.write(path, wav(pcm));
        recognitionSignal.throwIfAborted();
        const stt = Bun.spawn(
          selected.backend === "mlx"
            ? [python, "-I", "-c", mlxTranscription, selected.directory, path, mode]
            : [sherpa, "--num-threads=2", ...selected.args, path],
          { stdout: "pipe", stderr: "pipe", signal: recognitionSignal },
        );
        const [output, diagnostic, code] = await Promise.all([
          new Response(stt.stdout).text(),
          new Response(stt.stderr).text(),
          stt.exited,
        ]);
        recognitionSignal.throwIfAborted();
        if (code !== 0) {
          const detail = terminalText(diagnostic.trim().split("\n").at(-1) ?? "").slice(-400);
          const message = `Local ${selected.backend === "mlx" ? "MLX" : "Sherpa"} recognition failed (exit ${code}). ${detail}`;
          throw new Error(message); // effect-shape-allow: platform subprocess adapter reports decoder failure.
        }
        for (const line of output.split("\n")) {
          if (!line.trimStart().startsWith("{")) continue;
          const result: { text?: unknown; segments?: unknown; ys_log_probs?: unknown } = JSON.parse(line);
          if (typeof result.text !== "string") continue;
          return processResult({ ...result, text: result.text });
        }
        return { text: "" };
      } catch (error) {
        if (options.input && !recognitionSignal.aborted) recognitionFailure ??= { error };
        throw error; // effect-shape-allow: keep microphone errors recoverable and report file-mode failures after draining.
      } finally {
        await rm(path, { force: true });
      }
    }
    const voiceTurns = new VoiceTurns(
      {
        log,
        stage: (stage) => {
          if (!playback && generating && (stage === "waiting" || stage === "listening")) io.progress?.(generating);
          else io.stage?.(stage);
        },
        playbackError: io.playbackError,
        replyInterrupted: io.replyInterrupted,
        hasTypedTurn: io.hasTypedTurn,
        transcribe,
        prompt: (text, output, cutoff, onDispatch, cues) => io.prompt(text, output, signal, cutoff, onDispatch, cues),
        cancel: () => io.cancel(signal),
        async prepare(text, reply) {
          const spoken = terminalText(text);
          if (!spoken) return undefined;
          const selected = settings;
          const prepareSignal = AbortSignal.any([signal, reply]); // effect-shape-allow: session and barge-in both cancel synthesis.
          prepareSignal.throwIfAborted();
          if (speech && speech.key !== keyFor(selected)) {
            speech.controller.abort();
            await speech.worker.waitForExit();
            speech = undefined;
            io.preload?.();
          }
          prepareSignal.throwIfAborted();
          try {
            return await warmSpeech(selected).prepare(
              spoken,
              prepareSignal,
              (event) => {
                if (event.phase === "generating") generating = event;
                if (event.phase !== "generating" || !playback) io.progress?.(event);
              },
              selected,
            );
          } finally {
            generating = undefined;
          }
        },
        async speak(_text, reply, clip) {
          if (!clip) return false;
          const current = new AbortController();
          playback = current;
          const finished = Promise.withResolvers<void>();
          playbackFinished = finished.promise;
          const playbackSignal = AbortSignal.any([signal, reply, current.signal]); // effect-shape-allow: session, reply and preview all cancel native playback.
          try {
            await clip.play(playbackSignal);
            return !playbackSignal.aborted;
          } catch (error) {
            if (!playbackSignal.aborted) throw error; // effect-shape-allow: distinguish playback failures from interruption.
            return false;
          } finally {
            if (playback === current) {
              playback = undefined;
              playbackFinished = undefined;
            }
            finished.resolve();
          }
        },
        silence() {
          if (!playback || playback.signal.aborted) return false;
          playback.abort();
          generating = undefined;
          return true;
        },
      },
      options.bargeIn,
    );
    voiceTurns.setSpokenReplies(options.spokenReplies !== false);
    turns = voiceTurns;
    if (
      io.transcriptPreview &&
      selected.backend === "mlx" &&
      (selected.modelType === "nemotron_asr" || selected.modelType === "voxtral_realtime")
    ) {
      liveSTT = startLiveRecognition(python, selected.directory, signal);
    }
    const detector = createVoiceCapture({
      pauseMs: options.transcript?.pauseMs,
      threshold: options.threshold ?? defaultVoiceThreshold,
      turns: voiceTurns,
      target: io.captureTarget,
      live: liveSTT?.begin,
      preview: io.transcriptPreview,
      onTruncated: () =>
        io.log(
          `Voice turn: speech exceeded the ${maxUtteranceSeconds}-second capture limit. Only the beginning was transcribed; use shorter phrases.`,
        ),
      transcribe,
      meter: io.inputLevel,
      onError: (error) => io.log(`Voice dictation: ${error}`),
    });
    routedCapture = detector;
    const input = options.input
      ? ["-re", "-i", resolve(options.input)]
      : micIndex === undefined
        ? ["-f", "avfoundation", "-i", `:${options.mic ?? "default"}`]
        : ["-f", "avfoundation", "-audio_device_index", String(micIndex), "-i", ":none"];
    const stream = Bun.spawn(
      [
        ffmpeg,
        "-nostdin",
        "-loglevel",
        "error",
        ...input,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        ...(options.reduceNoise ? ["-af", "afftdn"] : []),
        "-f",
        "s16le",
        "pipe:1",
      ],
      { stdout: "pipe", stderr: "pipe", signal },
    );
    capture = stream;
    const stderr = (async () => {
      const decoder = new TextDecoder();
      let tail = "";
      for await (const chunk of stream.stderr) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-1024);
      return `${tail}${decoder.decode()}`.trim();
    })();
    let started = false;
    let muted = false;
    const controls: VoiceControls = {
      setMuted(value) {
        if (muted === value) return;
        muted = value;
        detector.reset();
        voiceTurns.setMuted(value || previewing);
      },
      setSpokenReplies(enabled) {
        replies = enabled;
        if (enabled && !signal.aborted) warmSpeech(settings);
        voiceTurns.setSpokenReplies(enabled && !previewing);
      },
      setPlayback(value) {
        settings = value;
      },
      async setPreviewing(active) {
        if (previewing !== active) {
          previewing = active;
          detector.reset();
          voiceTurns.setMuted(muted || active);
          voiceTurns.setSpokenReplies(replies && !active);
        }
        if (active) await playbackFinished;
      },
      followReply: (follow) =>
        voiceTurns.followReply(async (output) => {
          if (signal.aborted) return "";
          const stopped = Promise.withResolvers<string>();
          const onAbort = () => {
            output.discard();
            stopped.resolve("");
          };
          signal.addEventListener("abort", onAbort, { once: true });
          try {
            return await Promise.race([follow(output), stopped.promise]); // effect-shape-allow: stop following a typed turn when OS capture closes.
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        }),
    };
    for await (const chunk of stream.stdout) {
      if (!started && chunk.byteLength > 0) {
        started = true;
        io.started?.(controls);
      }
      if (!muted && !previewing) detector.push(chunk);
    }
    const code = await capture.exited;
    const diagnostic = await stderr;
    if (!signal.aborted) {
      if (code !== 0) {
        const hint = options.reduceNoise ? " Check that FFmpeg supports afftdn, or turn noise reduction off." : "";
        const detail = diagnostic ? ` ${terminalText(diagnostic)}` : "";
        throw new Error(`Audio capture exited ${code}.${detail}${hint}`); // effect-shape-allow: platform subprocess adapter reports unexpected capture exit.
      }
      if (!options.input) throw new Error("The microphone stopped sending audio."); // effect-shape-allow: unexpected capture closure must cancel local followers.
      detector.flush();
    }
    await Promise.all([turns.drain(), detector.drain()]);
    if (recognitionFailure) throw recognitionFailure.error; // effect-shape-allow: file-mode callers must receive recognition errors.
  } finally {
    controller.abort();
    routedCapture?.reset();
    await Promise.all([
      turns?.drain(),
      routedCapture?.drain(),
      capture?.exited,
      speech?.worker.waitForExit(),
      liveSTT?.exited,
    ]);
    await rm(dir, { recursive: true, force: true });
  }
}
