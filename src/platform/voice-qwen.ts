import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";

export const qwenSizes = ["0.6b", "1.7b"] as const;
export type QwenSize = (typeof qwenSizes)[number];
export const qwenLanguages = [
  "auto",
  "chinese",
  "english",
  "german",
  "italian",
  "portuguese",
  "spanish",
  "japanese",
  "korean",
  "french",
  "russian",
] as const;
export type QwenLanguage = (typeof qwenLanguages)[number];
export const qwenSpeakers = [
  { id: "aiden", label: "Aiden", language: "english", description: "Bright American voice" },
  { id: "ryan", label: "Ryan", language: "english", description: "Rhythmic male voice" },
  { id: "vivian", label: "Vivian", language: "chinese", description: "Bright, slightly edgy voice" },
  { id: "serena", label: "Serena", language: "chinese", description: "Warm, gentle voice" },
  { id: "uncle_fu", label: "Uncle Fu", language: "chinese", description: "Low, mellow voice" },
  { id: "dylan", label: "Dylan", language: "chinese", description: "Beijing dialect" },
  { id: "eric", label: "Eric", language: "chinese", description: "Sichuan dialect" },
  { id: "ono_anna", label: "Ono Anna", language: "japanese", description: "Light, playful voice" },
  { id: "sohee", label: "Sohee", language: "korean", description: "Warm, expressive voice" },
] as const;
const legacyDesignSample =
  "Welcome! Take a moment to settle in. I can explain what changed, walk through the details, or help you decide what to do next.";
export const designSample = "One has a moral responsibility to disobey unjust laws -- Martin Luther King Jr";
export interface QwenVoice {
  readonly size: QwenSize;
  readonly speaker?: string;
  readonly language?: QwenLanguage;
  readonly speed?: number;
  readonly delivery?: string;
  readonly reference?: string;
  readonly referenceText?: string;
}

export function parseQwenSpeed(input: string): number | undefined {
  if (!/^\d+(?:\.\d+)?$/.test(input)) return;
  const value = Number(input);
  if (value >= 0.5 && value <= 2) return value;
}

export function qwenModel(size: QwenSize, kind: "CustomVoice" | "Base" | "VoiceDesign") {
  return `mlx-community/Qwen3-TTS-12Hz-${kind === "VoiceDesign" ? "1.7B" : size.toUpperCase()}-${kind}-8bit`;
}

const installMLX = "uv tool install --with 'mlx-audio==0.6.7' mlx-lm";

export class VoiceSetupError extends Error {
  constructor(
    readonly summary: string,
    readonly instructions: string,
    readonly copyText: string,
    readonly copyLabel = "Copy command",
  ) {
    super(`${summary} ${instructions} ${copyText}`);
    this.name = "VoiceSetupError";
  }
}

export const nativeVoicePlayer = "/usr/bin/afplay";

export function requireVoiceMediaTool(tool: "ffmpeg"): string {
  const path = Bun.which(tool);
  if (!path)
    // effect-shape-allow: platform adapter reports a missing executable.
    throw new VoiceSetupError(
      `${tool} was not found on PATH.`,
      "Install FFmpeg with AVFoundation support, then retry.",
      "brew install ffmpeg",
    );
  return path;
}

export async function copyVoiceSetupText(text: string, signal: AbortSignal): Promise<boolean> {
  const copy = Bun.spawn(["/usr/bin/pbcopy"], { stdin: new Blob([text]), stdout: "ignore", stderr: "ignore", signal });
  return (await copy.exited) === 0;
}

