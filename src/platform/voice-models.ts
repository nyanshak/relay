import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { getConfigDir } from "./paths";
import { mlxVoiceOffers, type MlxGenerateOptions, type MlxVoiceOffer } from "./voice-mlx-models";

type ModelEntry = readonly [
  id: string,
  label: string,
  description: string,
  sourceDirectory: string,
  sha256: string,
  archiveBytes: number,
];

// Local recognition catalog from Rovo Desktop; the archives are upstream Sherpa releases.
const entries: readonly ModelEntry[] = [
  [
    "parakeet-v2",
    "Parakeet v2 (English)",
    "Recommended for everyday English · ~460 MB",
    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
    "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714",
    482_440_461,
  ],
  [
    "parakeet-ultra",
    "Parakeet Ultra (Multilingual)",
    "Start here for higher accuracy across 25 languages · ~465 MB",
    "sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8",
    "d216b71d7f628b3f2f2a20ee7ead39ff0b075984959eb4bf6ddf8dc8da737c09",
    487_134_290,
  ],
  [
    "parakeet-unified",
    "Parakeet Unified (English)",
    "Choose for punctuation, capitals, and numbers as digits · ~478 MB",
    "sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming",
    "99f63605b3a85a54c250c0869670a687b7d6598a47bf2421515e1f839a76e150",
    501_350_460,
  ],
  [
    "parakeet-v3",
    "Parakeet v3 (Multilingual)",
    "Standard Parakeet for 25 languages · ~465 MB",
    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9",
    487_211_443,
  ],
  [
    "parakeet-110m",
    "Parakeet 110M (English)",
    "Choose for low memory and disk usage · ~103 MB",
    "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
    "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b",
    108_035_095,
  ],
  [
    "whisper-base",
    "Whisper Base (English)",
    "Try for short English prompts if Tiny misses words · ~200 MB",
    "sherpa-onnx-whisper-base.en",
    "475bc7052ce299c007f6d5d5407ba8601f819a2867f6eecee510ed17df581542",
    208_576_005,
  ],
  [
    "whisper-tiny",
    "Whisper Tiny (English)",
    "Choose for the fastest, smallest Whisper option · ~113 MB",
    "sherpa-onnx-whisper-tiny.en",
    "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd",
    118_071_777,
  ],
  [
    "whisper-large-v3",
    "Whisper Large v3 (Multilingual)",
    "Try when accuracy or language coverage matters more than latency · ~1 GB",
    "sherpa-onnx-whisper-large-v3",
    "2d0e134b3b5fc4a0533baf24a0c9d473b629aa47f030af0a165a05f461df7a03",
    1_068_482_488,
  ],
  [
    "whisper-medium",
    "Whisper Medium (English)",
    "Try for longer English prompts when accuracy matters more than speed · ~1.8 GB",
    "sherpa-onnx-whisper-medium.en",
    "73d95c169a410b5f23a79f8901374b26e0a16a09ea7f02b5e1db983f4cdfdd67",
    1_905_872_689,
  ],
];

const sherpaVoiceOffers = entries.map(([id, label, description, sourceDirectory, sha256, archiveBytes]) => ({
  id,
  label,
  description,
  sourceDirectory,
  sha256,
  archiveBytes,
}));

const maxListedModelBytes = 10_000_000_000;
const mlxModelBytes = (offer: MlxVoiceOffer) => offer.files.reduce((total, [, bytes]) => total + bytes, 0);
export const voiceModelCatalog = [
  ...sherpaVoiceOffers.filter((offer) => offer.archiveBytes <= maxListedModelBytes),
  ...mlxVoiceOffers.filter((offer) => mlxModelBytes(offer) <= maxListedModelBytes),
];

const upstream = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const receipt = ".relay-voice-install";
const parakeetFiles = ["acoustic.onnx", "prediction.onnx", "fusion.onnx", "vocab.txt"];
const whisperFiles = ["spectrogram.onnx", "sequence.onnx", "vocab.txt"];
const graph = (name: string) => [`${name}.int8.onnx`, `${name}.onnx`];
const layouts = [
  { files: parakeetFiles, candidates: parakeetFiles.map((name) => [name]) },
  { files: whisperFiles, candidates: whisperFiles.map((name) => [name]) },
  {
    files: parakeetFiles,
    candidates: [graph("encoder"), graph("decoder"), graph("joiner"), ["tokens.txt"]],
  },
  ...["tiny.en", "base.en", "medium.en", "large-v3"].map((prefix) => ({
    files: whisperFiles,
    candidates: [graph(`${prefix}-encoder`), graph(`${prefix}-decoder`), [`${prefix}-tokens.txt`]],
  })),
];

export function voiceModelRoot(): string {
  return join(getConfigDir(), "voice", "models");
}

function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error; // effect-shape-allow: platform adapter preserves unexpected filesystem failures.
}

