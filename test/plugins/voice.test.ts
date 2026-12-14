import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfig } from "../../src/config";
import { mlxVoiceOffers } from "../../src/platform/voice-mlx-models";
import { voiceModelCatalog } from "../../src/platform/voice-models";
import * as localVoice from "../../src/platform/local-voice";
import * as recognitionModels from "../../src/platform/voice-models";
import * as voicePlayback from "../../src/platform/voice-qwen";
import { BUNDLED_RELAY_PLUGINS } from "../../src/plugins/bundled";
import { PluginRunner } from "../../src/plugins/runner";
import { createPluginDialogController } from "../../src/ui/app/plugin-dialogs";
import type { RelayPluginSelectOption } from "../../src/plugins/types";

test("bundled /voice validates and remembers a downloaded model directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-plugin-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const info = { id: "bundled:voice", name: bundle.name, path: bundle.script };
  const notices: string[] = [];
  let selected: string | undefined;
  const dialogChoices: (string | undefined)[] = [];
  const shownDialogs: { title: string; options: readonly RelayPluginSelectOption[] }[] = [];
  let inputResponse: string | undefined;
  let inputDefault: string | undefined;
  const inputs: string[] = [];
  const editorInputs: string[] = [];
  const mediaTool = spyOn(voicePlayback, "requireVoiceMediaTool").mockReturnValue("fixture-ffmpeg");
  const findPython = spyOn(voicePlayback, "findQwenPython").mockResolvedValue("fixture-python");
  const previewDraft = spyOn(voicePlayback, "playVoiceReference").mockResolvedValue(undefined);
  const previewClone = spyOn(voicePlayback, "playQwen").mockResolvedValue(undefined);
  const design = spyOn(voicePlayback, "designQwenVoice").mockImplementation(async (_description, path) => {
    await Bun.write(path, "fixture audio");
  });
  let shown: readonly RelayPluginSelectOption[] = [];
  const startRunner = async () => {
    const runner = new PluginRunner({
      cwd: root,
      toast: (text) => notices.push(text),
      dialogs: {
        confirm: async () => true,
        select: async (_plugin, title, options) => {
          shown = options;
          shownDialogs.push({ title, options });
          return dialogChoices.length ? dialogChoices.shift() : selected;
        },
        input: async (_plugin, _title, _placeholder, options) => {
          inputDefault = options?.defaultValue;
          return inputs.shift() ?? inputResponse;
        },
        editor: async () => editorInputs.shift(),
        clearPlugin: () => {},
      },
    });
    expect(await runner.register({ info, factory: bundle.factory })).toBe(true);
    return runner;
  };
  const context = {
    cwd: root,
    sessionId: null,
    threadId: null,
    running: false,
    userMessageCount: 0,
    waitForIdle: async () => {},
    toast: () => {},
  };
  let runner: PluginRunner | undefined;
  try {
    runner = await startRunner();
    const command = runner.commands.find("voice")!.command;
    const model = join(root, "my custom model");
    await mkdir(model);
    await command.run("add my custom model", context);
    expect(notices.at(-1)).toContain("Expected a complete supported Sherpa or MLX");
    for (const file of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
      await Bun.write(join(model, file), "fixture");
    }
    dialogChoices.push("stt", "models", "add", undefined, undefined, "done");
    inputs.push("my custom model");
    await command.run("settings", context);
    expect(shownDialogs.slice(-6).map(({ title }) => title)).toEqual([
      "Voice settings",
      "Speech-to-text settings",
      "Speech-to-text models",
      "Speech-to-text models",
      "Speech-to-text settings",
      "Voice settings",
    ]);
    expect(notices.at(-1)).toBe("Added voice model: my custom model");
    runner.dispose();
    runner = await startRunner();
    await runner.commands.find("voice")!.command.run("models", context);
    expect(shown).toContainEqual({
      value: model,
      label: "my custom model (selected)",
      description: "Local Sherpa model · <1 MB",
    });
    expect(shown).toContainEqual({
      value: "download-catalog:qwen3-asr",
      label: "Qwen3-ASR (0.6B, 8-bit) (not downloaded)",
      description: "Multilingual · ~1.0 GB · select to download",
    });
    expect(shown).toContainEqual({
      value: "download-catalog:nemotron-streaming",
      label: "Nemotron 3.5 ASR Streaming (0.6B, 8-bit) (not downloaded)",
      description: "Multilingual (32+ locales) · ~760 MB · select to download",
    });
    expect(shown).toContainEqual({
      value: "download-catalog:voxtral-realtime",
      label: "Voxtral Mini Realtime (4B, 4-bit) (not downloaded)",
      description: "Multilingual · ~3.2 GB · select to download",
    });
    expect(shown.some((option) => (typeof option === "string" ? option : option.value) === "download")).toBe(false);
    expect(shown.slice(-2)).toMatchObject([{ value: "add" }, { value: "remove" }]);
    const catalogNamedDir = join(root, "config", "relay", "voice", "models", "whisper-tiny");
    for (const name of ["spectrogram.onnx", "sequence.onnx", "vocab.txt"]) {
      await Bun.write(join(catalogNamedDir, name), "user model");
    }
    await runner.commands.find("voice")!.command.run(`add ${catalogNamedDir}`, context);
    dialogChoices.push("remove", catalogNamedDir);
    await runner.commands.find("voice")!.command.run("models", context);
    expect(notices.at(-1)).toContain("Removed voice model");
    expect(await Bun.file(join(catalogNamedDir, "vocab.txt")).text()).toBe("user model");
    const originalProbe = recognitionModels.voiceRecognizer;
    const unreadable = spyOn(recognitionModels, "voiceRecognizer").mockImplementation(async (path) => {
      if (path === model) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
      return originalProbe(path);
    });
    try {
      dialogChoices.push("remove", model);
      await runner.commands.find("voice")!.command.run("models", context);
      expect(shownDialogs.at(-2)?.options).toContainEqual({
        value: "remove",
        label: "Remove a model…",
        description: "Includes 1 unavailable local registration",
      });
    } finally {
      unreadable.mockRestore();
    }
    expect(notices.at(-1)).toBe("Removed voice model: my custom model");
    expect(await Bun.file(join(model, "tokens.txt")).exists()).toBe(true);
    await runner.commands.find("voice")!.command.run("models", context);
    expect(shown.at(-1)).toMatchObject({ value: "add" });
    expect(shown.length).toBe(voiceModelCatalog.length + 1);
    await runner.commands.find("voice")!.command.run("noise on", context);
    expect(notices.at(-1)).toContain("Mic noise reduction on.");
    expect(notices.at(-1)).toContain("steady fan or AC noise");
    expect(notices.at(-1)).toContain("Does not cancel speaker echo or remove other voices");
    expect(notices.at(-1)).toContain("Requires FFmpeg with afftdn");
    expect(notices.at(-1)).toContain("/voice noise off");
    const replyCommands = runner.commands.find("voice")!.command;
    dialogChoices.push(
      "stt",
      "transcript",
      "vocabulary",
      undefined, // Esc from Transcript processing -> Speech-to-text settings
      undefined, // Esc from Speech-to-text settings -> Voice settings
      "tts",
      "speed",
      "custom",
      undefined, // Esc from Speech speed -> Text-to-speech settings
      "replies",
      "off",
      undefined, // Esc from Text-to-speech settings -> Voice settings
      "done",
    );
    editorInputs.push("row vo => Rovo");
    await replyCommands.run("settings", context);
    expect(notices).toContain("Transcript settings saved.");
    expect(notices.at(-1)).toBe("Spoken replies off");
    expect(shownDialogs.slice(-5).map(({ title }) => title)).toEqual([
      "Speech speed",
      "Text-to-speech settings",
      "Spoken replies",
      "Text-to-speech settings",
      "Voice settings",
    ]);
    dialogChoices.push("stt", "auto-submit", "off", undefined, "done");
    await replyCommands.run("settings", context);
    expect(shownDialogs.at(-3)?.title).toBe("Auto-submit transcripts");
    expect(shownDialogs.at(-2)?.options).toContainEqual(
      expect.objectContaining({ value: "auto-submit", label: "Auto-submit transcripts · Off" }),
    );
    await replyCommands.run("transcript", context);
    expect(shown).toContainEqual(
      expect.objectContaining({ value: "vocabulary", label: "Vocabulary replacements · 1" }),
    );

    dialogChoices.push("pause", "custom", "custom");
    inputs.push("99", "200");
    await replyCommands.run("transcript", context);
    expect(inputDefault).toBe("500");
    expect(notices).toContain("Enter a whole number of milliseconds between 100 and 5000.");
    await replyCommands.run("transcript", context);
    expect(shown).toContainEqual(expect.objectContaining({ value: "pause", label: "Turn stitching · 200 ms pause" }));

    await replyCommands.run("speed 1.18", context);
    expect(notices.at(-1)).toBe("Speaking speed: 1.18×");
    await replyCommands.run("speed 3", context);
    expect(notices.at(-1)).toContain("0.5 to 2");
    selected = "warm";
    await replyCommands.run("tone", context);
    expect(shown).toContainEqual({ value: "warm", label: "Warm", description: "Friendly and encouraging" });
    expect(notices.at(-1)).toContain("Warm. This does not change vocal pitch");
    await replyCommands.run("tone mysterious", context);
    expect(notices.at(-1)).toContain("natural, warm, direct, formal, or custom");

    selected = "custom";
    inputResponse = " Calm, curious, and plainspoken. ";
    await replyCommands.run("tone", context);
    expect(shown).toContainEqual({
      value: "custom",
      label: "Custom",
      description: "Describe how the agent should word its replies",
    });
    expect(notices.at(-1)).toContain("Custom. This does not change vocal pitch");

    inputResponse = " 1.37 ";
    await replyCommands.run("speed", context);
    expect(shown).toContainEqual({ value: "custom", label: "Custom · 0.5–2×" });
    expect(inputDefault).toBe("1.18");
    expect(notices.at(-1)).toBe("Speaking speed: 1.37×");
    await replyCommands.run("synthesis 1.7b", context);
    await replyCommands.run("delivery Calm and unhurried", context);
    expect(notices.at(-1)).toContain("Applies only to 1.7B built-in voices");
    const languageDialog = shownDialogs.length;
    dialogChoices.push("japanese", "", "english", "ryan");
    await replyCommands.run("speaker", context);
    expect(shownDialogs[languageDialog]?.options).toContainEqual({ value: "english", label: "English" });
    expect(shownDialogs[languageDialog + 1]?.options).toMatchObject([{ value: "" }, { value: "ono_anna" }]);
    expect(notices.at(-1)).toBe("Speaker: Ryan");
    inputs.push("Calm narrator", "Low and measured", "0.7");
    dialogChoices.push("temperature", "generate", "test-clone", "accept");
    await replyCommands.run("design", context);
    expect(design).toHaveBeenCalledTimes(1);
    expect(design.mock.calls[0]?.[4]).toMatchObject({
      temperature: 0.7,
      sample: "One has a moral responsibility to disobey unjust laws -- Martin Luther King Jr",
    });
    expect(previewDraft).toHaveBeenCalledTimes(1);
    expect(previewClone.mock.calls[0]?.[1]).toMatchObject({
      size: "1.7b",
      reference: previewDraft.mock.calls[0]?.[0],
      referenceText: voicePlayback.designSample,
    });
    expect(notices.at(-1)).toContain("Saved and selected Calm narrator");
    runner.dispose();
    runner = await startRunner();
    const savedCommands = runner.commands.find("voice")!.command;
    await savedCommands.run("status", context);
    expect(notices.at(-1)).toContain("auto-submit off");
    expect(notices.at(-1)).toContain("Mic: Inactive · Spoken replies off");
    expect(notices.at(-1)).toContain("Qwen3-TTS 1.7B Base · Calm narrator · 1.37× · Custom wording");
    dialogChoices.push(undefined);
    await savedCommands.run("transcript", context);
    expect(shown).toContainEqual(expect.objectContaining({ value: "pause", label: "Turn stitching · 200 ms pause" }));
    dialogChoices.push(undefined);
    await savedCommands.run("speaker Calm narrator", context);
    const saved = shown[0];
    expect(saved).toMatchObject({ label: "Calm narrator (selected)" });
    expect(typeof saved).toBe("object");
    if (!saved || typeof saved === "string") throw new Error("Expected a saved design");
    const manifest = join(root, "config", "relay", "voice", "designed-speakers", saved.value, "design.json");
    const initial = await Bun.file(manifest).text();
    const frenchDelivery = "English with a noticeable French accent";
    dialogChoices.push("generate", "discard");
    await savedCommands.run(`delivery ${frenchDelivery}`, context);
    expect(design.mock.calls.at(-1)?.[0]).toBe(frenchDelivery);
    expect(await Bun.file(manifest).text()).toBe(initial);
    dialogChoices.push(saved.value, "generate", "preview", "discard");
    inputs.push("Unaccepted narrator", "A brighter draft");
    await savedCommands.run("edit-speaker", context);
    expect(await Bun.file(manifest).text()).toBe(initial);
    expect(previewDraft).toHaveBeenCalledTimes(4);
    expect(previewDraft.mock.calls[2]?.[0]).toBe(previewDraft.mock.calls[3]?.[0]);
    design.mockImplementationOnce(async (_description, path) => {
      await Bun.write(path, "fixture audio");
      await savedCommands.run("speaker default", context);
    });
    dialogChoices.push("generate", "accept");
    await savedCommands.run(`delivery ${frenchDelivery}`, context);
    expect(notices.at(-1)).toBe("Saved delivery for Calm narrator.");
    await savedCommands.run("status", context);
    expect(notices.at(-1)).toContain("1.7B CustomVoice · aiden");
    const updated = await Bun.file(manifest).json();
    expect(updated).toMatchObject({
      label: "Calm narrator",
      description: frenchDelivery,
      settings: { temperature: 0.7 },
    });
    expect(updated.reference).not.toBe(JSON.parse(initial).reference);
    dialogChoices.push(saved.value);
    await savedCommands.run("forget-speaker", context);
    expect(notices.at(-1)).toBe("Removed Calm narrator.");
    await savedCommands.run("status", context);
    expect(notices.at(-1)).toContain("Qwen3-TTS 1.7B CustomVoice · aiden");
    const designing = Promise.withResolvers<void>();
    design.mockImplementationOnce(async (_description, path, _python, signal) => {
      await Bun.write(path, "partial audio");
      designing.resolve();
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    inputs.push("Cancelled narrator", "Speak deliberately");
    dialogChoices.push("generate");
    const generation = savedCommands.run("design", context);
    await designing.promise;
    await savedCommands.run("cancel-design", context);
    await generation;
    expect(notices.at(-1)).toBe("Voice design cancelled.");
    await savedCommands.run("speaker Cancelled narrator", context);
    expect(notices.at(-1)).toBe("No matching Qwen3-TTS speakers.");
  } finally {
    runner?.dispose();
    mediaTool.mockRestore();
    findPython.mockRestore();
    design.mockRestore();
    previewDraft.mockRestore();
    previewClone.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});

test("voice models downloads default models on first selection with above-editor progress and reports failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-download-ui-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const notices: string[] = [];
  const reports: string[] = [];
  const confirms: boolean[] = [false, true];
  const choices: (string | undefined)[] = ["download-catalog:parakeet-v2", "download-catalog:parakeet-v2"];
  const runner = new PluginRunner({
    cwd: root,
    toast: (text) => notices.push(text),
    chat: {
      addBlock: (_plugin, block) => {
        reports.push(block.content);
        return "download-report";
      },
      userMessageCount: () => 0,
    },
    dialogs: {
      confirm: async () => confirms.shift() ?? false,
      select: async () => choices.shift(),
      input: async () => undefined,
      editor: async () => undefined,
      clearPlugin: () => {},
    },
  });
  const pendingResponse = Promise.withResolvers<Response>();
  const requests: string[] = [];
  const mockFetch = Object.assign(
    (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2")) return pendingResponse.promise;
      return Promise.resolve(new Response(null, { status: 404 }));
    },
    { preconnect: fetch.preconnect },
  );
  const fetchStub = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
  const lines = () =>
    runner.slots.widgets("aboveEditor").flatMap(({ widget }) => widget.render().map(({ text }) => text));
  const waitFor = async (ready: () => boolean) => {
    const end = performance.now() + 1500;
    while (!ready() && performance.now() < end) await Bun.sleep(5);
    expect({ ready: ready(), lines: ready() ? [] : lines(), requests }).toMatchObject({ ready: true });
  };
  let activeDownload: Promise<unknown> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  try {
    const info = { id: "bundled:voice", name: bundle.name, path: bundle.script };
    expect(await runner.register({ info, factory: bundle.factory })).toBe(true);
    const command = runner.commands.find("voice")!.command;
    const context = {
      cwd: root,
      sessionId: null,
      threadId: null,
      running: false,
      userMessageCount: 0,
      waitForIdle: async () => {},
      toast: () => {},
    };
    // Declining confirmation cancels the first-time download
    await command.run("models", context);
    expect(requests).toEqual([]);
    expect(lines()).toEqual([]);

    // Confirming starts the download with an above-editor progress widget and reports checksum failure in chat
    activeDownload = Promise.resolve(command.run("models", context));
    await waitFor(() => requests.length === 1);
    expect(lines()).toEqual([
      "Downloading voice model · Parakeet v2 (English)",
      "parakeet-v2: Downloading 0% (0.0 MiB)",
    ]);
    const initialWidget = runner.slots.widgets("aboveEditor")[0]!.widget;
    pendingResponse.resolve(
      new Response(
        new ReadableStream({
          start: (controller) => {
            streamController = controller;
          },
        }),
      ),
    );
    streamController!.enqueue(new Uint8Array(1024 * 1024));
    await waitFor(() => lines().some((line) => line.includes("parakeet-v2: Downloading 0% (1.0 MiB)")));
    expect(initialWidget.render()[1]?.text).toContain("0.0 MiB");
    expect(runner.slots.widgets("aboveEditor")[0]!.widget).not.toBe(initialWidget);
    streamController!.close();
    streamController = undefined;
    await activeDownload;
    expect(lines()).toEqual([]);
    expect(notices.at(-1)).toContain("Voice model download failed for Parakeet v2 (English). See chat for details.");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("parakeet-v2: Voice model checksum mismatch");
  } finally {
    streamController?.close();
    pendingResponse.resolve(new Response(null, { status: 503 }));
    await activeDownload;
    runner.dispose();
    fetchStub.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});

test("speaker picker plays only a settled highlight at the saved speed and cancels it on navigation", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-speaker-preview-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const findPython = spyOn(voicePlayback, "findQwenPython").mockResolvedValue("fixture-python");
  const which = spyOn(Bun, "which").mockReturnValue("fixture-ffmpeg");
  const firstExit = Promise.withResolvers<void>();
  const playback = spyOn(voicePlayback, "playQwen").mockImplementation(
    async (_sample, options, _python, _player, signal) => {
      if (options.speaker === "serena") return firstExit.promise;
      if (signal.aborted) return;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  );
  const dialogs = createPluginDialogController();
  const notices: string[] = [];
  const runner = new PluginRunner({ cwd: root, dialogs, toast: (text) => notices.push(text) });
  let picker: Promise<unknown> | undefined;
  try {
    expect(
      await runner.register({
        info: { id: "bundled:voice", name: bundle.name, path: bundle.script },
        factory: bundle.factory,
      }),
    ).toBe(true);
    const command = runner.commands.find("voice")!.command;
    const context = {
      cwd: root,
      threadId: null,
      sessionId: null,
      running: false,
      userMessageCount: 0,
      waitForIdle: async () => {},
      toast: () => {},
    };
    await command.run("speed 1.19", context);
    picker = Promise.resolve(command.run("speaker chinese", context));
    const deadline = performance.now() + 1000;
    while (!dialogs.current() && performance.now() < deadline) await Bun.sleep(1);
    expect(dialogs.current()).toMatchObject({ kind: "select", selectedIndex: 0 });
    expect(playback).not.toHaveBeenCalled();
    dialogs.handleKey({ name: "down" });
    const playbackDeadline = performance.now() + 1500;
    while (!playback.mock.calls.length && performance.now() < playbackDeadline) await Bun.sleep(5);
    expect(playback).toHaveBeenCalledTimes(1);
    const [, options, , , signal] = playback.mock.calls[0]!;
    expect(options).toMatchObject({ speaker: "serena", speed: 1.19 });
    expect(signal.aborted).toBe(false);
    dialogs.handleKey({ name: "down" });
    expect(signal.aborted).toBe(true);
    await Bun.sleep(450);
    expect(playback).toHaveBeenCalledTimes(1); // The interrupted sample has not exited yet.
    firstExit.resolve();
    const nextDeadline = performance.now() + 1000;
    while (playback.mock.calls.length < 2 && performance.now() < nextDeadline) await Bun.sleep(5);
    expect(playback).toHaveBeenCalledTimes(2);
    const [, nextOptions, , , nextSignal] = playback.mock.calls[1]!;
    expect(nextOptions.speaker).toBe("uncle_fu");
    dialogs.cancelActive();
    await picker;
    expect(nextSignal.aborted).toBe(true);
    await command.run("status", context);
    expect(notices.at(-1)).toContain("CustomVoice · aiden · 1.19×");
  } finally {
    firstExit.resolve();
    dialogs.cancelActive();
    await picker;
    runner.dispose();
    findPython.mockRestore();
    which.mockRestore();
    playback.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});

test("voice test exposes model progress and keeps a playback failure in chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-test-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const findPython = spyOn(voicePlayback, "findQwenPython").mockResolvedValue("fixture-python");
  const media = spyOn(voicePlayback, "requireVoiceMediaTool").mockReturnValue("fixture-player");
  const play = spyOn(voicePlayback, "playQwen").mockImplementation(
    async (_text, _options, _python, _player, _signal, onProgress) => {
      onProgress?.({ phase: "downloading", model: voicePlayback.qwenModel("0.6b", "CustomVoice") });
      entered.resolve();
      await release.promise;
      throw new Error("Could not download checkpoint: offline");
    },
  );
  const reports: string[] = [];
  const runner = new PluginRunner({
    cwd: root,
    chat: {
      addBlock: (_plugin, block) => {
        reports.push(block.content);
        return "report";
      },
      userMessageCount: () => 0,
    },
  });
  let work: Promise<unknown> | undefined;
  try {
    expect(
      await runner.register({
        info: { id: "bundled:voice", name: bundle.name, path: bundle.script },
        factory: bundle.factory,
      }),
    ).toBe(true);
    const command = runner.commands.find("voice")!.command;
    const context = {
      cwd: root,
      threadId: "thread",
      sessionId: null,
      running: false,
      userMessageCount: 0,
      waitForIdle: async () => {},
      toast: () => {},
    };
    await command.run("language french", context);
    work = Promise.resolve(command.run("test", context));
    await entered.promise;
    expect(play.mock.calls[0]?.[0]).toContain("Bonjour");
    expect(play.mock.calls[0]?.[1].language).toBe("french");
    expect(
      runner.slots
        .editorStatusSegments()
        .some((item) => JSON.stringify(item).includes("Downloading Qwen 0.6B-CustomVoice")),
    ).toBe(true);
    release.resolve();
    await work;
    expect(reports[0]).toContain("Voice playback failed: Could not download checkpoint: offline");
    expect(
      runner.slots.editorStatusSegments().some((item) => JSON.stringify(item).includes("Voice playback failed")),
    ).toBe(true);
    const second = Promise.withResolvers<AbortSignal>();
    play.mockImplementationOnce(async (_text, _options, _python, _player, signal) => {
      second.resolve(signal);
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    work = Promise.resolve(command.run("test", context));
    const signal = await second.promise;
    await command.run("off", context);
    expect(signal.aborted).toBe(true);
    await work;
    expect(reports).toHaveLength(1);
  } finally {
    release.resolve();
    await work;
    runner.dispose();
    play.mockRestore();
    media.mockRestore();
    findPython.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});

test("missing voice tools keep a copyable setup popup open until dismissed", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-setup-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const command = "uv tool install --with 'mlx-audio==0.6.10' mlx-lm";
  const mediaTool = spyOn(voicePlayback, "requireVoiceMediaTool").mockReturnValue("fixture-ffmpeg");
  const findPython = spyOn(voicePlayback, "findQwenPython").mockRejectedValue(
    new voicePlayback.VoiceSetupError("Speech runtime missing.", "Install MLX Audio with uv:", command),
  );
  const copy = spyOn(voicePlayback, "copyVoiceSetupText").mockResolvedValue(true);
  const dialogs = createPluginDialogController();
  const runner = new PluginRunner({ cwd: root, dialogs });
  let pending: Promise<unknown> | undefined;
  const waitForMessage = async (substring: string) => {
    const deadline = performance.now() + 1500;
    while (performance.now() < deadline) {
      const state = dialogs.current();
      if (state?.kind === "confirm" && state.message.includes(substring)) return state;
      await Bun.sleep(5);
    }
    throw new Error(`Expected setup popup with ${substring}`);
  };
  try {
    expect(
      await runner.register({
        info: { id: "bundled:voice", name: bundle.name, path: bundle.script },
        factory: bundle.factory,
      }),
    ).toBe(true);
    const invoke = runner.commands.find("voice")!.command;
    pending = Promise.resolve(
      invoke.run("speaker english", {
        cwd: root,
        threadId: null,
        sessionId: null,
        running: false,
        userMessageCount: 0,
        waitForIdle: async () => {},
        toast: () => {},
      }),
    );
    const popup = await waitForMessage(command);
    expect(popup).toMatchObject({ title: "Voice setup required", confirmLabel: "Copy command", cancelLabel: "Close" });
    expect(popup.expiresAt).toBeUndefined();
    expect(copy).not.toHaveBeenCalled();
    dialogs.handleKey({ name: "y", sequence: "y" });
    expect((await waitForMessage("Copied to clipboard.")).message).toContain(command);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls[0]?.[0]).toBe(command);
    dialogs.cancelActive();
    await pending;
    expect(dialogs.current()).toBeNull();
  } finally {
    dialogs.cancelActive();
    await pending;
    runner.dispose();
    copy.mockRestore();
    findPython.mockRestore();
    mediaTool.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});

test("switches TTS engines and exposes per-model voices, options, and test samples", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-tts-engines-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const notices: string[] = [];
  const dialogChoices: (string | undefined)[] = [];
  const inputs: (string | undefined)[] = [];
  const shownDialogs: { title: string; options: readonly RelayPluginSelectOption[] }[] = [];
  const findPython = spyOn(voicePlayback, "findQwenPython").mockResolvedValue("fixture-python");
  const play = spyOn(voicePlayback, "playQwen").mockResolvedValue(undefined);
  const runner = new PluginRunner({
    cwd: root,
    toast: (text) => notices.push(text),
    dialogs: {
      confirm: async () => true,
      select: async (_plugin, title, options) => {
        shownDialogs.push({ title, options });
        return dialogChoices.shift();
      },
      input: async () => inputs.shift(),
      editor: async () => undefined,
      clearPlugin: () => {},
    },
  });
  const context = {
    cwd: root,
    sessionId: null,
    threadId: null,
    running: false,
    userMessageCount: 0,
    waitForIdle: async () => {},
    toast: () => {},
  };
  try {
    expect(
      await runner.register({
        info: { id: "bundled:voice", name: bundle.name, path: bundle.script },
        factory: bundle.factory,
      }),
    ).toBe(true);
    const command = runner.commands.find("voice")!.command;

    // Tiny Voca: 8 voices + pitchShift, pitchRange & inter-sentence pause
    await command.run("synthesis tiny-voca", context);
    expect(notices.at(-1)).toContain("Tiny Voca English");
    dialogChoices.push("nm2");
    await command.run("speaker", context);
    expect(shownDialogs.at(-1)?.title).toBe("Tiny Voca English voices");
    expect(notices.at(-1)).toBe("Speaker: News (M)");
    dialogChoices.push("pitchShift", "custom");
    inputs.push("1.5");
    await command.run("tts-options", context);
    dialogChoices.push("pitchRange", "1.25");
    await command.run("tts-options", context);
    dialogChoices.push("pauseMs", "200");
    await command.run("tts-options", context);
    await command.run("status", context);
    expect(notices.at(-1)).toContain(
      "Tiny Voca English · News (M) (nm2) · 1× · pitch +1.5 st · range 1.25× · pause 200 ms",
    );
    await command.run("test", context);
    expect(play.mock.calls.at(-1)?.[1]).toMatchObject({
      engine: "tiny-voca",
      speaker: "nm2",
      pitchShift: 1.5,
      pitchRange: 1.25,
      pauseMs: 200,
    });

    // Grouped top-level Voice settings + model-scoped sub-menus + Esc-back traversal
    await command.run("synthesis 0.6b", context);
    dialogChoices.push("tts", undefined, undefined);
    await command.run("settings", context);
    expect(shownDialogs.at(-3)?.title).toBe("Voice settings");
    expect(shownDialogs.at(-3)?.options.map((o) => (typeof o === "string" ? o : o.value))).toEqual([
      "stt",
      "tts",
      "audio",
      "test",
      "status",
      "done",
    ]);
    const qwen06Values = shownDialogs.at(-2)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(shownDialogs.at(-2)?.title).toBe("Text-to-speech settings");
    expect(shownDialogs.at(-1)?.title).toBe("Voice settings");
    expect(qwen06Values).toContain("language");
    expect(qwen06Values).toContain("custom-voices");
    expect(qwen06Values).toContain("tts-options");
    expect(qwen06Values).not.toContain("delivery");

    // Qwen3-TTS sampling (temperature, top-p, top-k, repetition penalty) & streaming chunk controls
    dialogChoices.push("temperature");
    inputs.push("0.75");
    await command.run("tts-options", context);
    expect(shownDialogs.at(-1)?.options).toContainEqual(
      expect.objectContaining({
        value: "temperature",
        description: expect.stringContaining("randomness"),
      }),
    );
    dialogChoices.push("topP");
    inputs.push("0.92");
    await command.run("tts-options", context);
    dialogChoices.push("topK");
    inputs.push("35");
    await command.run("tts-options", context);
    dialogChoices.push("repetitionPenalty");
    inputs.push("1.15");
    await command.run("tts-options", context);
    dialogChoices.push("streamingInterval", "2");
    await command.run("tts-options", context);
    await command.run("status", context);
    expect(notices.at(-1)).toContain("temp 0.75 · top-p 0.92 · top-k 35 · rep 1.15 · chunk 2 s");
    await command.run("test", context);
    expect(play.mock.calls.at(-1)?.[1]).toMatchObject({
      engine: "qwen",
      temperature: 0.75,
      topP: 0.92,
      topK: 35,
      repetitionPenalty: 1.15,
      streamingInterval: 2,
    });
    dialogChoices.push("stream", "off");
    await command.run("tts-options", context);
    await command.run("status", context);
    expect(notices.at(-1)).toContain("stream off");
    dialogChoices.push("reset");
    await command.run("tts-options", context);
    expect(notices.at(-1)).toBe("Qwen3-TTS sampling and streaming reset to defaults.");

    await command.run("synthesis 1.7b", context);
    dialogChoices.push("tts", undefined, undefined);
    await command.run("settings", context);
    const qwen17Values = shownDialogs.at(-2)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(qwen17Values).toContain("delivery");

    // Non-Nemotron transcript menu hides the Nemotron 3.5 Transcribe option
    dialogChoices.push(undefined);
    await command.run("transcript", context);
    const nonNemotronTranscript = shownDialogs.at(-1)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(nonNemotronTranscript).not.toContain("nemotron");

    // Adding a local copy of the supported nemotron-3.5-transcribe checkpoint reveals its Transcript option
    const nemotronOffer = mlxVoiceOffers.find(({ id }) => id === "nemotron-3.5-transcribe")!;
    const nemotronDir = join(root, "nemotron-3.5-local");
    await mkdir(nemotronDir, { recursive: true });
    for (const [name, size] of nemotronOffer.files) {
      const file = join(nemotronDir, name);
      if (name === "config.json") {
        await Bun.write(file, JSON.stringify({ model_type: nemotronOffer.modelType }).padEnd(size));
      } else {
        await Bun.write(file, "");
        await truncate(file, size);
      }
    }
    await command.run(`add ${nemotronDir}`, context);
    dialogChoices.push(undefined);
    await command.run("transcript", context);
    const nemotronTranscript = shownDialogs.at(-1)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(nemotronTranscript).toContain("nemotron");

    // Nested Qwen settings -> Sampling & streaming omits duplicate language/delivery rows
    dialogChoices.push("tts", "tts-options", undefined, undefined, undefined);
    await command.run("settings", context);
    const nestedQwenValues = shownDialogs.at(-3)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(shownDialogs.at(-3)?.title).toBe("Qwen3-TTS sampling & streaming");
    expect(nestedQwenValues).not.toContain("language");
    expect(nestedQwenValues).not.toContain("delivery");
    expect(nestedQwenValues).toContain("temperature");

    // Kokoro: language-grouped voices + voice blending + French sample + non-Qwen command guards
    await command.run("synthesis kokoro", context);
    await command.run("language english", context);
    expect(notices.at(-1)).toContain("only applies to Qwen3-TTS");
    await command.run("delivery calm", context);
    expect(notices.at(-1)).toContain("only applies to Qwen3-TTS");
    dialogChoices.push("tts", undefined, undefined);
    await command.run("settings", context);
    const kokoroSettingsValues = shownDialogs.at(-2)!.options.map((o) => (typeof o === "string" ? o : o.value));
    expect(kokoroSettingsValues).not.toContain("language");
    expect(kokoroSettingsValues).not.toContain("delivery");
    expect(kokoroSettingsValues).toContain("tts-options");
    expect(kokoroSettingsValues).not.toContain("custom-voices");
    dialogChoices.push("f", "ff_siwis");
    await command.run("speaker", context);
    expect(notices.at(-1)).toBe("Speaker: Siwis (F)");
    dialogChoices.push("blendVoice", "af_bella", "blendWeight", "0.25");
    await command.run("tts-options", context);
    await command.run("status", context);
    expect(notices.at(-1)).toContain("Kokoro 82M · Siwis (F) (ff_siwis) · 1× · blend Bella (F) (25%)");
    await command.run("test", context);
    expect(play.mock.calls.at(-1)?.[0]).toContain("Bonjour");
    expect(play.mock.calls.at(-1)?.[1]).toMatchObject({
      engine: "kokoro",
      speaker: "ff_siwis",
      blendVoice: "af_bella",
      blendWeight: 0.25,
    });

    // Nano Edge: English accent picker + seed, voice blending, noise & creak scales in one session
    await command.run("synthesis nano-edge", context);
    dialogChoices.push("b", "bm_george");
    await command.run("speaker", context);
    expect(notices.at(-1)).toBe("Speaker: George (M)");
    dialogChoices.push("seed", "blendVoice", "bf_emma", "blendWeight", "0.75", "noiseScale", "creakScale");
    inputs.push("42", "0.6", "1.3");
    await command.run("tts-options", context);
    await command.run("status", context);
    expect(notices.at(-1)).toContain(
      "Nano Edge TTS · George (M) (bm_george) · 1× · blend Emma (F) (75%) · seed 42 · noise 0.6 · creak 1.3",
    );
    await command.run("test", context);
    expect(play.mock.calls.at(-1)?.[1]).toMatchObject({
      engine: "nano-edge",
      speaker: "bm_george",
      seed: 42,
      blendVoice: "bf_emma",
      blendWeight: 0.75,
      noiseScale: 0.6,
      creakScale: 1.3,
    });

    // Audio8: sampling vs greedy, seed, and local reference audio zero-shot cloning (including path retry)
    await command.run("synthesis audio8", context);
    dialogChoices.push("temperature", "topK", "seed");
    inputs.push("0.85", "40", "1337");
    await command.run("tts-options", context);
    dialogChoices.push("tts", undefined, undefined);
    await command.run("settings", context);
    expect(shownDialogs.at(-2)?.options).toContainEqual(
      expect.objectContaining({
        value: "tts-options",
        label: "Audio8 decoding & cloning",
        description: "Sampling · temp 0.85 · top-p 0.9 · top-k 40 · seed 1337",
      }),
    );
    await command.run("status", context);
    expect(notices.at(-1)).toContain(
      "Audio8 Realistic Air · default (no reference) · 1× · temp 0.85 · top-k 40 · seed 1337",
    );
    const localRefPath = join(root, "clone-sample.wav");
    await Bun.write(localRefPath, "RIFFfixture");
    dialogChoices.push("choose-local");
    inputs.push("missing-typo.wav", "clone-sample.wav", "Hello from my reference recording.");
    await command.run("speaker", context);
    expect(notices.at(-1)).toBe("Audio8 local reference: clone-sample.wav");
    dialogChoices.push("mode", "greedy");
    await command.run("tts-options", context);
    expect(notices.at(-1)).toBe("Audio8 decoding mode: greedy");
    await command.run("status", context);
    expect(notices.at(-1)).toContain(
      "Audio8 Realistic Air (Cloned) · local:clone-sample.wav · 1× · greedy · seed 1337",
    );
    await command.run("test", context);
    expect(play.mock.calls.at(-1)?.[1]).toMatchObject({
      engine: "audio8",
      doSample: false,
      seed: 1337,
      reference: localRefPath,
      referenceText: "Hello from my reference recording.",
      temperature: 0.85,
      topP: 0.9,
      topK: 40,
    });

    // Audio output device selection: system default vs manual device
    const outputs = spyOn(localVoice, "listVoiceOutputDevices").mockResolvedValue([
      { name: "MacBook Pro Speakers", isDefault: true },
      { name: "USB DAC Headphones", isDefault: false },
    ]);
    try {
      dialogChoices.push("USB DAC Headphones");
      await command.run("output", context);
      expect(shownDialogs.at(-1)?.title).toBe("Audio output (speaker)");
      expect(shownDialogs.at(-1)?.options).toContainEqual(
        expect.objectContaining({
          value: "",
          label: "System default (selected)",
          description: "Follow macOS default (MacBook Pro Speakers)",
        }),
      );
      expect(notices.at(-1)).toBe("Audio output: USB DAC Headphones");
      await command.run("status", context);
      expect(notices.at(-1)).toContain("Output: USB DAC Headphones");
      await command.run("test", context);
      expect(play.mock.calls.at(-1)?.[1]).toMatchObject({ outputDevice: "USB DAC Headphones" });
      await command.run("output default", context);
      expect(notices.at(-1)).toBe("Audio output: system default");
      await command.run("test", context);
      expect(play.mock.calls.at(-1)?.[1]?.outputDevice).toBeUndefined();
    } finally {
      outputs.mockRestore();
    }

    // Per-model STT options in Speech-to-text settings & /voice stt-options
    const installMockMlxOffer = async (offerId: string) => {
      const offer = mlxVoiceOffers.find(({ id }) => id === offerId)!;
      const dir = join(root, `local-${offerId}`);
      await mkdir(dir, { recursive: true });
      for (const [name, size] of offer.files) {
        const file = join(dir, name);
        if (name === "config.json") {
          await Bun.write(file, JSON.stringify({ model_type: offer.modelType }).padEnd(size));
        } else {
          await Bun.write(file, "");
          await truncate(file, size);
        }
      }
      await command.run(`add ${dir}`, context);
    };

    await installMockMlxOffer("cohere-transcribe-2.0-nano");
    dialogChoices.push("stt", undefined, undefined);
    await command.run("settings", context);
    expect(shownDialogs.at(-2)?.options).toContainEqual(
      expect.objectContaining({
        value: "stt-options",
        label: "Cohere Transcribe options",
        description: "Mode: clean · Language: en",
      }),
    );
    dialogChoices.push("mode", "verbatim");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Cohere transcript mode: verbatim");
    dialogChoices.push("language", "auto");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Cohere language: auto");

    await installMockMlxOffer("nemotron-streaming");
    dialogChoices.push("language", "en-US");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Nemotron 3.5 ASR language: en-US");
    dialogChoices.push("delay", "320");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Nemotron 3.5 ASR delay: 320 ms");
    dialogChoices.push("context", "custom");
    inputs.push("70, 6");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Nemotron 3.5 ASR context size: [70, 6]");

    await installMockMlxOffer("voxtral-realtime");
    dialogChoices.push("custom");
    inputs.push("720");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Voxtral transcription delay: 720 ms");

    await installMockMlxOffer("thewhisper-large-v3-turbo");
    dialogChoices.push("sensitivity", "custom");
    inputs.push("30");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Whisper streaming sensitivity: 30 frames");
    dialogChoices.push("prompt");
    inputs.push("Relay OpenTUI");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Whisper prompt saved.");
    dialogChoices.push("hotwords");
    inputs.push("OpenTUI, Bitbucket");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Whisper hotwords saved (2 terms).");

    await command.run(`add ${nemotronDir}`, context);
    dialogChoices.push("speculative", "on");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Speculative drafting: on");
    dialogChoices.push("hotwords");
    inputs.push("OpenTUI, Relay");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Hotwords saved (2 terms).");

    const parakeetDir = join(root, "local-parakeet");
    await mkdir(parakeetDir, { recursive: true });
    for (const file of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
      await Bun.write(join(parakeetDir, file), "x");
    }
    await command.run(`add ${parakeetDir}`, context);
    dialogChoices.push("decoding", "modified_beam_search");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toBe("Parakeet decoding method: modified_beam_search");
    dialogChoices.push("hotwords");
    inputs.push("OpenTUI");
    await command.run("stt-options", context);
    expect(notices.at(-1)).toContain("Parakeet hotwords saved (1 term; using modified_beam_search)");
  } finally {
    runner.dispose();
    play.mockRestore();
    findPython.mockRestore();
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    resetConfig();
    await rm(root, { recursive: true, force: true });
  }
});