export async function findQwenPython(signal: AbortSignal): Promise<string> {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Qwen3-TTS MLX requires Apple Silicon and a native arm64 Relay process."); // effect-shape-allow: validate local runtime architecture.
  }
  const uv = Bun.which("uv");
  if (!uv)
    // effect-shape-allow: report missing executable.
    throw new VoiceSetupError(
      "uv was not found on PATH.",
      "Install uv first (https://docs.astral.sh/uv/), then install the speech runtime:",
      `brew install uv && ${installMLX}`,
    );
  const child = Bun.spawn([uv, "tool", "dir"], { stdout: "pipe", stderr: "ignore", signal });
  const directory = (await new Response(child.stdout).text()).trim();
  if ((await child.exited) !== 0 || !directory)
    // effect-shape-allow: report unsuccessful tool lookup.
    throw new VoiceSetupError(
      "Could not locate uv’s tool environment.",
      "Check that `uv tool dir` works, then install the speech runtime:",
      installMLX,
    );
  const python = join(directory, "mlx-lm", "bin", "python");
  if (!Bun.which(python))
    // effect-shape-allow: report missing Python environment.
    throw new VoiceSetupError(
      "The Qwen3-TTS tool environment is missing.",
      "Install MLX Audio into the mlx-lm tool environment:",
      installMLX,
    );
  const check = spawn(python, ["-I", "-c", "from mlx_audio.tts import load"], {
    stdio: ["ignore", "ignore", "pipe"],
    signal,
  });
  const stderr = stderrTail(check);
  try {
    await waitForProcess(check, "Could not import MLX Audio", undefined, stderr);
  } catch (error) {
    signal.throwIfAborted();
    const diagnostic = error instanceof Error ? error.message : String(error);
    // effect-shape-allow: report native import failures and installation hint.
    throw new VoiceSetupError(diagnostic, "Reinstall mlx-lm with MLX Audio included:", `${installMLX} --reinstall`);
  }
  return python;
}

export function qwenRequest(text: string, options: QwenVoice) {
  return {
    text,
    stream: true,
    streaming_interval: 0.4,
    lang_code: options.language ?? "auto",
    ...(options.reference
      ? { ref_audio: options.reference, ref_text: options.referenceText ?? legacyDesignSample }
      : {
          voice: options.speaker ?? "aiden",
          ...(options.size === "1.7b" && options.delivery ? { instruct: options.delivery } : {}),
        }),
  };
}

export type QwenSpeechPhase = "checking" | "downloading" | "loading" | "generating" | "playing";
export interface QwenSpeechProgress {
  readonly phase: QwenSpeechPhase;
  readonly model: string;
}

export function speechProgressLabel({ phase, model }: QwenSpeechProgress): string {
  const name =
    model
      .split("/")
      .at(-1)
      ?.replace("Qwen3-TTS-12Hz-", "Qwen ")
      .replace(/-8bit$/u, "") ?? model;
  switch (phase) {
    case "checking":
      return `Checking ${name} cache`;
    case "downloading":
      return `Downloading ${name} · first use may take a while`;
    case "loading":
      return `Loading ${name}`;
    case "generating":
      return "Generating speech";
    case "playing":
      return "Playing speech";
  }
}

// One-shot requests use a file argument; the session worker uses newline-delimited JSON.
const synthesis = `
import contextlib, json, sys, wave

def phase(name):
    print("RELAY_QWEN_PHASE:" + name, file=sys.stderr, flush=True)

def complete(path):
    required = ["config.json", "tokenizer_config.json", "vocab.json", "merges.txt",
                "speech_tokenizer/config.json", "speech_tokenizer/model.safetensors"]
    if not all((path / name).is_file() for name in required):
        return False
    index = path / "model.safetensors.index.json"
    if index.is_file():
        try:
            shards = set(json.loads(index.read_text())["weight_map"].values())
            return bool(shards) and all((path / name).is_file() for name in shards)
        except (OSError, ValueError, KeyError):
            return False
    return (path / "model.safetensors").is_file()

def load_model(repo):
    from pathlib import Path
    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError
    from mlx_audio.tts import load
    from mlx_audio.utils import DEFAULT_ALLOW_PATTERNS
    try:
        path = Path(snapshot_download(repo, local_files_only=True, allow_patterns=DEFAULT_ALLOW_PATTERNS))
    except LocalEntryNotFoundError:
        path = None
    if path is None or not complete(path):
        phase("downloading")
        path = Path(snapshot_download(repo, allow_patterns=DEFAULT_ALLOW_PATTERNS))
        if not complete(path):
            raise RuntimeError("Qwen checkpoint is incomplete in the Hugging Face cache.")
    phase("loading")
    return load(str(path))

def generate(model, request, file):
    import numpy as np
    phase("generating")
    peak = 0.0
    with wave.open(file, "wb") as audio:
        audio.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        for result in model.generate(**request):
            if result.sample_rate != 24000:
                raise ValueError("Expected 24 kHz Qwen3-TTS audio")
            pcm = np.asarray(result.audio).reshape(-1)
            if pcm.size:
                if not np.all(np.isfinite(pcm)):
                    raise ValueError("Qwen3-TTS produced invalid audio samples")
                peak = max(peak, float(np.max(np.abs(pcm))))
                audio.writeframesraw((np.clip(pcm, -1, 1) * 32767).astype("<i2").tobytes())
    if peak < 0.001:
        raise ValueError("Qwen3-TTS produced silent or empty audio")
with contextlib.redirect_stdout(sys.stderr):
    model = load_model(sys.argv[1])
    if len(sys.argv) > 2:
        generate(model, json.load(sys.stdin), sys.argv[2])
    else:
        print("ready", file=sys.__stdout__, flush=True)
        for line in sys.stdin:
            message = json.loads(line)
            generate(model, message["request"], message["file"])
            print("done", file=sys.__stdout__, flush=True)

`;

