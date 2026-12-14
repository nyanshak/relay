import {
  mergeVoiceSpeakers,
  parseVoiceVocabulary,
  processVoiceText,
  voiceStyleTags,
} from "../../src/core/voice-transcript";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPromptInputSystemReminders } from "../../src/core/prompt-submission";
import {
  customReplyTone,
  maxCustomToneLength,
  replyTones,
  voiceCutoffReminder,
  voiceReplyReminder,
} from "../../src/core/voice-reply";
import {
  buildMlxSttOptions,
  buildSherpaSttArgs,
  createVoiceCapture,
  defaultVoiceThreshold,
  type VoiceCaptureTarget,
  parseVoiceInputDevices,
  parseVoiceOutputDevices,
  UtteranceDetector,
  voiceLevelDb,
  voiceSentenceBoundary,
  voiceThresholdFromDb,
  VoiceTurns,
} from "../../src/platform/local-voice";
import {
  parseAttContextSize,
  parseHotwordsList,
  parseLanguageCode,
  parseSttDelayMs,
  parseWhisperFrameThreshold,
} from "../../src/platform/voice-stt-options";

import {
  parseQwenSpeed,
  playQwen,
  qwenModel,
  qwenRequest,
  speechProgressLabel,
  startQwenPlayback,
  ttsModel,
  ttsRequest,
  type QwenSpeechProgress,
} from "../../src/platform/voice-qwen";
import {
  audio8Repo,
  kokoroRepo,
  kokoroVoices,
  nanoEdgeRepo,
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
  tinyVocaRepo,
  tinyVocaVoices,
  ttsEngineLabel,
  ttsUsesNativeSpeed,
} from "../../src/platform/voice-tts-models";

test("attaches tone as guidance without modifying the spoken transcript", () => {
  const prompt = withPromptInputSystemReminders("What changed?", [voiceReplyReminder(replyTones[2])]);
  expect(prompt).toMatchObject({
    text: "What changed?",
    systemReminders: [expect.stringContaining("Lead with the answer")],
  });
  expect(voiceReplyReminder(replyTones[2])).toContain("Do not call generate_speech");
  expect(voiceReplyReminder()).not.toContain("Lead with the answer");
});

test("custom tone is bounded user wording guidance", () => {
  const tone = customReplyTone('  Calm and curious.\nUse "plain" language.  ');
  expect(tone?.style).toBe('Calm and curious. Use "plain" language.');
  expect(voiceReplyReminder(tone)).toContain(
    `Apply this user preference to wording only: ${JSON.stringify(tone?.style)}.`,
  );
  expect(voiceReplyReminder(tone)).toContain("Do not call generate_speech");
  expect(customReplyTone(" ")).toBeUndefined();
  expect(customReplyTone("x".repeat(maxCustomToneLength + 1))).toBeUndefined();
});

test("lists only AVFoundation audio devices and meters quiet speech independently of the trigger", () => {
  const output = [
    "[AVFoundation indev @ 0x123] AVFoundation video devices:",
    "[AVFoundation indev @ 0x123] [0] Camera",
    "[AVFoundation indev @ 0x123] AVFoundation audio devices:",
    "[AVFoundation indev @ 0x123] [0] Headset",
    "[AVFoundation indev @ 0x123] [2] MacBook Pro Microphone",
    "Error opening input file .",
  ].join("\n");
  expect(parseVoiceInputDevices(output)).toEqual([
    { index: 0, name: "Headset" },
    { index: 2, name: "MacBook Pro Microphone" },
  ]);
  expect(voiceLevelDb(defaultVoiceThreshold)).toBe(-37);
  expect(voiceLevelDb(voiceThresholdFromDb(-45))).toBe(-45);
  const levels: number[] = [];
  let detections = 0;
  const detector = new UtteranceDetector(
    defaultVoiceThreshold,
    () => detections++,
    () => {},
    (rms) => levels.push(rms),
  );
  detector.push(Buffer.alloc(12 * 640, Buffer.from([0xc8, 0])));
  expect(levels).toEqual([200]);
  expect(detections).toBe(0);
  const sensitive = new UtteranceDetector(
    voiceThresholdFromDb(-45),
    () => detections++,
    () => {},
  );
  sensitive.push(Buffer.alloc(8 * 640, Buffer.from([0xc8, 0])));
  expect(detections).toBe(1);
});

test("cleans only explicit markers, English fillers and unambiguous spoken quantities", () => {
  const cleanup = { cleanup: "english" } as const;
  expect(processVoiceText("um, [noise] can you wait twenty-one seconds", cleanup)).toBe("Can you wait 21 seconds?");
  expect(processVoiceText("uh, can you wait", cleanup)).toBe("Can you wait?");
  expect(processVoiceText("uh, can you wait", cleanup, true)).toBe("can you wait");
  expect(processVoiceText("[unintelligible] uh", cleanup)).toBe("");
  expect(processVoiceText("that takes one hundred and five seconds", cleanup)).toContain(
    "one hundred and five seconds",
  );
  expect(processVoiceText("two point five seconds", cleanup)).toBe("Two point five seconds.");
  expect(processVoiceText("we are ready ".repeat(4), cleanup)).toBe("We are ready.");
  expect(processVoiceText("能等五秒吗？", cleanup)).toBe("能等五秒吗？");
  expect(processVoiceText("apague todos menos um", { cleanup: "basic" })).toBe("apague todos menos um");
  expect(
    processVoiceText("wait five seconds", { ...cleanup, vocabulary: parseVoiceVocabulary("five seconds => 5000 ms") }),
  ).toContain("5000 ms");
  expect(processVoiceText("deploy v2.3.1 --dry-run", cleanup)).toContain("v2.3.1 --dry-run");
});

test("applies literal longest-first vocabulary rules once, and keeps separate speakers separate", () => {
  const vocabulary = parseVoiceVocabulary("roll => Relay\nroll call => Rovo Call\nRelay => Relay CLI\nc++ => C++23");
  expect(processVoiceText("roll call, Roll, rolling, relay and c++", { vocabulary })).toBe(
    "Rovo Call, Relay, rolling, Relay CLI and C++23",
  );
  expect(parseVoiceVocabulary("roll => Relay\nROLL => something else")).toBeUndefined();
  expect(
    mergeVoiceSpeakers([
      { speaker: 0, text: "Hello." },
      { speaker: 0, text: "Again." },
      { speaker: 1, text: "There." },
      { speaker: 0, text: "Bye." },
    ]),
  ).toEqual([
    { speaker: 0, text: "Hello. Again." },
    { speaker: 1, text: "There." },
    { speaker: 0, text: "Bye." },
  ]);
  expect(voiceStyleTags("<sty:whisper>Hello <ev:laugh>")).toEqual({ text: "Hello", tags: ["sty:whisper", "ev:laugh"] });
});

