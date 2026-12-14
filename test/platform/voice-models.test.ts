import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadVoiceModel,
  listManagedVoiceModels,
  listVoiceModels,
  removeVoiceModel,
  voiceModelArgs,
  voiceRecognizer,
  voiceModelCatalog,
  type VoiceModelDownloadProgress,
} from "../../src/platform/voice-models";

test("discovers complete Relay models, not staging folders or foreign cache layouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-models-"));
  try {
    expect(await listVoiceModels(join(root, "missing"))).toEqual([]);
    const model = join(root, "parakeet-v2");
    for (const directory of [
      model,
      join(root, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
      join(root, ".download-test"),
    ]) {
      for (const name of ["acoustic.onnx", "prediction.onnx", "fusion.onnx", "vocab.txt"]) {
        await Bun.write(join(directory, name), "fixture");
      }
    }
    const unmanaged = join(root, "parakeet-ultra");
    for (const name of ["acoustic.onnx", "prediction.onnx", "fusion.onnx", "vocab.txt"]) {
      await Bun.write(join(unmanaged, name), "user model");
    }
    await Bun.write(join(model, ".relay-voice-install"), "parakeet-v2");
    expect(await listVoiceModels(root)).toEqual([model]);
    expect(await voiceModelArgs(model)).toContain(`--joiner=${join(model, "fusion.onnx")}`);
    await expect(downloadVoiceModel("parakeet-ultra", AbortSignal.timeout(200), root)).rejects.toThrow(
      "was not installed by Relay",
    );
    await removeVoiceModel("parakeet-ultra", root);
    expect(await Bun.file(join(unmanaged, "vocab.txt")).text()).toBe("user model");
    await rm(join(model, "fusion.onnx"));
    expect(await listVoiceModels(root)).toEqual([]);
    expect(await listManagedVoiceModels(root)).toEqual([model]);
    const retried: string[] = [];
    await expect(
      downloadVoiceModel("parakeet-v2", AbortSignal.timeout(200), root, async (url) => {
        retried.push(url);
        return new Response("corrupted retry");
      }),
    ).rejects.toThrow("checksum mismatch");
    expect(retried).toHaveLength(1);
    expect(await listManagedVoiceModels(root)).toEqual([]);
    expect(await readdir(root)).toContain("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("builds Whisper arguments for an external model, preferring int8 graphs", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-whisper-"));
  try {
    for (const name of [
      "tiny.en-encoder.onnx",
      "tiny.en-encoder.int8.onnx",
      "tiny.en-decoder.onnx",
      "tiny.en-tokens.txt",
    ]) {
      await Bun.write(join(root, name), "fixture");
    }
    expect(await voiceModelArgs(root)).toEqual([
      `--whisper-encoder=${join(root, "tiny.en-encoder.int8.onnx")}`,
      `--whisper-decoder=${join(root, "tiny.en-decoder.onnx")}`,
      `--tokens=${join(root, "tiny.en-tokens.txt")}`,
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a corrupted download without exposing a partial model or leaving staging files", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-download-"));
  try {
    const signal = new AbortController().signal;
    const fetchArchive = async () => new Response("wrong archive");
    const progress: VoiceModelDownloadProgress[] = [];
    await expect(
      downloadVoiceModel("whisper-tiny", signal, root, fetchArchive, (event) => progress.push(event)),
    ).rejects.toThrow("checksum mismatch");
    const totalBytes = voiceModelCatalog.find(({ id }) => id === "whisper-tiny")!;
    if (!("archiveBytes" in totalBytes)) throw new Error("Expected Sherpa archive metadata");
    expect(progress).toEqual([
      { phase: "downloading", bytes: 0, totalBytes: totalBytes.archiveBytes },
      { phase: "downloading", bytes: "wrong archive".length, totalBytes: totalBytes.archiveBytes },
      { phase: "verifying" },
    ]);
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bounds streamed archive bytes even without Content-Length", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-size-"));
  try {
    const offer = voiceModelCatalog.find(({ id }) => id === "parakeet-110m")!;
    if (!("archiveBytes" in offer)) throw new Error("Expected Sherpa archive metadata");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(offer.archiveBytes + 1));
        controller.close();
      },
    });
    const fetchArchive = async () => new Response(stream);
    await expect(downloadVoiceModel(offer.id, AbortSignal.timeout(2000), root, fetchArchive)).rejects.toThrow(
      "expected size",
    );
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pins and verifies MLX model downloads and only discovers complete local checkpoints", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-mlx-model-test-"));
  const offer = voiceModelCatalog.find(({ id }) => id === "qwen3-asr");
  if (!offer || !("repo" in offer)) throw new Error("Expected Qwen3-ASR download metadata");
  const signal = AbortSignal.timeout(2000);
  try {
    const fetched: string[] = [];
    await expect(
      downloadVoiceModel(offer.id, signal, root, async (url) => {
        fetched.push(url);
        return new Response("corrupted file");
      }),
    ).rejects.toThrow("checksum mismatch");
    expect(fetched).toEqual([`https://huggingface.co/${offer.repo}/resolve/${offer.revision}/${offer.files[0]![0]}`]);
    expect(await readdir(root)).toEqual([]);
    const modelDir = join(root, offer.id);
    for (const [name, size] of offer.files) {
      const file = join(modelDir, name);
      const config = JSON.stringify({ model_type: offer.modelType });
      await Bun.write(file, name === "config.json" ? config.padEnd(size) : "");
      if (name !== "config.json") await truncate(file, size);
    }
    await Bun.write(join(modelDir, ".relay-voice-install"), offer.id);
    expect(await voiceRecognizer(modelDir)).toEqual({ backend: "mlx", directory: modelDir, modelType: "qwen3_asr" });
    expect(await listVoiceModels(root)).toEqual([modelDir]);
    await truncate(join(modelDir, "model.safetensors"), 1);
    expect(await voiceRecognizer(modelDir)).toBeUndefined();
    expect(await listVoiceModels(root)).toEqual([]);
    await removeVoiceModel(offer.id, root);
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves MLX subdir URLs and returns model-specific generateOptions", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-mlx-subdir-test-"));
  const signal = AbortSignal.timeout(2000);
  try {
    const oruk = voiceModelCatalog.find(({ id }) => id === "oruk-fourier-2b");
    if (!oruk || !("repo" in oruk)) throw new Error("Expected Oruk Fourier 2B download metadata");
    const fetched: string[] = [];
    await expect(
      downloadVoiceModel(oruk.id, signal, root, async (url) => {
        fetched.push(url);
        return new Response("corrupted file");
      }),
    ).rejects.toThrow("checksum mismatch");
    expect(fetched).toEqual([
      `https://huggingface.co/${oruk.repo}/resolve/${oruk.revision}/mlx/8bit/${oruk.files[0]![0]}`,
    ]);

    for (const [id, expectedModelType, expectedOptions] of [
      ["oruk-fourier-2b", "qwen3_asr", { language: "English" }],
      ["thewhisper-large-v3-turbo", "whisper", { temperature: 0 }],
      ["cohere-transcribe-2.0-nano", "cohere_asr_v2", { language: "en", transcript_mode: "clean" }],
    ] as const) {
      const offer = voiceModelCatalog.find((entry) => entry.id === id);
      if (!offer || !("repo" in offer)) throw new Error(`Expected MLX metadata for ${id}`);
      const modelDir = join(root, offer.id);
      for (const [name, size] of offer.files) {
        const file = join(modelDir, name);
        const config = JSON.stringify({ model_type: offer.modelType });
        await Bun.write(file, name === "config.json" ? config.padEnd(size) : "");
        if (name !== "config.json") await truncate(file, size);
      }
      await Bun.write(join(modelDir, ".relay-voice-install"), offer.id);
      expect(await voiceRecognizer(modelDir)).toEqual({
        backend: "mlx",
        directory: modelDir,
        modelType: expectedModelType,
        generateOptions: expectedOptions,
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lists only speech recognition downloads up to 10 GB", () => {
  expect(voiceModelCatalog.map(({ id }) => id)).toEqual(
    expect.arrayContaining([
      "qwen3-asr",
      "nemotron-streaming",
      "voxtral-realtime",
      "oruk-fourier-2b",
      "thewhisper-large-v3-turbo",
      "cohere-transcribe-2.0-nano",
    ]),
  );
  expect(voiceModelCatalog.some(({ id }) => id === "nemotron-3.5-transcribe")).toBe(false);
  for (const offer of voiceModelCatalog) {
    const bytes = "archiveBytes" in offer ? offer.archiveBytes : offer.files.reduce((sum, [, size]) => sum + size, 0);
    expect(bytes).toBeLessThanOrEqual(10_000_000_000);
  }
});