const design = `
import json, sys, wave
import numpy as np
from mlx_audio.tts import load
request = json.load(sys.stdin)
with wave.open(sys.argv[2], "wb") as sample:
    sample.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
    for result in load(sys.argv[1]).generate(**request):
        if result.sample_rate != 24000:
            raise ValueError("Expected 24 kHz Qwen3-TTS audio")
        pcm = np.asarray(result.audio).reshape(-1)
        sample.writeframes((np.clip(pcm, -1, 1) * 32767).astype("<i2").tobytes())
    if sample.tell() < 24000:
        raise ValueError("VoiceDesign produced less than one second of audio")
`;

export interface QwenDesignSettings {
  readonly sample: string;
  readonly language: QwenLanguage;
  readonly temperature?: number;
  readonly topK?: number;
  readonly topP?: number;
  readonly repetitionPenalty?: number;
  readonly maxTokens?: number;
}

export const defaultQwenDesign: QwenDesignSettings = { sample: designSample, language: "english" };

export async function designQwenVoice(
  description: string,
  path: string,
  python: string,
  signal: AbortSignal,
  settings = defaultQwenDesign,
) {
  const payload = {
    text: settings.sample,
    instruct: description,
    lang_code: settings.language,
    temperature: settings.temperature,
    top_k: settings.topK,
    top_p: settings.topP,
    repetition_penalty: settings.repetitionPenalty,
    max_tokens: settings.maxTokens ?? 512,
  };
  const child = spawn(python, ["-I", "-c", design, qwenModel("1.7b", "VoiceDesign"), path], {
    stdio: ["pipe", "ignore", "pipe"],
    signal,
  });
  const work = [
    pipeline([JSON.stringify(payload)], child.stdin, { signal }),
    waitForProcess(child, "Qwen3-TTS VoiceDesign", false, stderrTail(child)),
  ];
  try {
    await Promise.all(work);
  } finally {
    child.kill();
    await Promise.allSettled(work);
  }
}

function stderrTail(child: ChildProcess, onPhase?: (phase: QwenSpeechPhase) => void): () => string {
  let tail = "";
  let pending = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (!onPhase) {
      tail = (tail + chunk.toString()).slice(-1024);
      return;
    }
    const lines = (pending + chunk.toString()).split("\n");
    pending = (lines.pop() ?? "").slice(-1024);
    for (const line of lines) {
      const phase = /^RELAY_QWEN_PHASE:(downloading|loading|generating)$/u.exec(line.trim())?.[1];
      if (phase === "downloading" || phase === "loading" || phase === "generating") onPhase(phase);
      else tail = `${tail}${line}\n`.slice(-1024);
    }
  });
  return () => `${tail}${pending}`.replaceAll("\x1b[2K", "").trim();
}