async function firstFile(directory: string, names: string[]): Promise<string | undefined> {
  for (const name of names) {
    const path = join(directory, name);
    const info = await stat(path).catch(missingFile);
    if (info?.isFile() && info.size > 0) return path;
  }
}

async function findVoiceModel(directory: string) {
  for (const { files, candidates } of layouts) {
    const paths = await Promise.all(candidates.map((names) => firstFile(directory, names)));
    if (paths.every((path) => path !== undefined)) return { files, paths };
  }
}

export async function voiceModelArgs(directory: string): Promise<string[] | undefined> {
  const model = await findVoiceModel(directory);
  if (!model) return;
  const [encoder, decoder, third, fourth] = model.paths;
  return model.files === parakeetFiles
    ? [
        "--model-type=nemo_transducer",
        `--encoder=${encoder}`,
        `--decoder=${decoder}`,
        `--joiner=${third}`,
        `--tokens=${fourth}`,
      ]
    : [`--whisper-encoder=${encoder}`, `--whisper-decoder=${decoder}`, `--tokens=${third}`];
}

export type VoiceRecognizer =
  | { readonly backend: "sherpa"; readonly args: string[] }
  | {
      readonly backend: "mlx";
      readonly directory: string;
      readonly modelType: string;
      readonly generateOptions?: MlxGenerateOptions;
    };

export async function voiceRecognizer(directory: string): Promise<VoiceRecognizer | undefined> {
  const args = await voiceModelArgs(directory);
  if (args) return { backend: "sherpa", args };
  const config = join(directory, "config.json");
  const info = await stat(config).catch(missingFile);
  const offers = mlxVoiceOffers.filter(({ files }) =>
    files.some(([name, bytes]) => name === "config.json" && bytes === info?.size),
  );
  if (!offers.length) return;
  const parsed: { model_type?: unknown } | undefined = await Bun.file(config)
    .json()
    .catch(() => undefined);
  for (const offer of offers) {
    if (offer.modelType !== parsed?.model_type) continue;
    const sizes = await Promise.all(
      offer.files.map(async ([name, bytes]) => {
        const file = await stat(join(directory, name)).catch(missingFile);
        return file?.isFile() && file.size === bytes;
      }),
    );
    if (sizes.every(Boolean)) {
      return {
        backend: "mlx",
        directory,
        modelType: offer.modelType,
        ...(offer.generateOptions ? { generateOptions: offer.generateOptions } : {}),
      };
    }
  }
}

async function isManagedInstall(path: string, id: string): Promise<boolean> {
  if (!(await lstat(path).catch(missingFile))?.isDirectory()) return false;
  const marker = join(path, receipt);
  const info = await lstat(marker).catch(missingFile);
  if (!info?.isFile() || info.size !== id.length) return false;
  return (await Bun.file(marker).text().catch(missingFile)) === id;
}

export async function listManagedVoiceModels(root = voiceModelRoot()): Promise<string[]> {
  const models = await Promise.all(
    voiceModelCatalog.map(async ({ id }) => {
      const path = join(root, id);
      return (await isManagedInstall(path, id)) ? path : undefined;
    }),
  );
  return models.filter((path) => path !== undefined);
}

export async function listVoiceModels(root = voiceModelRoot()): Promise<string[]> {
  const paths = await listManagedVoiceModels(root);
  const models = await Promise.all(paths.map(async (path) => ((await voiceRecognizer(path)) ? path : undefined)));
  return models.filter((path) => path !== undefined);
}

export type VoiceModelDownloadProgress =
  | { readonly phase: "downloading"; readonly bytes: number; readonly totalBytes: number }
  | { readonly phase: "verifying" | "extracting" | "installing" };