test("stitches across a short pause before ACP dispatch and passes decoder cues", async () => {
  const prompts: [string, string | undefined][] = [];
  let decodes = 0;
  let onsets = 0;
  const turns = new VoiceTurns({
    transcribe: async () => {
      decodes++;
      return { text: "Same uninterrupted turn", cues: "Measured capture metadata" };
    },
    async prompt(text, _output, _cutoff, _dispatch, cues) {
      prompts.push([text, cues]);
      return "";
    },
    async speak() {},
    silence: () => {
      onsets++;
      return false;
    },
    cancel: async () => {},
    log: () => {},
  });
  const capture = createVoiceCapture({
    pauseMs: 900,
    threshold: defaultVoiceThreshold,
    turns,
    transcribe: async () => "",
    onError(error) {
      throw error;
    },
  });
  const speech = Buffer.alloc(8 * 640, Buffer.from([0, 32]));
  capture.push(speech);
  capture.push(Buffer.alloc(30 * 640)); // 600 ms: longer than the default endpoint, shorter than the configured window.
  expect(decodes).toBe(0);
  capture.push(speech);
  capture.push(Buffer.alloc(45 * 640));
  await turns.drain();
  expect(onsets).toBe(1);
  expect(decodes).toBe(1);
  expect(prompts).toEqual([["Same uninterrupted turn", "Measured capture metadata"]]);
});

test.each([200, 201])("ends a voice turn after a custom %i ms pause, rounded up to a frame", async (pauseMs) => {
  const drafts: string[] = [];
  const turns = new VoiceTurns({
    transcribe: async () => "",
    prompt: async () => "",
    cancel: async () => {},
    speak: async () => {},
    silence: () => false,
    log() {},
  });
  const capture = createVoiceCapture({
    pauseMs,
    threshold: defaultVoiceThreshold,
    turns,
    target: () => ({
      kind: "draft",
      key: "draft",
      insert(text) {
        drafts.push(text);
        return true;
      },
    }),
    transcribe: async () => "Spoken draft",
    onError(error) {
      throw error;
    },
  });
  capture.push(Buffer.alloc(8 * 640, Buffer.from([0, 32])));
  const frames = pauseMs === 200 ? 10 : 11;
  capture.push(Buffer.alloc((frames - 1) * 640));
  await capture.drain();
  expect(drafts).toEqual([]);
  capture.push(Buffer.alloc(640));
  await capture.drain();
  expect(drafts).toEqual(["Spoken draft"]);
});

test("feeds one utterance incrementally and submits only the cleaned final transcript", async () => {
  let target: VoiceCaptureTarget = { kind: "chat", key: "chat" };
  const previews: (string | undefined)[] = [];
  const prompts: string[] = [];
  const streams: {
    frames: Buffer[];
    result: PromiseWithResolvers<string | undefined>;
    update(text: string): void;
    cancelled: boolean;
  }[] = [];
  let batch = 0;
  const turns = new VoiceTurns({
    async transcribe(pcm, _signal, _dictation, liveText) {
      if (liveText === undefined) batch++;
      if (liveText) expect(pcm).toEqual(Buffer.concat(streams.at(-1)!.frames));
      return liveText === undefined ? "Offline fallback" : processVoiceText(liveText, { cleanup: "english" });
    },
    async prompt(text) {
      prompts.push(text);
      return "";
    },
    async speak() {},
    silence: () => false,
    cancel: async () => {},
    log() {},
  });
  const capture = createVoiceCapture({
    threshold: defaultVoiceThreshold,
    turns,
    target: () => target,
    transcribe: async () => "",
    preview: (text) => previews.push(text),
    live(update) {
      const stream = {
        frames: [] as Buffer[],
        result: Promise.withResolvers<string | undefined>(),
        update,
        cancelled: false,
      };
      streams.push(stream);
      return {
        feed: (pcm) => stream.frames.push(pcm),
        finish() {},
        result: stream.result.promise,
        cancel: () => {
          stream.cancelled = true;
          stream.result.resolve(undefined);
        },
      };
    },
    onError(error) {
      throw error;
    },
  });
  const voice = Buffer.alloc(8 * 640, Buffer.from([0, 32]));
  const silence = Buffer.alloc(25 * 640);
  capture.push(voice);
  streams[0]!.update("um set a timer for twenty");
  streams[0]!.update("um set a timer for twenty seconds");
  expect(previews).toHaveLength(2);
  expect(prompts).toEqual([]);
  capture.push(silence);
  streams[0]!.result.resolve("um set a timer for twenty seconds");
  await turns.drain();
  expect(previews.at(-1)).toBeUndefined();
  expect(prompts).toEqual(["Set a timer for 20 seconds."]);

  capture.push(voice);
  streams[1]!.update("another prompt");
  target = { kind: "blocked", key: "settings" };
  capture.push(silence);
  expect(streams[1]!.cancelled).toBe(true);
  expect(previews.at(-1)).toBeUndefined();
  expect(prompts).toHaveLength(1);

  target = { kind: "chat", key: "after-settings" };
  capture.push(voice);
  capture.push(silence);
  streams[2]!.result.resolve(undefined);
  await turns.drain();
  expect(batch).toBe(1);
  expect(prompts).toEqual(["Set a timer for 20 seconds.", "Offline fallback"]);

  capture.push(voice);
  streams[3]!.update("stale live preview");
  streams[3]!.result.resolve(undefined);
  await Promise.resolve();
  expect(previews.at(-1)).toBeUndefined();
  capture.push(silence);
  target = { kind: "blocked", key: "other dialog" };
  capture.push(Buffer.alloc(640));
  target = { kind: "chat", key: "after-settings" };
  capture.push(Buffer.alloc(640));
  await turns.drain();
  expect(prompts).toHaveLength(2);
});

