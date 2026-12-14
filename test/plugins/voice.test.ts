import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfig } from "../../src/config";
import { voiceModelCatalog } from "../../src/platform/voice-models";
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
    dialogChoices.push("models", "add", "back", "done");
    inputs.push("my custom model");
    await command.run("settings", context);
    expect(shownDialogs.slice(-4).map(({ title }) => title)).toEqual([
      "Voice settings",
      "Speech-to-text models",
      "Speech-to-text models",
      "Voice settings",
    ]);
    expect(notices.at(-1)).toBe("Added voice model: my custom model");
    runner.dispose();
    runner = await startRunner();
    await runner.commands.find("voice")!.command.run("models", context);
    expect(shown).toContainEqual({
      value: model,
      label: "my custom model (selected)",
      description: model,
    });
    dialogChoices.push("download");
    await runner.commands.find("voice")!.command.run("models", context);
    expect(shown.map((option) => (typeof option === "string" ? option : option.value))).toEqual([
      "parakeet-v2",
      "parakeet-ultra",
      "parakeet-unified",
      "parakeet-v3",
      "parakeet-110m",
      "whisper-base",
      "whisper-tiny",
      "whisper-large-v3",
      "whisper-medium",
      "qwen3-asr",
      "nemotron-streaming",
      "voxtral-realtime",
      "oruk-fourier-2b",
      "thewhisper-large-v3-turbo",
      "cohere-transcribe-2.0-nano",
    ]);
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
    expect(shown).toMatchObject([{ value: "download" }, { value: "add" }]);
    await runner.commands.find("voice")!.command.run("noise on", context);
    expect(notices.at(-1)).toContain("on for the next voice session");
    expect(notices.at(-1)).toContain("steady fan or AC noise");
    expect(notices.at(-1)).toContain("Does not cancel speaker echo or remove other voices");
    expect(notices.at(-1)).toContain("Requires FFmpeg with afftdn");
    expect(notices.at(-1)).toContain("/voice noise off");
    const replyCommands = runner.commands.find("voice")!.command;
    dialogChoices.push("transcript", "vocabulary", "back", "speed", "custom", undefined, "replies", "off", "done");
    editorInputs.push("row vo => Rovo");
    await replyCommands.run("settings", context);
    expect(notices).toContain("Transcript settings saved.");
    expect(notices.at(-1)).toBe("Spoken replies off for the next voice session");
    expect(shownDialogs.slice(-4).map(({ title }) => title)).toEqual([
      "Speech speed",
      "Voice settings",
      "Spoken replies",
      "Voice settings",
    ]);
    dialogChoices.push("auto-submit", "off", "done");
    await replyCommands.run("settings", context);
    expect(shownDialogs.at(-2)?.title).toBe("Auto-submit transcripts");
    expect(shown).toContainEqual(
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

test("voice download stages multiple choices and keeps bounded batch progress above the editor", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-voice-download-ui-"));
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  resetConfig();
  const bundle = BUNDLED_RELAY_PLUGINS.find((entry) => entry.id === "voice")!;
  const notices: string[] = [];
  const reports: string[] = [];
  const choices: (string | undefined)[] = ["parakeet-v2", undefined];
  const pickers: (readonly RelayPluginSelectOption[])[] = [];
  const runner = new PluginRunner({
    cwd: root,
    toast: (text) => notices.push(text),
    chat: {
      addBlock: (_plugin, block) => {
        reports.push(block.content);
        return "batch-report";
      },
      userMessageCount: () => 0,
    },
    dialogs: {
      confirm: async () => false,
      select: async (_plugin, _title, options) => {
        pickers.push(options);
        return choices.shift();
      },
      input: async () => undefined,
      editor: async () => undefined,
      clearPlugin: () => {},
    },
  });
  const responses = new Map(
    ["parakeet-v2", "parakeet-110m", "whisper-tiny"].map((id) => [id, Promise.withResolvers<Response>()]),
  );
  const requests: string[] = [];
  const mockFetch = Object.assign(
    (input: RequestInfo | URL) => {
      const model = voiceModelCatalog.find(
        (offer) => "sourceDirectory" in offer && String(input).endsWith(`/${offer.sourceDirectory}.tar.bz2`),
      );
      if (!model) return Promise.resolve(new Response(null, { status: 404 }));
      requests.push(model.id);
      return responses.get(model.id)?.promise ?? Promise.resolve(new Response(null, { status: 404 }));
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
  let batch: Promise<unknown> | undefined;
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
    await command.run("download", context);
    expect(requests).toEqual([]);
    expect(lines()).toEqual([]);
    expect(pickers[1]?.[0]).toMatchObject({ label: "Start 1 download" });
    expect(pickers[1]?.[1]).toMatchObject({ label: "[x] Parakeet v2 (English)" });

    choices.push("parakeet-v2", "whisper-base", "whisper-base", "parakeet-110m", "whisper-tiny", "start-downloads");
    batch = Promise.resolve(command.run("download", context));
    await waitFor(() => requests.length === 2);
    expect(lines()).toEqual([
      "Voice models · 0/3 finished · 1 queued",
      "parakeet-v2: Downloading 0% (0.0 MiB)",
      "parakeet-110m: Downloading 0% (0.0 MiB)",
    ]);
    const initialWidget = runner.slots.widgets("aboveEditor")[0]!.widget;
    responses.get("parakeet-v2")!.resolve(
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
    expect(requests.toSorted()).toEqual(["parakeet-110m", "parakeet-v2"]);
    streamController!.close(); // Invalid archive: failure should release the worker for the queued model.
    streamController = undefined;
    await waitFor(() => requests.length === 3);
    expect(lines()).toContain("Voice models · 1/3 finished");
    expect(lines()).toContain("whisper-tiny: Downloading 0% (0.0 MiB)");
    responses.get("parakeet-110m")!.resolve(new Response(null, { status: 503 }));
    responses.get("whisper-tiny")!.resolve(new Response(null, { status: 503 }));
    await batch;
    expect(lines()).toEqual([]);
    expect(notices.at(-1)).toBe("Voice models: 0 of 3 downloaded. 3 failed. See chat for details.");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("parakeet-v2: Voice model checksum mismatch");
    expect(reports[0]).toContain("parakeet-110m: Voice model download failed (HTTP 503)");
    expect(reports[0]).toContain("whisper-tiny: Voice model download failed (HTTP 503)");
  } finally {
    streamController?.close();
    for (const pending of responses.values()) pending.resolve(new Response(null, { status: 503 }));
    await batch;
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
  const command = "uv tool install --with 'mlx-audio==0.6.7' mlx-lm";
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