function waitForProcess(
  child: ChildProcess,
  label: string,
  strictStderr?: boolean,
  stderr?: () => string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      const diagnostic = stderr?.();
      if (failure) reject(failure);
      else if (code !== 0 || (strictStderr && diagnostic)) {
        const summary = diagnostic?.split("\n").at(-1)?.trim();
        reject(new Error(`${label} failed (exit ${code}).${summary ? ` ${summary}` : ""}`));
      } else resolve();
    });
  });
}

export interface PreparedSpeech {
  play(signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}

async function prepareSynthesizedWav(
  player: string,
  speed: number,
  signal: AbortSignal,
  announcePlaying: () => void,
  synthesize: (file: string) => Promise<void>,
): Promise<PreparedSpeech> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "relay-qwen-"));
  const file = join(directory, "speech.wav");
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    signal.throwIfAborted();
    await synthesize(file);
    const wave = Bun.file(file);
    if (!(await wave.exists()) || wave.size <= 44) throw new Error("Qwen3-TTS produced no playable WAV audio."); // effect-shape-allow: never start playback on missing or empty audio.
    signal.throwIfAborted();
    return { play: (reply) => playVoiceReference(file, speed, reply, player, announcePlaying), dispose };
  } catch (error) {
    await dispose();
    throw error; // effect-shape-allow: preserve generation failures after cleanup.
  }
}

export async function playVoiceReference(
  file: string,
  speed: number,
  signal: AbortSignal,
  player = nativeVoicePlayer,
  announcePlaying?: () => void,
): Promise<void> {
  signal.throwIfAborted();
  const audio = spawn(player, ["-q", "1", "-r", String(speed), file], {
    stdio: ["ignore", "ignore", "pipe"],
    signal,
  });
  const played = waitForProcess(audio, "macOS audio playback", true, stderrTail(audio));
  audio.once("spawn", () => {
    if (!signal.aborted) announcePlaying?.();
  });
  try {
    await played;
  } catch (error) {
    signal.throwIfAborted();
    throw error; // effect-shape-allow: preserve native playback errors.
  }
}

export async function playQwen(
  text: string,
  options: QwenVoice,
  python: string,
  player: string,
  signal: AbortSignal,
  onProgress?: (progress: QwenSpeechProgress) => void,
): Promise<void> {
  signal.throwIfAborted();
  const model = qwenModel(options.size, options.reference ? "Base" : "CustomVoice");
  onProgress?.({ phase: "checking", model });
  const clip = await prepareSynthesizedWav(
    player,
    options.speed ?? 1,
    signal,
    () => onProgress?.({ phase: "playing", model }),
    async (file) => {
      const generator = spawn(python, ["-I", "-c", synthesis, model, file], {
        stdio: ["pipe", "ignore", "pipe"],
        signal,
      });
      const generated = waitForProcess(
        generator,
        "Qwen3-TTS MLX synthesis",
        false,
        stderrTail(generator, (phase) => {
          if (!signal.aborted) onProgress?.({ phase, model });
        }),
      );
      const input = pipeline([JSON.stringify(qwenRequest(text, options))], generator.stdin, { signal });
      const [result, written] = await Promise.allSettled([generated, input]);
      signal.throwIfAborted();
      if (result.status === "rejected") throw result.reason; // effect-shape-allow: preserve synthesis stderr before pipe errors.
      if (written.status === "rejected") throw written.reason; // effect-shape-allow: propagate failed synthesis input writes.
    },
  );
  try {
    await clip.play(signal);
  } finally {
    await clip.dispose();
  }
}