test("draft-only capture uses cleaned live and batch results without entering the agent turn flow", async () => {
  const drafts: string[] = [];
  const calls: (string | undefined)[] = [];
  const partials: (string | undefined)[] = [];
  const final = Promise.withResolvers<string | undefined>();
  let started = false;
  let partial: ((text: string) => void) | undefined;
  const turns = new VoiceTurns({
    transcribe: async () => {
      throw new Error("Draft capture must not start an agent turn");
    },
    prompt: async () => {
      throw new Error("Draft capture must not submit");
    },
    cancel: async () => {
      throw new Error("Draft capture must not cancel the agent");
    },
    silence: () => {
      throw new Error("Draft capture must not interrupt playback");
    },
    hasTypedTurn: () => true,
    speak: async () => {},
    log: () => {},
  });
  const capture = createVoiceCapture({
    threshold: defaultVoiceThreshold,
    turns,
    target: () => ({
      kind: "draft",
      key: "draft",
      insert(text) {
        drafts.push(text);
        return true;
      },
    }),
    async transcribe(_pcm, _signal, dictation, liveText) {
      expect(dictation).toBe(false);
      calls.push(liveText);
      return processVoiceText(liveText ?? "um wait twenty seconds", { cleanup: "english" });
    },
    live(update) {
      if (started) return;
      started = true;
      partial = update;
      return { result: final.promise, feed() {}, finish() {}, cancel: () => final.resolve(undefined) };
    },
    preview: (text) => partials.push(text),
    onError(error) {
      throw error;
    },
  });
  const pcm = Buffer.alloc(8 * 640, Buffer.from([0, 32]));
  const pause = Buffer.alloc(25 * 640);
  capture.push(pcm);
  partial?.("um wait five");
  expect(partials).toEqual(["um wait five"]);
  expect(drafts).toEqual([]);
  capture.push(pause);
  final.resolve("um wait five seconds");
  await capture.drain();
  capture.push(pcm);
  capture.push(pause);
  await capture.drain();
  expect(calls).toEqual(["um wait five seconds", undefined]);
  expect(drafts).toEqual(["Wait 5 seconds.", "Wait 20 seconds."]);
});

test("routes settings speech to its original field, never to chat or a replacement field", async () => {
  let target: VoiceCaptureTarget = { kind: "blocked", key: "picker" };
  const chats: string[] = [];
  const insertions: string[] = [];
  const delayed = Promise.withResolvers<string>();
  const field = new AbortController();
  let dictationSignal: AbortSignal | undefined;
  const recognizing = Promise.withResolvers<void>();
  let inferences = 0;
  let interrupted = 0;
  const turns = new VoiceTurns({
    transcribe: async () => "chat prompt",
    async prompt(text) {
      chats.push(text);
      return "";
    },
    async speak() {},
    silence: () => {
      interrupted++;
      return false;
    },
    cancel: async () => {},
    log: () => {},
  });
  const capture = createVoiceCapture({
    threshold: defaultVoiceThreshold,
    turns,
    target: () => target,
    async transcribe(_pcm, signal) {
      if (++inferences === 1) return "first dictation";
      dictationSignal = signal;
      recognizing.resolve();
      return delayed.promise;
    },
    onError(error) {
      throw error;
    },
  });
  const speak = (frames = 8) => capture.push(Buffer.alloc(frames * 640, Buffer.from([0, 32])));
  const pause = () => capture.push(Buffer.alloc(25 * 640));
  speak(3);
  target = { kind: "chat", key: "after-picker" };
  speak();
  pause();
  const insert = (text: string) => {
    insertions.push(text);
    return true;
  };
  target = { kind: "dictation", key: "style", signal: field.signal, insert };
  speak();
  pause();
  await capture.drain();
  expect(insertions).toEqual(["first dictation"]);
  speak();
  pause();
  await recognizing.promise;
  field.abort();
  expect(dictationSignal?.aborted).toBe(true);
  target = { kind: "dictation", key: "sample", insert };
  delayed.resolve("stale words");
  await capture.drain();
  expect(insertions).toEqual(["first dictation"]);
  expect(chats).toEqual([]);
  expect(interrupted).toBe(0);
  target = { kind: "chat", key: "same-chat" };
  speak();
  target = { kind: "blocked", key: "other-dialog" };
  speak();
  target = { kind: "chat", key: "same-chat" };
  pause();
  await turns.drain();
  expect(chats).toEqual([]);
  target = { kind: "chat", key: "after-settings" };
  speak();
  pause();
  await turns.drain();
  expect(chats).toEqual(["chat prompt"]);
});

test("keeps the unfinished sentence for the next text update", () => {
  const text = "I heard you. The version is 2.5 and";
  expect(text.slice(0, voiceSentenceBoundary(text))).toBe("I heard you.");
  expect(voiceSentenceBoundary("That works!")).toBe(11);
});

test("plays the first sentence before the ACP prompt settles and drops queued speech on barge-in", async () => {
  const firstSpeech = Promise.withResolvers<void>();
  const silence = Promise.withResolvers<void>();
  const oldTurn = Promise.withResolvers<string>();
  const spoken: string[] = [];
  let cancels = 0;
  const turns = new VoiceTurns({
    transcribe: async (pcm) => pcm.toString(),
    async prompt(text, output) {
      if (text !== "first") return "Follow-up.";
      output.push("First sentence.");
      output.push("Should not play.");
      return oldTurn.promise;
    },
    async speak(text) {
      spoken.push(text);
      if (text === "First sentence.") {
        firstSpeech.resolve();
        await silence.promise;
      }
    },
    silence() {
      silence.resolve();
      return true;
    },
    async cancel() {
      cancels++;
    },
    log() {},
  });
  turns.enqueue(Buffer.from("first"));
  await firstSpeech.promise;
  expect(spoken).toEqual(["First sentence."]);
  turns.onset();
  turns.enqueue(Buffer.from("next"));
  expect(cancels).toBe(1);
  oldTurn.resolve("Stale final sentence.");
  await turns.drain();
  expect(spoken).toEqual(["First sentence.", "Follow-up."]);
});

