import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import {
  audio8Defaults,
  audio8Repo,
  kokoroDefaults,
  kokoroLangCodeForVoice,
  kokoroRepo,
  nanoEdgeDefaults,
  nanoEdgeRepo,
  tinyVocaDefaults,
  tinyVocaRepo,
  tinyVocaVoices,
  ttsUsesNativeSpeed,
  type TtsEngine,
} from "./voice-tts-models";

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
  readonly engine?: TtsEngine;
  readonly size: QwenSize;
  readonly speaker?: string;
  readonly blendVoice?: string;
  readonly blendWeight?: number;
  readonly language?: QwenLanguage;
  readonly speed?: number;
  readonly delivery?: string;
  readonly reference?: string;
  readonly referenceText?: string;
  readonly outputDevice?: string;
  readonly pitchShift?: number;
  readonly pitchRange?: number;
  readonly pauseMs?: number;
  readonly seed?: number;
  readonly noiseScale?: number;
  readonly creakScale?: number;
  readonly doSample?: boolean;
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly repetitionPenalty?: number;
  readonly stream?: boolean;
  readonly streamingInterval?: number;
}

export function parseQwenSpeed(input: string): number | undefined {
  if (!/^\d+(?:\.\d+)?$/.test(input)) return;
  const value = Number(input);
  if (value >= 0.5 && value <= 2) return value;
}

export function qwenModel(size: QwenSize, kind: "CustomVoice" | "Base" | "VoiceDesign") {
  return `mlx-community/Qwen3-TTS-12Hz-${kind === "VoiceDesign" ? "1.7B" : size.toUpperCase()}-${kind}-8bit`;
}

export function ttsModel(options: QwenVoice): string {
  switch (options.engine ?? "qwen") {
    case "tiny-voca":
      return tinyVocaRepo;
    case "kokoro":
      return kokoroRepo;
    case "nano-edge":
      return nanoEdgeRepo;
    case "audio8":
      return audio8Repo;
    case "qwen":
      return qwenModel(options.size, options.reference ? "Base" : "CustomVoice");
  }
}

const installMLX = "uv tool install --with 'mlx-audio==0.6.10' mlx-lm";
const installOnnxTts = "uv tool install --with 'mlx-audio==0.6.10' --with onnxruntime mlx-lm --reinstall";
const spacyEnModelWheel =
  "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-" +
  "a" +
  "ny.whl";

function installKokoroCommand(voice?: string): string {
  const extra = voice?.startsWith("j") ? " --with 'misaki[ja]'" : voice?.startsWith("z") ? " --with 'misaki[zh]'" : "";
  return `uv tool install --with 'mlx-audio==0.6.10' --with 'misaki[en]'${extra} --with num2words --with '${spacyEnModelWheel}' mlx-lm --reinstall`;
}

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