export async function downloadVoiceModel(
  id: string,
  signal: AbortSignal,
  root = voiceModelRoot(),
  fetchArchive: (url: string, init: RequestInit) => Promise<Response> = fetch,
  onProgress?: (progress: VoiceModelDownloadProgress) => void,
): Promise<void> {
  const offer = voiceModelCatalog.find((item) => item.id === id);
  if (!offer) throw new Error("Unknown voice model."); // effect-shape-allow: reject invalid catalog IDs.
  const target = join(root, id);
  if (await lstat(target).catch(missingFile)) {
    if (!(await isManagedInstall(target, id))) {
      const message =
        "That directory already exists and was not installed by Relay. Move it or use /voice add <directory>.";
      throw new Error(message); // effect-shape-allow: never replace files Relay does not own.
    }
    if (await voiceRecognizer(target)) return;
    await rm(target, { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(join(root, ".download-"));
  try {
    if ("repo" in offer) {
      await downloadMlxVoiceFiles(offer, stage, signal, fetchArchive, onProgress);
      await publishVoiceModel(stage, target, id, signal, onProgress);
      return;
    }
    onProgress?.({ phase: "downloading", bytes: 0, totalBytes: offer.archiveBytes });
    const response = await fetchArchive(`${upstream}/${offer.sourceDirectory}.tar.bz2`, { signal });
    if (!response.ok || !response.body) throw new Error(`Voice model download failed (HTTP ${response.status}).`); // effect-shape-allow: report network failure.
    const archive = join(stage, "archive.tar.bz2");
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(
      response.body,
      async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.byteLength;
          if (bytes > offer.archiveBytes) throw new Error("Voice model download exceeded its expected size."); // effect-shape-allow: stop streaming oversized responses to disk.
          hash.update(chunk);
          yield chunk;
          onProgress?.({ phase: "downloading", bytes, totalBytes: offer.archiveBytes });
        }
      },
      createWriteStream(archive, { flags: "wx" }),
      { signal },
    );
    onProgress?.({ phase: "verifying" });
    if (hash.digest("hex") !== offer.sha256) throw new Error("Voice model checksum mismatch."); // effect-shape-allow: reject unknown bytes before extraction.
    onProgress?.({ phase: "extracting" });
    const tar = Bun.spawn(["tar", "-xf", archive, "-C", stage, "--no-same-owner", "--no-same-permissions"], {
      signal,
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await tar.exited) !== 0) throw new Error("Could not extract the voice model archive."); // effect-shape-allow: report extraction failure.
    const model = await findVoiceModel(join(stage, offer.sourceDirectory));
    if (!model) throw new Error("The voice model archive is missing required files."); // effect-shape-allow: do not publish incomplete models.
    const output = join(stage, "model");
    await mkdir(output);
    await Promise.all(model.paths.map((path, index) => rename(path, join(output, model.files[index]!))));
    await publishVoiceModel(output, target, id, signal, onProgress);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function publishVoiceModel(
  output: string,
  target: string,
  id: string,
  signal: AbortSignal,
  onProgress?: (progress: VoiceModelDownloadProgress) => void,
) {
  onProgress?.({ phase: "installing" });
  await Bun.write(join(output, receipt), id);
  signal.throwIfAborted();
  // Reserve the name exclusively before renaming; otherwise POSIX rename can replace an existing empty directory.
  try {
    await mkdir(target);
  } catch (error) {
    if (await isManagedInstall(target, id)) {
      if (await voiceRecognizer(target)) return;
      await rm(target, { recursive: true, force: true });
      await mkdir(target);
    } else {
      throw error; // effect-shape-allow: a concurrently created directory is not ours to replace.
    }
  }
  try {
    signal.throwIfAborted();
    await rename(output, target);
  } catch (error) {
    await rmdir(target).catch(() => {});
    throw error; // effect-shape-allow: remove only our empty reservation and report publication failure.
  }
}

async function downloadMlxVoiceFiles(
  offer: MlxVoiceOffer,
  stage: string,
  signal: AbortSignal,
  fetchFile: (url: string, init: RequestInit) => Promise<Response>,
  onProgress?: (progress: VoiceModelDownloadProgress) => void,
) {
  const totalBytes = mlxModelBytes(offer);
  let downloaded = 0;
  onProgress?.({ phase: "downloading", bytes: downloaded, totalBytes });
  for (const [name, size, digest] of offer.files) {
    signal.throwIfAborted();
    const remotePath = (offer.subdir ? `${offer.subdir}/${name}` : name).split("/").map(encodeURIComponent).join("/");
    const url = `https://huggingface.co/${offer.repo}/resolve/${offer.revision}/${remotePath}`;
    const response = await fetchFile(url, { signal });
    if (!response.ok || !response.body)
      throw new Error(`Voice model download failed for ${name} (HTTP ${response.status}).`); // effect-shape-allow: report download failure without installing partial weights.
    const hash = createHash(digest.length === 64 ? "sha256" : "sha1");
    if (digest.length === 40) hash.update(`blob ${size}\0`);
    let bytes = 0;
    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.byteLength;
          if (bytes > size) throw new Error(`Voice model file ${name} exceeded its pinned size.`); // effect-shape-allow: bound bytes written during a download.
          hash.update(chunk);
          downloaded += chunk.byteLength;
          yield chunk;
          onProgress?.({ phase: "downloading", bytes: downloaded, totalBytes });
        }
      },
      createWriteStream(join(stage, name), { flags: "wx" }),
      { signal },
    );
    if (bytes !== size || hash.digest("hex") !== digest) throw new Error(`Voice model checksum mismatch for ${name}.`); // effect-shape-allow: verify bytes before publishing the model.
  }
  onProgress?.({ phase: "verifying" });
  if (!(await voiceRecognizer(stage))) throw new Error("The MLX download is missing required model files."); // effect-shape-allow: validate the staged layout before publishing.
}

export async function removeVoiceModel(id: string, root = voiceModelRoot()): Promise<void> {
  const path = join(root, id);
  if (voiceModelCatalog.some((item) => item.id === id) && (await isManagedInstall(path, id))) {
    await rm(path, { recursive: true, force: true });
  }
}