test("detects speech before finalization even when capture splits a PCM frame", () => {
  const events: string[] = [];
  const detector = new UtteranceDetector(
    450,
    () => events.push("onset"),
    (pcm) => events.push(`final:${pcm.length}`),
  );
  const speech = Buffer.alloc(640 * 8);
  for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(1000, i);
  detector.push(speech.subarray(0, 645));
  expect(events).toEqual([]);
  detector.push(speech.subarray(645));
  expect(events).toEqual(["onset"]);
  detector.push(Buffer.alloc(640 * 25));
  detector.flush();
  expect(events).toEqual(["onset", "final:21120"]);
});

test("does not treat a noise burst or a capped utterance as a second interruption", () => {
  const events: string[] = [];
  const detector = new UtteranceDetector(
    450,
    () => events.push("onset"),
    (pcm, truncated) => events.push(`final:${pcm.length}:${truncated}`),
  );
  const speech = Buffer.alloc(640 * 610);
  for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(1000, i);
  detector.push(speech.subarray(0, 640 * 7));
  detector.push(Buffer.alloc(640 * 25));
  expect(events).toEqual([]);
  detector.push(speech);
  expect(events).toEqual(["onset"]);
  detector.push(Buffer.alloc(640 * 25));
  expect(events).toEqual(["onset", `final:${640 * 600}:true`]);
  detector.push(speech.subarray(0, 640 * 8));
  detector.push(Buffer.alloc(640 * 25));
  expect(events.at(-1)).toMatch(/:false$/u);
});

test("prepares exactly one sentence ahead during playback and drops it on interruption", async () => {
  const firstPlaying = Promise.withResolvers<void>();
  const nextReady = Promise.withResolvers<void>();
  const prepared: string[] = [];
  const played: string[] = [];
  const disposed: string[] = [];
  const turns = new VoiceTurns({
    transcribe: async () => "hello",
    async prompt(_text, output) {
      output.push("First. Second. Third.");
      return "";
    },
    async prepare(text) {
      prepared.push(text);
      if (text === "Second.") nextReady.resolve();
      return {
        async play() {},
        async dispose() {
          disposed.push(text);
        },
      };
    },
    async speak(text, signal, clip) {
      expect(clip).toBeDefined();
      played.push(text);
      firstPlaying.resolve();
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return false;
    },
    silence: () => true,
    cancel: async () => {},
    log: () => {},
  });
  turns.enqueue(Buffer.alloc(0));
  try {
    await firstPlaying.promise;
    await nextReady.promise;
    expect(played).toEqual(["First."]);
    expect(prepared).toEqual(["First.", "Second."]);
  } finally {
    turns.onset();
    await turns.drain();
  }
  expect(played).toEqual(["First."]);
  expect(disposed).toEqual(["First.", "Second."]);
});

test("turning spoken replies off cancels playback and drops queued speech without cancelling the agent", async () => {
  const first = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const agent = Promise.withResolvers<string>();
  const spoken: string[] = [];
  let cancelled = 0;
  const turns = new VoiceTurns({
    transcribe: async () => "hello",
    async prompt(_text, output) {
      output.push("First sentence. Queued sentence.");
      return agent.promise;
    },
    async speak(text) {
      spoken.push(text);
      first.resolve();
      await stopped.promise;
      return false;
    },
    silence: () => {
      stopped.resolve();
      return true;
    },
    cancel: async () => {
      cancelled++;
    },
    log: () => {},
  });
  turns.enqueue(Buffer.alloc(0));
  await first.promise;
  turns.setSpokenReplies(false);
  agent.resolve("Muted tail.");
  await turns.drain();
  expect(spoken).toEqual(["First sentence."]);
  expect(cancelled).toBe(0);
});

test("speaks queued typed replies in order when the previous audio is still playing", async () => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const spoken: string[] = [];
  const turns = new VoiceTurns({
    transcribe: async () => "",
    prompt: async () => "",
    async speak(text) {
      spoken.push(text);
      if (text === "First") {
        ready.resolve();
        await release.promise;
      }
      return true;
    },
    silence: () => false,
    cancel: async () => {},
    log: () => {},
  });
  turns.followReply(async () => "First");
  await ready.promise;
  turns.followReply(async () => "Second");
  turns.followReply(async () => "Third");
  release.resolve();
  await turns.drain();
  expect(spoken).toEqual(["First", "Second", "Third"]);
});

test("ignores microphone onset until playback finishes when barge-in is off", async () => {
  const speaking = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const spoken: string[] = [];
  let interruptions = 0;
  const turns = new VoiceTurns(
    {
      transcribe: async (pcm) => pcm.toString(),
      prompt: async (text, _output, _cutoff, onDispatch) => {
        onDispatch();
        return text;
      },
      async speak(text) {
        spoken.push(text);
        speaking.resolve();
        await finish.promise;
        return true;
      },
      silence: () => {
        interruptions++;
        return true;
      },
      cancel: async () => {
        interruptions++;
      },
      log: () => {},
    },
    false,
  );
  expect(turns.onset()).toBe(true);
  turns.enqueue(Buffer.from("Reply"));
  await speaking.promise;
  expect(turns.onset()).toBe(false);
  expect(interruptions).toBe(1); // Only the initial onset attempted to silence idle playback.
  finish.resolve();
  await turns.drain();
  expect(turns.onset()).toBe(true);
  expect(spoken).toEqual(["Reply"]);
});

test("interrupts playback immediately and submits the next utterance once", async () => {
  const events: string[] = [];
  const started = Promise.withResolvers<void>();
  const playback = Promise.withResolvers<void>();
  const turns = new VoiceTurns({
    transcribe: async (pcm) => pcm.toString(),
    prompt: async (text) => {
      events.push(`prompt:${text}`);
      return text;
    },
    cancel: async () => {
      events.push("cancel");
    },
    speak: async (text) => {
      events.push(`say:${text}`);
      if (text === "first") {
        started.resolve();
        await playback.promise;
      }
    },
    silence: () => {
      events.push("silence");
      playback.resolve();
      return true;
    },
    log: () => {},
  });
  turns.enqueue(Buffer.from("first"));
  await started.promise;
  turns.onset();
  expect(events).toEqual(["prompt:first", "say:first", "silence"]);
  turns.enqueue(Buffer.from("next"));
  await turns.drain();
  expect(events).toEqual(["prompt:first", "say:first", "silence", "prompt:next", "say:next"]);
});