export async function findQwenPython(
  signal: AbortSignal,
  sttModelType?: string,
  ttsEngine?: TtsEngine,
  ttsVoice?: string,
): Promise<string> {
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
  const checkArgs = sttModelType
    ? [
        "-I",
        "-c",
        "import importlib, sys; from mlx_audio.tts import load; importlib.import_module('mlx_audio.stt.models.' + sys.argv[1])",
        sttModelType,
      ]
    : ["-I", "-c", "from mlx_audio.tts import load"];
  const check = spawn(python, checkArgs, {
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
  if (ttsEngine === "tiny-voca" || ttsEngine === "nano-edge") {
    const onnxCheck = spawn(python, ["-I", "-c", "import onnxruntime, safetensors.numpy"], {
      stdio: ["ignore", "ignore", "pipe"],
      signal,
    });
    const onnxStderr = stderrTail(onnxCheck);
    try {
      await waitForProcess(onnxCheck, "Could not import ONNX Runtime", undefined, onnxStderr);
    } catch (error) {
      signal.throwIfAborted();
      const diagnostic = error instanceof Error ? error.message : String(error);
      // effect-shape-allow: report missing ONNX Runtime for CPU TTS models.
      throw new VoiceSetupError(diagnostic, "Install onnxruntime into the mlx-lm tool environment:", installOnnxTts);
    }
  } else if (ttsEngine === "kokoro") {
    const extraModule = ttsVoice?.startsWith("j") ? "misaki.ja" : ttsVoice?.startsWith("z") ? "misaki.zh" : "";
    const kokoroCheck = spawn(
      python,
      [
        "-I",
        "-c",
        "import importlib, sys, misaki.en, spacy; spacy.load('en_core_web_sm'); (importlib.import_module(sys.argv[1]) if sys.argv[1] else None)",
        extraModule,
      ],
      { stdio: ["ignore", "ignore", "pipe"], signal },
    );
    const kokoroStderr = stderrTail(kokoroCheck);
    try {
      await waitForProcess(kokoroCheck, "Could not import Kokoro dependencies", undefined, kokoroStderr);
    } catch (error) {
      signal.throwIfAborted();
      const diagnostic = error instanceof Error ? error.message : String(error);
      // effect-shape-allow: report missing misaki / spaCy model for Kokoro TTS.
      throw new VoiceSetupError(
        diagnostic,
        "Install Kokoro text-processing dependencies into the mlx-lm tool environment:",
        installKokoroCommand(ttsVoice),
      );
    }
  } else if (ttsEngine === "audio8") {
    const audio8Check = spawn(python, ["-I", "-c", "from mlx_audio.tts.models.arktts import Model"], {
      stdio: ["ignore", "ignore", "pipe"],
      signal,
    });
    const audio8Stderr = stderrTail(audio8Check);
    try {
      await waitForProcess(audio8Check, "Could not import Audio8 (arktts) runtime", undefined, audio8Stderr);
    } catch (error) {
      signal.throwIfAborted();
      const diagnostic = error instanceof Error ? error.message : String(error);
      // effect-shape-allow: report missing arktts module in older mlx-audio versions.
      throw new VoiceSetupError(diagnostic, "Reinstall mlx-lm with MLX Audio included:", `${installMLX} --reinstall`);
    }
  }
  return python;
}

export function qwenRequest(text: string, options: QwenVoice) {
  const stream = options.stream ?? true;
  return {
    text,
    stream,
    ...(stream ? { streaming_interval: options.streamingInterval ?? 0.4 } : {}),
    lang_code: options.language ?? "auto",
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.topP !== undefined ? { top_p: options.topP } : {}),
    ...(options.topK !== undefined ? { top_k: options.topK } : {}),
    ...(options.repetitionPenalty !== undefined ? { repetition_penalty: options.repetitionPenalty } : {}),
    ...(options.reference
      ? { ref_audio: options.reference, ref_text: options.referenceText ?? legacyDesignSample }
      : {
          voice: options.speaker ?? "aiden",
          ...(options.size === "1.7b" && options.delivery ? { instruct: options.delivery } : {}),
        }),
  };
}

export function ttsRequest(text: string, options: QwenVoice): Record<string, unknown> {
  switch (options.engine ?? "qwen") {
    case "tiny-voca": {
      const voice = tinyVocaVoices.find(({ id }) => id === options.speaker) ?? tinyVocaVoices[0]!;
      return {
        text,
        voice_index: voice.index,
        speed: options.speed ?? 1,
        pitch_shift: options.pitchShift ?? tinyVocaDefaults.pitchShift,
        pitch_range: options.pitchRange ?? tinyVocaDefaults.pitchRange,
        pause_ms: options.pauseMs ?? tinyVocaDefaults.pauseMs,
      };
    }
    case "kokoro": {
      const voice = options.speaker ?? kokoroDefaults.voice;
      const blend = options.blendVoice && options.blendVoice !== voice ? options.blendVoice : undefined;
      return {
        text,
        voice,
        lang_code: kokoroLangCodeForVoice(voice),
        speed: options.speed ?? 1,
        ...(blend ? { blend_voice: blend, blend_weight: options.blendWeight ?? kokoroDefaults.blendWeight } : {}),
      };
    }
    case "nano-edge": {
      const voice = options.speaker ?? nanoEdgeDefaults.voice;
      const blend = options.blendVoice && options.blendVoice !== voice ? options.blendVoice : undefined;
      return {
        text,
        voice,
        speed: options.speed ?? 1,
        seed: options.seed ?? nanoEdgeDefaults.seed,
        noise_scale: options.noiseScale ?? nanoEdgeDefaults.noiseScale,
        creak_scale: options.creakScale ?? nanoEdgeDefaults.creakScale,
        ...(blend ? { blend_voice: blend, blend_weight: options.blendWeight ?? nanoEdgeDefaults.blendWeight } : {}),
      };
    }
    case "audio8": {
      const doSample = options.doSample ?? audio8Defaults.doSample;
      return {
        text,
        do_sample: doSample,
        ...(doSample
          ? {
              temperature: options.temperature ?? audio8Defaults.temperature,
              top_p: options.topP ?? audio8Defaults.topP,
              top_k: options.topK ?? audio8Defaults.topK,
            }
          : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        max_tokens: 1024,
        ...(options.reference
          ? {
              ref_audio: options.reference,
              ...(options.referenceText ? { ref_text: options.referenceText } : {}),
            }
          : {}),
      };
    }
    case "qwen":
      return qwenRequest(text, options);
  }
}

export type QwenSpeechPhase = "checking" | "downloading" | "loading" | "generating" | "playing";
export interface QwenSpeechProgress {
  readonly phase: QwenSpeechPhase;
  readonly model: string;
}

export function speechProgressLabel({ phase, model }: QwenSpeechProgress): string {
  const name =
    model === tinyVocaRepo
      ? "Tiny Voca English"
      : model === kokoroRepo
        ? "Kokoro 82M"
        : model === nanoEdgeRepo
          ? "Nano Edge TTS"
          : model === audio8Repo
            ? "Audio8 Realistic Air"
            : (model
                .split("/")
                .at(-1)
                ?.replace("Qwen3-TTS-12Hz-", "Qwen ")
                .replace(/-8bit$/u, "") ?? model);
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
import contextlib, importlib, importlib.util, json, math, os, re, sys, wave
from pathlib import Path
import numpy as np
from huggingface_hub import snapshot_download
from huggingface_hub.errors import LocalEntryNotFoundError
with contextlib.redirect_stdout(sys.stderr):
    import mlx.core as mx
    from mlx_audio.tts import load as load_mlx_tts
    from mlx_audio.utils import DEFAULT_ALLOW_PATTERNS
try:
    import onnxruntime as ort
except ImportError:
    ort = None

def phase(name):
    print("RELAY_QWEN_PHASE:" + name, file=sys.stderr, flush=True)

def write_pcm(file, chunks, expected_sr=None):
    peak = 0.0
    sr = expected_sr
    out = []
    for sample_rate, audio in chunks:
        if expected_sr is not None and sample_rate != expected_sr:
            raise ValueError(f"Expected {expected_sr} Hz audio, got {sample_rate}")
        if sr is None:
            sr = int(sample_rate)
        elif int(sample_rate) != sr:
            raise ValueError("TTS produced inconsistent sample rates")
        pcm = np.asarray(audio, dtype=np.float32).reshape(-1)
        if pcm.size:
            if not np.all(np.isfinite(pcm)):
                raise ValueError("TTS produced invalid audio samples")
            peak = max(peak, float(np.max(np.abs(pcm))))
            out.append(pcm)
    if peak < 0.001 or sr is None or not out:
        raise ValueError("TTS produced silent or empty audio")
    merged = np.concatenate(out) if len(out) > 1 else out[0]
    with wave.open(file, "wb") as wav_file:
        wav_file.setparams((1, 2, sr, 0, "NONE", "not compressed"))
        wav_file.writeframesraw((np.clip(merged, -1, 1) * 32767).astype("<i2").tobytes())

def download_cached(repo, allow_patterns, checker):
    try:
        path = Path(snapshot_download(repo, local_files_only=True, allow_patterns=allow_patterns))
    except LocalEntryNotFoundError:
        path = None
    if path is None or not checker(path):
        phase("downloading")
        path = Path(snapshot_download(repo, allow_patterns=allow_patterns))
        if not checker(path):
            path = Path(snapshot_download(repo, allow_patterns=allow_patterns, force_download=True))
            if not checker(path):
                raise RuntimeError(f"Checkpoint {repo} is incomplete in the Hugging Face cache.")
    return path

def qwen_complete(path):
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

def load_tiny_voca(repo):
    if ort is None:
        raise RuntimeError("onnxruntime is required for Tiny Voca English.")
    patterns = ["onnx/*", "phonemizer/*", "code/dizione/*"]
    required = ["onnx/model.onnx", "onnx/model.json", "phonemizer/lexicon.tsv", "code/dizione/__init__.py"]
    path = download_cached(repo, patterns, lambda p: all((p / r).is_file() for r in required))
    phase("loading")
    os.environ["DIZIONE_DATA"] = str(path / "phonemizer")
    sys.path.insert(0, str(path / "code"))
    dizione = importlib.import_module("dizione")
    meta = json.loads((path / "onnx" / "model.json").read_text())
    rate = int(meta.get("sample_rate", 24000))
    max_tokens = int(meta.get("max_tokens", 512)) - 12
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    session = ort.InferenceSession(str(path / "onnx" / "model.onnx"), opts, providers=["CPUExecutionProvider"])
    dizione.phonemize("Warm up.")
    sentence_end = re.compile(r'(?:(?<=[.!?\\u2026])|(?<=[.!?\\u2026]["\\')\\]]))\\s+(?=["\\'(\\[ ]?[A-Z0-9])')
    clause_end = re.compile(r"(?<=[,;:—])\\s+")

    def fit(sentence):
        try:
            result = dizione.phonemize(sentence)
        except ValueError:
            return []
        if len(result.ids) <= max_tokens:
            return [result]
        clauses = clause_end.split(sentence)
        if len(clauses) > 1:
            return [u for c in clauses for u in fit(c)]
        words = sentence.split(" ")
        if len(words) < 2:
            return []
        half = math.ceil(len(words) / 2)
        return fit(" ".join(words[:half])) + fit(" ".join(words[half:]))

    def run(request, file):
        phase("generating")
        text = re.sub(r"\\s+", " ", request["text"]).strip()
        if not text:
            raise ValueError("Tiny Voca received empty text")
        voice = int(request.get("voice_index", 0))
        speed = float(request.get("speed", 1.0))
        pitch_shift = float(request.get("pitch_shift", 0.0)) * 0.058
        pitch_range = float(request.get("pitch_range", 1.0))
        one = lambda v: np.array([v], dtype=np.float32)
        pause_ms = max(0, int(request.get("pause_ms", 120)))
        gap = np.zeros(int(round(rate * pause_ms / 1000.0)), dtype=np.float32)
        parts = [p.strip() for p in sentence_end.split(text) if re.search(r"[A-Za-z0-9]", p)]
        if not parts:
            parts = [text]
        waves = []
        for sentence in parts:
            if sentence[-1] not in ".!?\\u2026\\"' )]":
                sentence += "."
            for phones in fit(sentence):
                audio, _ = session.run(None, {
                    "tokens": np.array([phones.ids], dtype=np.int64),
                    "stress": np.array([phones.stress], dtype=np.int64),
                    "voice": np.array([voice], dtype=np.int64),
                    "speed": one(speed),
                    "pitch_shift": one(pitch_shift),
                    "pitch_range": one(pitch_range),
                })
                waves.append(audio[0])
                if gap.size > 0:
                    waves.append(gap)
        if not waves:
            raise ValueError("Tiny Voca found no pronounceable text")
        pcm = np.concatenate(waves[:-1] if gap.size > 0 else waves)
        peak = float(np.max(np.abs(pcm)))
        if peak > 0:
            pcm = pcm * (0.9 / peak)
        write_pcm(file, [(rate, pcm)], expected_sr=rate)

    return run

def load_nano_edge(repo):
    if ort is None:
        raise RuntimeError("onnxruntime is required for Nano Edge TTS.")
    patterns = ["onnx_tts.py", "nano_frontend.py", "config.json", "voices.safetensors", "frontend/*", "onnx/*"]
    required = ["onnx_tts.py", "nano_frontend.py", "config.json", "voices.safetensors", "onnx/decoder.onnx", "onnx/text_encoder.onnx", "onnx/text_frames.onnx"]
    path = download_cached(repo, patterns, lambda p: all((p / r).is_file() for r in required))
    phase("loading")
    spec = importlib.util.spec_from_file_location("relay_nano_onnx_tts", str(path / "onnx_tts.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    tts = mod.OnnxTTS(folder=str(path), threads=2)

    def run(request, file):
        phase("generating")
        primary = request.get("voice", "af_heart")
        blend = request.get("blend_voice")
        weight = float(request.get("blend_weight", 0.5))
        speed = float(request.get("speed", 1.0))
        seed = int(request.get("seed", 0))
        noise_scale = float(request.get("noise_scale", 1.0))
        creak_scale = float(request.get("creak_scale", 1.0))
        if not blend and abs(noise_scale - 1.0) < 1e-6 and abs(creak_scale - 1.0) < 1e-6:
            pcm = tts(request["text"], voice=primary, speed=speed, seed=seed)
        else:
            lang = primary[0]
            if lang not in tts._g2p:
                tts._g2p[lang] = tts.fe.Frontend(lang, os.path.join(tts.folder, "frontend"))
            pack = tts.voices[primary]
            if blend and blend != primary and blend in tts.voices:
                pack = ((1.0 - weight) * pack + weight * tts.voices[blend]).astype(np.float32)
            parts = []
            for ids, tags in filter(None, (tts.fe.model_input(c, tts.vocab, tts.tagset) for c in tts._g2p[lang](request["text"]))):
                style = pack[min(len(ids) - 3, len(pack) - 1)][None].astype(np.float32)
                h, feat, dur = tts.s["text_encoder"].run(
                    None,
                    {"ids": np.array([ids]), "tags": np.array([tags]), "style": style, "speed": np.array([speed], np.float32)},
                )
                asr, f0, en = tts.s["text_frames"].run(
                    None,
                    {"hidden": h, "feat": feat, "dur": dur, "style": style, "frames": np.zeros(int(dur.sum()), np.float32)},
                )
                L = f0.shape[1] * 300
                rng = np.random.default_rng(seed)
                noise = rng.standard_normal((1, L)).astype(np.float32) * noise_scale
                jitter = mod.creak_jitter(L, np.random.default_rng(1))[None] * creak_scale
                parts.append(
                    tts.s["decoder"].run(
                        None,
                        {"asr": asr, "f0": f0, "energy": en, "style": style, "noise": noise, "jitter": jitter},
                    )[0][0]
                )
            pcm = np.concatenate(parts) if parts else np.zeros(0, np.float32)
        write_pcm(file, [(24000, pcm)], expected_sr=24000)

    return run

def load_kokoro(repo):
    patterns = ["config.json", "kokoro-v1_0.safetensors", "voices/*"]
    required = ["config.json", "kokoro-v1_0.safetensors"]
    path = download_cached(repo, patterns, lambda p: all((p / r).is_file() for r in required))
    phase("loading")
    model = load_mlx_tts(str(path), model_type="kokoro")

    def load_pack(name):
        loaded = mx.load(str(path / "voices" / f"{name}.safetensors"))
        if isinstance(loaded, dict):
            return next(iter(loaded.values()))
        return loaded

    def run(request, file):
        phase("generating")
        voice = request.get("voice", "af_heart")
        blend = request.get("blend_voice")
        if blend and blend != voice:
            weight = float(request.get("blend_weight", 0.5))
            if abs(weight - 0.5) < 1e-6:
                voice = f"{voice},{blend}"
            else:
                voice = (1.0 - weight) * load_pack(voice) + weight * load_pack(blend)
        chunks = [
            (res.sample_rate, res.audio)
            for res in model.generate(
                text=request["text"],
                voice=voice,
                speed=float(request.get("speed", 1.0)),
                lang_code=request.get("lang_code", "a"),
            )
        ]
        write_pcm(file, chunks, expected_sr=24000)

    return run

def load_audio8(repo):
    patterns = ["config.json", "generation_config.json", "model.safetensors", "codec.safetensors", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json"]
    required = ["config.json", "model.safetensors", "codec.safetensors", "tokenizer.json"]
    path = download_cached(repo, patterns, lambda p: all((p / r).is_file() for r in required))
    phase("loading")
    model = load_mlx_tts(str(path), model_type="arktts")

    def run(request, file):
        phase("generating")
        chunks = [(res.sample_rate, res.audio) for res in model.generate(**request)]
        write_pcm(file, chunks)

    return run

def load_qwen(repo):
    path = download_cached(repo, DEFAULT_ALLOW_PATTERNS, qwen_complete)
    phase("loading")
    model = load_mlx_tts(str(path))

    def run(request, file):
        phase("generating")
        chunks = [(res.sample_rate, res.audio) for res in model.generate(**request)]
        write_pcm(file, chunks, expected_sr=24000)

    return run

def load_engine(repo):
    if repo == "${tinyVocaRepo}":
        return load_tiny_voca(repo)
    if repo == "${nanoEdgeRepo}":
        return load_nano_edge(repo)
    if repo == "${kokoroRepo}":
        return load_kokoro(repo)
    if repo == "${audio8Repo}":
        return load_audio8(repo)
    return load_qwen(repo)

with contextlib.redirect_stdout(sys.stderr):
    run = load_engine(sys.argv[1])
    if len(sys.argv) > 2:
        run(json.load(sys.stdin), sys.argv[2])
    else:
        print("ready", file=sys.__stdout__, flush=True)
        for line in sys.stdin:
            message = json.loads(line)
            run(message["request"], message["file"])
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

const outputDevicePlayback = `
import shutil, subprocess, sys, wave
import numpy as np
import sounddevice as sd

path, device_name, speed_raw = sys.argv[1], sys.argv[2], sys.argv[3]
speed = float(speed_raw)
devices = sd.query_devices()
match = next((i for i, d in enumerate(devices) if d.get("max_output_channels", 0) > 0 and d.get("name") == device_name), None)
if match is None:
    sys.stderr.write(f"Audio output device '{device_name}' is unavailable. Select an output with /voice output.\\n")
    sys.exit(1)

try:
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        channels = w.getnchannels()
        width = w.getsampwidth()
        raw = w.readframes(w.getnframes())
except wave.Error:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise
    sr = 24000
    cmd = [ffmpeg, "-nostdin", "-loglevel", "error", "-i", path]
    if abs(speed - 1.0) > 1e-3:
        cmd += ["-filter:a", f"atempo={speed}"]
    cmd += ["-f", "f32le", "-ac", "1", "-ar", str(sr), "pipe:1"]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0 or not proc.stdout:
        sys.stderr.write(proc.stderr.decode("utf-8", "replace") or "Could not decode reference audio.\\n")
        sys.exit(1)
    pcm = np.frombuffer(proc.stdout, dtype=np.float32)
    sd.play(pcm, sr, device=match)
    sd.wait()
    sys.exit(0)

if abs(speed - 1.0) > 1e-3:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        proc = subprocess.run(
            [ffmpeg, "-nostdin", "-loglevel", "error", "-i", path, "-filter:a", f"atempo={speed}", "-f", "f32le", "-ac", str(channels), "-ar", str(sr), "pipe:1"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if proc.returncode == 0 and proc.stdout:
            pcm = np.frombuffer(proc.stdout, dtype=np.float32)
            if channels > 1:
                pcm = pcm.reshape(-1, channels)
            sd.play(pcm, sr, device=match)
            sd.wait()
            sys.exit(0)

if width == 2:
    pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
elif width == 4:
    pcm = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
else:
    pcm = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
if channels > 1:
    pcm = pcm.reshape(-1, channels)
sd.play(pcm, int(round(sr * speed)) if abs(speed - 1.0) > 1e-3 else sr, device=match)
sd.wait()
`;

async function prepareSynthesizedWav(
  player: string,
  speed: number,
  signal: AbortSignal,
  announcePlaying: () => void,
  synthesize: (file: string) => Promise<void>,
  outputDevice?: string,
  python?: string,
): Promise<PreparedSpeech> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "relay-qwen-"));
  const file = join(directory, "speech.wav");
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    signal.throwIfAborted();
    await synthesize(file);
    const wave = Bun.file(file);
    if (!(await wave.exists()) || wave.size <= 44) throw new Error("TTS produced no playable WAV audio."); // effect-shape-allow: never start playback on missing or empty audio.
    signal.throwIfAborted();
    return {
      play: (reply) => playVoiceReference(file, speed, reply, player, announcePlaying, outputDevice, python),
      dispose,
    };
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
  outputDevice?: string,
  python?: string,
): Promise<void> {
  signal.throwIfAborted();
  const useDevice = Boolean(outputDevice) && player === nativeVoicePlayer;
  const runtimePython = useDevice ? (python ?? (await findQwenPython(signal))) : undefined;
  signal.throwIfAborted();
  const audio =
    useDevice && runtimePython && outputDevice
      ? spawn(runtimePython, ["-I", "-c", outputDevicePlayback, file, outputDevice, String(speed)], {
          stdio: ["ignore", "ignore", "pipe"],
          signal,
        })
      : spawn(player, ["-q", "1", "-r", String(speed), file], {
          stdio: ["ignore", "ignore", "pipe"],
          signal,
        });
  const played = waitForProcess(audio, "macOS audio playback", !useDevice, stderrTail(audio));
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
  const model = ttsModel(options);
  const playbackRate = ttsUsesNativeSpeed(options.engine ?? "qwen") ? 1 : (options.speed ?? 1);
  onProgress?.({ phase: "checking", model });
  const clip = await prepareSynthesizedWav(
    player,
    playbackRate,
    signal,
    () => onProgress?.({ phase: "playing", model }),
    async (file) => {
      const generator = spawn(python, ["-I", "-c", synthesis, model, file], {
        stdio: ["pipe", "ignore", "pipe"],
        signal,
      });
      const generated = waitForProcess(
        generator,
        "Local TTS synthesis",
        false,
        stderrTail(generator, (phase) => {
          if (!signal.aborted) onProgress?.({ phase, model });
        }),
      );
      const input = pipeline([JSON.stringify(ttsRequest(text, options))], generator.stdin, { signal });
      const [result, written] = await Promise.allSettled([generated, input]);
      signal.throwIfAborted();
      if (result.status === "rejected") throw result.reason; // effect-shape-allow: preserve synthesis stderr before pipe errors.
      if (written.status === "rejected") throw written.reason; // effect-shape-allow: propagate failed synthesis input writes.
    },
    options.outputDevice,
    python,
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

/** One serial, session-owned TTS worker; killing in-flight synthesis prevents stale audio. */
export function startQwenPlayback(
  options: QwenVoice,
  python: string,
  player: string,
  lifetime: AbortSignal,
  onPreload?: (progress?: QwenSpeechProgress, error?: unknown) => void,
) {
  const model = ttsModel(options);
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
          "Local TTS worker",
          false,
          stderrTail(child, (phase) => {
            if (!loaded && !signal.aborted && phase !== "generating") onPreload?.({ phase, model });
          }),
        );
      } catch (failure) {
        error = failure;
      }
      error ??= new Error("Local TTS worker exited unexpectedly.");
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
        if (ended) throw new Error("Local TTS worker is no longer running."); // effect-shape-allow: reject work submitted after worker shutdown.
        const pending = Promise.withResolvers<void>();
        request = pending;
        const interrupt = () => abort.abort();
        reply.addEventListener("abort", interrupt, { once: true });
        try {
          onGenerating();
          child.stdin.write(`${JSON.stringify({ request: ttsRequest(text, settings), file })}\n`);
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
    if (preparing) throw new Error("TTS synthesis requests must be serial."); // effect-shape-allow: protect the local request protocol.
    preparing = true;
    try {
      if (worker.ended) {
        await beforeAbort(worker.stopped, signal);
        worker = spawnWorker();
      }
      const current = worker;
      const playbackRate = ttsUsesNativeSpeed(settings.engine ?? "qwen") ? 1 : (settings.speed ?? 1);
      return await prepareSynthesizedWav(
        player,
        playbackRate,
        signal,
        () => onProgress?.({ phase: "playing", model }),
        (file) => current.synthesize(text, file, signal, () => onProgress?.({ phase: "generating", model }), settings),
        settings.outputDevice,
        python,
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