async function beforeAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** One serial, session-owned Qwen worker; killing in-flight synthesis prevents stale audio. */
export function startQwenPlayback(
  options: QwenVoice,
  python: string,
  player: string,
  lifetime: AbortSignal,
  onPreload?: (progress?: QwenSpeechProgress, error?: unknown) => void,
) {
  const model = qwenModel(options.size, options.reference ? "Base" : "CustomVoice");
  let preparing = false;
  function spawnWorker() {
    const abort = new AbortController();
    const signal = AbortSignal.any([lifetime, abort.signal]); // effect-shape-allow: cancellation couples the worker to its session and current synthesis.
    const ready = Promise.withResolvers<void>();
    // Warmup may fail before the first synthesis request attaches a handler.
    void ready.promise.catch(() => {});
    let loaded = false;
    let ended = false;
    let request: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    if (!signal.aborted) onPreload?.({ phase: "checking", model });
    const child = spawn(python, ["-I", "-c", synthesis, model], { stdio: ["pipe", "pipe", "pipe"], signal });
    // A broken stdin may emit after the worker exits; the close handler reports the cause.
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (signal.aborted) return;
      if (line === "ready" && !loaded) {
        loaded = true;
        ready.resolve();
        if (!signal.aborted) onPreload?.();
      } else if (line === "done") request?.resolve();
    });
    const stopped = (async () => {
      let error: unknown;
      try {
        await waitForProcess(
          child,
          "Qwen3-TTS MLX worker",
          false,
          stderrTail(child, (phase) => {
            if (!loaded && !signal.aborted && phase !== "generating") onPreload?.({ phase, model });
          }),
        );
      } catch (failure) {
        error = failure;
      }
      error ??= new Error("Qwen3-TTS MLX worker exited unexpectedly.");
      ended = true;
      lines.close();
      ready.reject(error);
      request?.reject(error);
      if (!loaded && !signal.aborted) onPreload?.(undefined, preparing ? undefined : error);
    })();
    return {
      get ended() {
        return ended || signal.aborted;
      },
      stopped,
      async synthesize(text: string, file: string, reply: AbortSignal, onGenerating: () => void, settings: QwenVoice) {
        await beforeAbort(ready.promise, reply);
        reply.throwIfAborted();
        if (ended) throw new Error("Qwen3-TTS MLX worker is no longer running."); // effect-shape-allow: reject work submitted after worker shutdown.
        const pending = Promise.withResolvers<void>();
        request = pending;
        const interrupt = () => abort.abort();
        reply.addEventListener("abort", interrupt, { once: true });
        try {
          onGenerating();
          child.stdin.write(`${JSON.stringify({ request: qwenRequest(text, settings), file })}\n`);
          await pending.promise;
          reply.throwIfAborted();
        } catch (error) {
          reply.throwIfAborted();
          throw error; // effect-shape-allow: preserve worker diagnostic.
        } finally {
          request = undefined;
          reply.removeEventListener("abort", interrupt);
          if (abort.signal.aborted) await stopped;
        }
      },
    };
  }
  let worker = spawnWorker();
  async function prepare(
    text: string,
    reply: AbortSignal,
    onProgress?: (progress: QwenSpeechProgress) => void,
    settings = options,
  ) {
    const signal = AbortSignal.any([lifetime, reply]); // effect-shape-allow: generation belongs to both worker and reply.
    signal.throwIfAborted();
    if (preparing) throw new Error("Qwen synthesis requests must be serial."); // effect-shape-allow: protect the local request protocol.
    preparing = true;
    try {
      if (worker.ended) {
        await beforeAbort(worker.stopped, signal);
        worker = spawnWorker();
      }
      const current = worker;
      return await prepareSynthesizedWav(
        player,
        settings.speed ?? 1,
        signal,
        () => onProgress?.({ phase: "playing", model }),
        (file) => current.synthesize(text, file, signal, () => onProgress?.({ phase: "generating", model }), settings),
      );
    } finally {
      preparing = false;
    }
  }
  return {
    prepare,
    async play(
      text: string,
      reply: AbortSignal,
      onProgress?: (progress: QwenSpeechProgress) => void,
      settings = options,
    ) {
      const signal = AbortSignal.any([lifetime, reply]); // effect-shape-allow: one-shot worker playback also follows worker lifetime.
      const clip = await prepare(text, signal, onProgress, settings);
      try {
        await clip.play(signal);
      } finally {
        await clip.dispose();
      }
    },
    async waitForExit() {
      await worker.stopped;
    },
  };
}