test("waits for cancelled ACP turn to settle and discards its late reply", async () => {
  const events: string[] = [];
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<string>();
  const canceled = Promise.withResolvers<void>();
  const turns = new VoiceTurns({
    transcribe: async (pcm) => pcm.toString(),
    prompt: async (text) => {
      events.push(`prompt:${text}`);
      if (text !== "first") return text;
      started.resolve();
      return late.promise;
    },
    cancel: () => {
      events.push("cancel");
      return canceled.promise;
    },
    speak: async (text) => {
      events.push(`say:${text}`);
    },
    silence: () => false,
    log: () => {},
  });
  turns.enqueue(Buffer.from("first"));
  await started.promise;
  turns.onset();
  turns.onset();
  turns.enqueue(Buffer.from("next"));
  late.resolve("late reply");
  await Bun.sleep(0);
  expect(events).toEqual(["prompt:first", "cancel"]);
  canceled.resolve();
  await turns.drain();
  expect(events).toEqual(["prompt:first", "cancel", "prompt:next", "say:next"]);
});

test("barge-in passes only completed playback to the next prompt and drops queued speech", async () => {
  const playing = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<boolean>();
  const heard: string[] = [];
  const cutoffReminders: string[][] = [];
  const turns = new VoiceTurns({
    transcribe: async (pcm) => pcm.toString(),
    async prompt(text, _, cutoff) {
      cutoffReminders.push(voiceCutoffReminder(cutoff));
      return text === "first" ? "First sentence. Partial sentence. Never played." : "Next reply.";
    },
    cancel: async () => {},
    async speak(text) {
      heard.push(text);
      if (text !== "Partial sentence.") return true;
      playing.resolve();
      return interrupted.promise;
    },
    silence() {
      interrupted.resolve(false);
      return true;
    },
    log: () => {},
  });
  turns.enqueue(Buffer.from("first"));
  await playing.promise;
  turns.onset();
  turns.enqueue(Buffer.from("follow up"));
  await turns.drain();
  expect(heard).toEqual(["First sentence.", "Partial sentence.", "Next reply."]);
  expect(cutoffReminders[0]).toEqual([]);
  expect(cutoffReminders[1]?.[0]).toContain('"First sentence."');
  expect(cutoffReminders[1]?.[0]).not.toContain("Partial sentence");
  expect(cutoffReminders[1]?.[0]).not.toContain("Never played");
});

test("barge-in aborts stale recognition and flushes waiting microphone utterances", async () => {
  const started = Promise.withResolvers<void>();
  const events: string[] = [];
  const turns = new VoiceTurns({
    async transcribe(pcm, signal) {
      const text = pcm.toString();
      events.push(`recognize:${text}`);
      if (text === "stale") {
        started.resolve();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        events.push("recognition aborted");
      }
      return text;
    },
    async prompt(text) {
      events.push(`prompt:${text}`);
      return "";
    },
    cancel: async () => {},
    speak: async () => {},
    silence: () => false,
    log: () => {},
  });
  turns.enqueue(Buffer.from("stale"));
  await started.promise;
  turns.enqueue(Buffer.from("queued"));
  turns.onset();
  turns.enqueue(Buffer.from("new"));
  await turns.drain();
  expect(events).toEqual(["recognize:stale", "recognition aborted", "recognize:new", "prompt:new"]);
});

test("Qwen3 switches checkpoints and only sends delivery instructions to supported speakers", () => {
  expect(qwenModel("0.6b", "CustomVoice")).toContain("0.6B-CustomVoice-8bit");
  expect(qwenModel("1.7b", "Base")).toContain("1.7B-Base-8bit");
  expect(qwenModel("0.6b", "VoiceDesign")).toContain("1.7B-VoiceDesign-8bit");
  expect(qwenRequest("Hello", { size: "0.6b", speaker: "ryan", delivery: "Happy" })).not.toHaveProperty("instruct");
  expect(qwenRequest("Hello", { size: "1.7b", speaker: "ryan", delivery: "Happy" })).toMatchObject({
    voice: "ryan",
    instruct: "Happy",
    stream: true,
  });
  expect(qwenRequest("Hello", { size: "1.7b", reference: "/saved.wav", delivery: "Happy" })).toMatchObject({
    ref_audio: "/saved.wav",
    ref_text: expect.any(String),
  });
  expect(qwenRequest("Hello", { size: "1.7b", reference: "/saved.wav" })).not.toHaveProperty("voice");
  expect(["0.5", "1.12", "2"].map(parseQwenSpeed)).toEqual([0.5, 1.12, 2]);
  expect(["0.4", "2.1", "", "1e0"].map(parseQwenSpeed)).toEqual(Array(4).fill(undefined));
});

test("uses local MLX subprocesses for cancellable audio", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-mlx-fixture-"));
  const python = join(root, "python");
  const player = join(root, "player");
  const ready = join(root, "ready");
  const playerStarted = join(root, "player-started");
  const fixtureWav = join(root, "fixture.wav");
  await Bun.write(
    fixtureWav,
    Buffer.from("524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000000020", "hex"),
  );
  await Bun.write(
    python,
    `#!/bin/sh
request=$(cat)
case "$request" in
  *broken*) printf '%s\n' 'RELAY_QWEN_PHASE:downloading' 'Could not download model: offline' >&2; exit 3 ;;
  *empty*) exit ;;
  *long*) printf '\\000\\000\\000\\000'; : > "${ready}"; exec sleep 30 ;;
  *hello*) printf '%s\n' 'RELAY_QWEN_PHASE:loading' 'RELAY_QWEN_PHASE:generating' >&2; cp "${fixtureWav}" "$5" ;;
  *) exit 8 ;;
esac
`,
  );
  await Bun.write(
    player,
    `#!/bin/sh
[ "$1" = -q ] && [ "$2" = 1 ] && [ "$3" = -r ] && [ -s "$5" ] || exit 9
if [ "$4" = 1.5 ]; then
  echo "Audio output device could not start" >&2
  exit 0
fi
if [ "$4" = 0.5 ]; then
  printf '%s' "$5" > "${playerStarted}"
  exec sleep 30
fi
`,
  );
  await chmod(python, 0o700);
  await chmod(player, 0o700);
  try {
    const signal = AbortSignal.timeout(5000);
    const progress: QwenSpeechProgress[] = [];
    await expect(
      playQwen("hello", { size: "0.6b" }, python, player, signal, (event) => progress.push(event)),
    ).resolves.toBeUndefined();
    expect(progress[0]).toMatchObject({ phase: "checking", model: qwenModel("0.6b", "CustomVoice") });
    expect(progress.at(-1)?.phase).toBe("playing");
    progress.length = 0;
    await expect(
      playQwen("broken", { size: "0.6b" }, python, player, signal, (event) => progress.push(event)),
    ).rejects.toThrow("Could not download model: offline");
    expect(progress.map(({ phase }) => phase)).toEqual(["checking", "downloading"]);
    await expect(playQwen("empty", { size: "0.6b" }, python, player, signal)).rejects.toThrow("no playable WAV audio");
    await expect(playQwen("hello", { size: "0.6b" }, python, join(root, "no-player"), signal)).rejects.toThrow();
    await expect(playQwen("hello", { size: "0.6b", speed: 1.5 }, python, player, signal)).rejects.toThrow(
      "Audio output device could not start",
    );
    const interrupt = new AbortController();
    const synthesis = playQwen("long", { size: "0.6b" }, python, player, interrupt.signal).catch(
      (error: Error) => error,
    );
    try {
      const deadline = performance.now() + 1000;
      while (!(await Bun.file(ready).exists()) && performance.now() < deadline) await Bun.sleep(5);
      expect(await Bun.file(ready).exists()).toBe(true);
    } finally {
      interrupt.abort();
      expect(await synthesis).toBeInstanceOf(Error);
    }
    const stopPlayback = new AbortController();
    const playback = playQwen("hello", { size: "0.6b", speed: 0.5 }, python, player, stopPlayback.signal).catch(
      (error: Error) => error,
    );
    try {
      const deadline = performance.now() + 1500;
      while (!(await Bun.file(playerStarted).exists()) && performance.now() < deadline) await Bun.sleep(5);
      const wave = await Bun.file(playerStarted).text();
      expect(await Bun.file(wave).exists()).toBe(true);
      stopPlayback.abort();
      expect(await playback).toBeInstanceOf(Error);
      expect(await Bun.file(wave).exists()).toBe(false);
    } finally {
      stopPlayback.abort();
      await playback;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preloads Qwen before the first reply and reuses the loaded worker until synthesis is interrupted", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-qwen-worker-test-"));
  const python = join(root, "worker");
  const player = join(root, "player");
  const lifetime = new AbortController();
  const loads = join(root, "loads");
  const generating = join(root, "generating");
  const retired = join(root, "retired");
  await Bun.write(
    python,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(loads)}, ${JSON.stringify("load\n")});
console.error("RELAY_QWEN_PHASE:loading");
console.log("ready");
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const { request, file } = JSON.parse(line);
  if (request.text === "slow") {
    process.once("SIGTERM", async () => {
      console.log("done");
      await Bun.sleep(100);
      await Bun.write(${JSON.stringify(retired)}, "retired");
      process.exit(0);
    });
    await Bun.write(${JSON.stringify(generating)}, "generating");
    await Bun.sleep(30000);
  } else {
    await Bun.write(file, Buffer.alloc(46));
    console.log("done");
  }
}
`,
  );
  await Bun.write(player, '#!/bin/sh\n[ -f "$5" ]\n');
  await chmod(python, 0o700);
  await chmod(player, 0o700);
  const loaded = Promise.withResolvers<void>();
  const preload: string[] = [];
  const worker = startQwenPlayback({ size: "0.6b" }, python, player, lifetime.signal, (event, error) => {
    if (error) loaded.reject(error);
    else if (event) preload.push(event.phase);
    else loaded.resolve();
  });
  try {
    const signal = AbortSignal.timeout(3000);
    await loaded.promise;
    expect(preload).toContain("checking");
    expect(await Bun.file(loads).text()).toBe("load\n");
    await worker.play("first", signal);
    await worker.play("second", signal);
    expect(await Bun.file(loads).text()).toBe("load\n");
    const interrupted = new AbortController();
    const request = worker.play("slow", interrupted.signal).catch((error: unknown) => error);
    try {
      const deadline = performance.now() + 1000;
      while (!(await Bun.file(generating).exists()) && performance.now() < deadline) await Bun.sleep(5);
      expect(await Bun.file(generating).exists()).toBe(true);
    } finally {
      interrupted.abort();
      expect(await request).toMatchObject({ name: "AbortError" });
    }
    expect(await Bun.file(retired).exists()).toBe(true);
    await worker.play("third", signal);
    expect(await Bun.file(loads).text()).toBe("load\nload\n");
  } finally {
    lifetime.abort();
    await worker.waitForExit();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a playback failure once and does not retry it for queued sentences", async () => {
  const errors: unknown[] = [];
  const spoken: string[] = [];
  const failure = new Error("checkpoint missing");
  const turns = new VoiceTurns({
    transcribe: async () => "test",
    prompt: async () => "First sentence. Second sentence.",
    cancel: async () => {},
    async speak(text) {
      spoken.push(text);
      throw failure;
    },
    silence: () => false,
    log: () => {},
    playbackError: (error) => errors.push(error),
  });
  turns.enqueue(Buffer.from("test"));
  await turns.drain();
  expect(spoken).toEqual(["First sentence."]);
  expect(errors).toEqual([failure]);
});

test("builds per-model TTS payloads, progress labels, speed routing, and parameter bounds", () => {
  expect(tinyVocaVoices).toHaveLength(8);
  expect(kokoroVoices).toHaveLength(54);
  expect(nanoEdgeVoices).toHaveLength(28);

  expect(ttsModel({ engine: "tiny-voca", size: "0.6b" })).toBe(tinyVocaRepo);
  expect(ttsModel({ engine: "kokoro", size: "0.6b" })).toBe(kokoroRepo);
  expect(ttsModel({ engine: "nano-edge", size: "0.6b" })).toBe(nanoEdgeRepo);
  expect(ttsModel({ engine: "audio8", size: "0.6b" })).toBe(audio8Repo);

  expect(
    ttsRequest("Hello", {
      engine: "tiny-voca",
      size: "0.6b",
      speaker: "nm2",
      speed: 1.2,
      pitchShift: 1.5,
      pitchRange: 1.3,
      pauseMs: 200,
    }),
  ).toEqual({
    text: "Hello",
    voice_index: 3,
    speed: 1.2,
    pitch_shift: 1.5,
    pitch_range: 1.3,
    pause_ms: 200,
  });
  expect(ttsRequest("Bonjour", { engine: "kokoro", size: "0.6b", speaker: "ff_siwis", speed: 1.1 })).toEqual({
    text: "Bonjour",
    voice: "ff_siwis",
    lang_code: "f",
    speed: 1.1,
  });
  expect(ttsRequest("Hello", { engine: "nano-edge", size: "0.6b", speaker: "bm_george", speed: 0.9, seed: 7 })).toEqual(
    {
      text: "Hello",
      voice: "bm_george",
      speed: 0.9,
      seed: 7,
      noise_scale: 1,
      creak_scale: 1,
    },
  );
  expect(
    ttsRequest("Clone me", {
      engine: "audio8",
      size: "0.6b",
      reference: "/ref.wav",
      referenceText: "Ref text",
      seed: 42,
      temperature: 0.8,
      topP: 0.85,
      topK: 40,
    }),
  ).toEqual({
    text: "Clone me",
    do_sample: true,
    seed: 42,
    temperature: 0.8,
    top_p: 0.85,
    top_k: 40,
    max_tokens: 1024,
    ref_audio: "/ref.wav",
    ref_text: "Ref text",
  });
  expect(
    ttsRequest("Greedy clone", {
      engine: "audio8",
      size: "0.6b",
      doSample: false,
      seed: 7,
      reference: "/local.mp3",
      temperature: 0.8,
    }),
  ).toEqual({
    text: "Greedy clone",
    do_sample: false,
    seed: 7,
    max_tokens: 1024,
    ref_audio: "/local.mp3",
  });
  expect(
    qwenRequest("Tuned", {
      size: "0.6b",
      temperature: 0.75,
      topP: 0.92,
      topK: 35,
      repetitionPenalty: 1.15,
      stream: true,
      streamingInterval: 1.5,
    }),
  ).toMatchObject({
    text: "Tuned",
    temperature: 0.75,
    top_p: 0.92,
    top_k: 35,
    repetition_penalty: 1.15,
    stream: true,
    streaming_interval: 1.5,
  });
  expect(qwenRequest("Unstreamed", { size: "0.6b", stream: false, streamingInterval: 2 })).not.toHaveProperty(
    "streaming_interval",
  );

  expect(ttsUsesNativeSpeed("tiny-voca")).toBe(true);
  expect(ttsUsesNativeSpeed("kokoro")).toBe(true);
  expect(ttsUsesNativeSpeed("nano-edge")).toBe(true);
  expect(ttsUsesNativeSpeed("qwen")).toBe(false);
  expect(ttsUsesNativeSpeed("audio8")).toBe(false);

  expect(speechProgressLabel({ phase: "loading", model: tinyVocaRepo })).toBe("Loading Tiny Voca English");
  expect(speechProgressLabel({ phase: "loading", model: kokoroRepo })).toBe("Loading Kokoro 82M");
  expect(speechProgressLabel({ phase: "loading", model: nanoEdgeRepo })).toBe("Loading Nano Edge TTS");
  expect(speechProgressLabel({ phase: "loading", model: audio8Repo })).toBe("Loading Audio8 Realistic Air");
  expect(ttsEngineLabel("audio8", "0.6b", true)).toBe("Audio8 Realistic Air (Cloned)");

  expect(parseTinyVocaPitchShift("-6")).toBe(-6);
  expect(parseTinyVocaPitchShift("1.5")).toBe(1.5);
  expect(parseTinyVocaPitchShift("7")).toBeUndefined();
  expect(parseTinyVocaPitchRange("0.5")).toBe(0.5);
  expect(parseTinyVocaPitchRange("2.5")).toBeUndefined();
  expect(parseTtsSeed("42")).toBe(42);
  expect(parseTtsSeed("-1")).toBeUndefined();
  expect(parseTtsTemperature("0.7")).toBe(0.7);
  expect(parseTtsTemperature("0.01")).toBeUndefined();
  expect(parseTtsTopP("0.9")).toBe(0.9);
  expect(parseTtsTopP("1.2")).toBeUndefined();
  expect(parseTtsTopK("50")).toBe(50);
  expect(parseTtsTopK("250")).toBeUndefined();
  expect(parseBlendWeight("30%")).toBe(0.3);
  expect(parseBlendWeight("0.75")).toBe(0.75);
  expect(parseBlendWeight("5%")).toBeUndefined();
  expect(parseNanoEdgeScale("1.25")).toBe(1.25);
  expect(parseNanoEdgeScale("2.5")).toBeUndefined();
  expect(parseTinyVocaPauseMs("150ms")).toBe(150);
  expect(parseTinyVocaPauseMs("0")).toBe(0);
  expect(parseTinyVocaPauseMs("1500")).toBeUndefined();
  expect(parseQwenRepetitionPenalty("1.15")).toBe(1.15);
  expect(parseQwenRepetitionPenalty("0.9")).toBeUndefined();
  expect(parseQwenStreamingInterval("1.5s")).toBe(1.5);
  expect(parseQwenStreamingInterval("0.1")).toBeUndefined();
});

test("parses macOS audio output devices from system_profiler JSON", () => {
  const sample = JSON.stringify({
    SPAudioDataType: [
      {
        _items: [
          { _name: "USB Mic Only", coreaudio_device_input: 1 },
          { _name: "KM-HIFI_384khz", coreaudio_device_output: 2 },
          {
            _name: "MacBook Pro Speakers",
            coreaudio_device_output: 2,
            coreaudio_default_audio_output_device: "spaudio_yes",
          },
          { _name: "MacBook Pro Speakers", coreaudio_device_output: 2 },
        ],
      },
    ],
  });
  expect(parseVoiceOutputDevices(sample)).toEqual([
    { name: "KM-HIFI_384khz", isDefault: false },
    { name: "MacBook Pro Speakers", isDefault: true },
  ]);
  expect(parseVoiceOutputDevices("not json")).toEqual([]);
});

test("UtteranceDetector and VoiceTurns apply threshold, pause, and barge-in updates immediately", () => {
  const onsets: number[] = [];
  const utterances: Buffer[] = [];
  const detector = new UtteranceDetector(
    1000,
    () => onsets.push(1),
    (pcm) => utterances.push(pcm),
    undefined,
    undefined,
    25,
  );
  const frame = (amp: number) => {
    const buf = Buffer.alloc(640);
    for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(amp, i);
    return buf;
  };
  // Below initial threshold (1000): no onset
  for (let i = 0; i < 10; i++) detector.push(frame(600));
  expect(onsets).toHaveLength(0);

  // Lower threshold and shorten pause live
  detector.setThreshold(500);
  detector.setPauseMs(200);
  for (let i = 0; i < 8; i++) detector.push(frame(600));
  expect(onsets).toHaveLength(1);
  // 200ms = 10 frames of 20ms silence should now flush immediately
  for (let i = 0; i < 10; i++) detector.push(frame(0));
  expect(utterances).toHaveLength(1);

  // VoiceTurns.setBargeIn toggles interruption live
  let cancelled = 0;
  const turns = new VoiceTurns(
    {
      transcribe: async () => "hi",
      prompt: async () => "",
      cancel: async () => {
        cancelled++;
      },
      hasTypedTurn: () => true,
      silence: () => false,
      speak: async () => true,
      log: () => {},
    },
    false,
  );
  expect(turns.onset()).toBe(false);
  expect(cancelled).toBe(0);
  turns.setBargeIn(true);
  expect(turns.onset()).toBe(true);
  expect(cancelled).toBe(1);
});

test("builds per-model MLX and Sherpa STT options and parses custom values", () => {
  expect(parseSttDelayMs("320ms")).toBe(320);
  expect(parseSttDelayMs("40")).toBeUndefined();
  expect(parseSttDelayMs("3000")).toBeUndefined();
  expect(parseAttContextSize("[56, 6]")).toEqual([56, 6]);
  expect(parseAttContextSize("70 13")).toEqual([70, 13]);
  expect(parseAttContextSize("0, 6")).toBeUndefined();
  expect(parseWhisperFrameThreshold("30")).toBe(30);
  expect(parseWhisperFrameThreshold("2")).toBeUndefined();
  expect(parseHotwordsList("OpenTUI, Relay\nOpenTUI, Bitbucket")).toEqual(["OpenTUI", "Relay", "Bitbucket"]);
  expect(parseLanguageCode("en-US")).toBe("en-US");
  expect(parseLanguageCode("auto")).toBe("auto");
  expect(parseLanguageCode("bad lang!")).toBeUndefined();

  // Cohere defaults to clean + en, and respects overrides
  expect(
    buildMlxSttOptions({ backend: "mlx", directory: "/m", modelType: "cohere_asr_v2" }, {}, "plain", true),
  ).toEqual({ transcript_mode: "clean", language: "en" });
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "cohere_asr_v2" },
      { cohereMode: "verbatim", cohereLanguage: "auto" },
      "plain",
      false,
    ),
  ).toEqual({ max_tokens: 512, transcript_mode: "verbatim", language: "auto" });

  // Nemotron 3.5 ASR streaming delay vs explicit context size
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "nemotron_asr" },
      { nemotronAsrLanguage: "en-US", nemotronAsrDelayMs: 320 },
      "plain",
      true,
    ),
  ).toEqual({ language: "en-US", transcription_delay_ms: 320 });
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "nemotron_asr" },
      { nemotronAsrLanguage: "de-DE", nemotronAsrContextSize: [70, 6], nemotronAsrDelayMs: 320 },
      "plain",
      true,
    ),
  ).toEqual({ language: "de-DE", att_context_size: [70, 6] });

  // Voxtral Realtime transcription delay
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "voxtral_realtime" },
      { voxtralDelayMs: 960 },
      "plain",
      true,
    ),
  ).toEqual({ transcription_delay_ms: 960 });

  // MLX Whisper: always transcribe, sensitivity, prompt, hotwords, language
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "whisper", generateOptions: { temperature: 0 } },
      { whisperLanguage: "en", whisperFrameThreshold: 35, whisperPrompt: "Relay", whisperHotwords: ["OpenTUI"] },
      "plain",
      true,
    ),
  ).toEqual({
    temperature: 0,
    task: "transcribe",
    language: "en",
    frame_threshold: 35,
    initial_prompt: "Relay",
    hotwords: ["OpenTUI"],
  });

  // Nemotron 3.5 Transcribe: task, language, system_prompt, hotwords, speculative
  expect(
    buildMlxSttOptions(
      { backend: "mlx", directory: "/m", modelType: "nemotron_transcribe" },
      {
        nemotronTranscribeLanguage: "en",
        nemotronTranscribePrompt: "Coding terms",
        nemotronTranscribeHotwords: ["OpenTUI"],
        nemotronTranscribeSpeculative: true,
      },
      "saa",
      false,
    ),
  ).toEqual({
    max_tokens: 512,
    task: "saa",
    language: "en",
    system_prompt: "Coding terms",
    hotwords: ["OpenTUI"],
    speculative: true,
  });

  // Sherpa Whisper: always transcribe + optional language
  expect(
    buildSherpaSttArgs(["--whisper-encoder=e.onnx", "--whisper-task=transcribe"], { whisperLanguage: "fr" }),
  ).toEqual(["--whisper-encoder=e.onnx", "--whisper-task=transcribe", "--whisper-language=fr"]);
  expect(
    buildSherpaSttArgs(["--whisper-encoder=e.onnx", "--whisper-task=transcribe"], { whisperLanguage: "auto" }),
  ).toEqual(["--whisper-encoder=e.onnx", "--whisper-task=transcribe"]);

  // Sherpa Parakeet: decoding method + hotwords automatically forces modified_beam_search
  expect(buildSherpaSttArgs(["--transducer-encoder=e.onnx"], { parakeetDecoding: "greedy_search" })).toEqual([
    "--transducer-encoder=e.onnx",
  ]);
  expect(buildSherpaSttArgs(["--transducer-encoder=e.onnx"], { parakeetDecoding: "modified_beam_search" })).toEqual([
    "--transducer-encoder=e.onnx",
    "--decoding-method=modified_beam_search",
  ]);
  expect(
    buildSherpaSttArgs(["--transducer-encoder=e.onnx"], { parakeetHotwords: ["OpenTUI"] }, "/tmp/hotwords.txt"),
  ).toEqual([
    "--transducer-encoder=e.onnx",
    "--decoding-method=modified_beam_search",
    "--hotwords-file=/tmp/hotwords.txt",
  ]);
});
