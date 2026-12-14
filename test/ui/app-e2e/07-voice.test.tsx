import { join } from "node:path";
import { expect, mock, spyOn, test } from "bun:test";
import * as localVoice from "../../../src/platform/local-voice";
import * as voiceModels from "../../../src/platform/voice-models";
import { store } from "../../../src/ui/app/runtime-store";
import {
  acpAgentMessageChunk,
  acpPromptResponse,
  configureFauxAgent,
  createFauxAcpAgent,
  renderFauxApp,
  submitPrompt,
  tmpWorkspace,
  waitFor,
  waitForConnected,
} from "./helpers";

test.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "routes a voice transcript through the mounted TUI and speaks the streamed assistant reply",
  async () => {
    configureFauxAgent();
    const cwd = tmpWorkspace();
    const activeModel = join(cwd, "First recognizer");
    const nextModel = join(cwd, "Second recognizer");
    const models = spyOn(voiceModels, "listVoiceModels").mockResolvedValue([activeModel, nextModel]);
    const microphones = spyOn(localVoice, "listVoiceInputDevices").mockResolvedValue([
      { index: 2, name: "Fixture Microphone" },
    ]);
    const outputs = spyOn(localVoice, "listVoiceOutputDevices").mockResolvedValue([
      { name: "MacBook Pro Speakers", isDefault: true },
      { name: "Studio Headphones", isDefault: false },
    ]);
    let turns: localVoice.VoiceTurns | undefined;
    const micReady = Promise.withResolvers<void>();
    const livePlayback = mock((_value: Parameters<localVoice.VoiceControls["setPlayback"]>[0]) => {});
    const liveModel = mock(async (_modelPath: string) => {});
    const liveThreshold = mock((_threshold: number) => {});
    const liveBargeIn = mock((_enabled: boolean) => {});
    const liveTranscript = mock((_settings: Parameters<localVoice.VoiceControls["setTranscript"]>[0]) => {});
    const liveSttOptions = mock((_options: Parameters<localVoice.VoiceControls["setSttOptions"]>[0]) => {});
    const spoken: string[] = [];
    const faults: string[] = [];
    const playbackStopped = Promise.withResolvers<boolean>();
    let interruptedPlayback = false;
    const capture = spyOn(localVoice, "runLocalVoice").mockImplementation(async (_options, io, signal) => {
      turns = new localVoice.VoiceTurns({
        transcribe: async (pcm) => (pcm.length > 640 ? "My spoken interruption" : pcm.toString()),
        prompt: (text, output, cutoff, onDispatch) => io.prompt(text, output, signal, cutoff, onDispatch),
        cancel: () => io.cancel(signal),
        hasTypedTurn: io.hasTypedTurn,
        silence: () => {
          if (!spoken.includes("Interrupt this reply.") || interruptedPlayback) return false;
          interruptedPlayback = true;
          playbackStopped.resolve(false);
          return true;
        },
        async speak(text) {
          spoken.push(text);
          if (text === "Interrupt this reply.") return playbackStopped.promise;
          return true;
        },
        log: (text) => faults.push(text),
      });
      await micReady.promise;
      if (signal.aborted) return;
      io.started?.({
        setMuted: (value) => turns?.setMuted(value),
        setSpokenReplies: (value) => turns?.setSpokenReplies(value),
        followReply: (follow) => turns?.followReply(follow),
        setPlayback: livePlayback,
        setModel: liveModel,
        setThreshold: liveThreshold,
        setBargeIn: liveBargeIn,
        setTranscript: liveTranscript,
        setSttOptions: liveSttOptions,
        setPreviewing: async () => {},
      });
      io.inputLevel?.(200);
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await turns.drain();
    });
    const faux = createFauxAcpAgent({
      promptDelayMs: 500,
      promptDelaySequenceMs: [500, 500, 500, 500, 3000, 500],
      settlePromptAfterCancelMs: 350,
      rejectConcurrentPrompts: true,
    });
    faux.setDefaultResponse(acpPromptResponse({ inputTokens: 1, outputTokens: 2 }));
    const app = await renderFauxApp(cwd, faux);
    try {
      await waitForConnected(app);
      await app.mockInput.typeText("/voice mic");
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Fixture Microphone");
      });
      app.mockInput.pressArrow("down");
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Microphone: Fixture Microphone");
      });
      await app.mockInput.typeText("/voice sensitivity -45");
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Speech threshold: -45 dBFS");
      });
      await app.mockInput.typeText("/voice on");
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(capture).toHaveBeenCalledTimes(1);
        expect(app.captureCharFrame()).toContain("Voice starting");
        expect(app.captureCharFrame()).not.toContain("STT: First recognizer");
      });
      micReady.resolve();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Listening");
        expect(app.captureCharFrame()).not.toContain("Muted");
        expect(app.captureCharFrame()).toContain("Mic -44 / -45 dBFS");
        const voiceRow = app
          .captureCharFrame()
          .split("\n")
          .find((line) => line.includes("Listening"));
        expect(voiceRow).toContain("Spoken replies on");
        expect(voiceRow).toContain("STT: First recognizer");
        expect(voiceRow).toContain("TTS: Qwen3-TTS 0.6B CustomVoice");
      });
      app.renderer.resize(80, 35);
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("STT: First recognizer · TTS: Qwen3-TTS 0.6B CustomVoice");
      });
      app.renderer.resize(100, 30);

      expect(capture.mock.calls[0]?.[0]).toMatchObject({
        micName: "Fixture Microphone",
        threshold: localVoice.voiceThresholdFromDb(-45),
      });
      await submitPrompt(app, "/voice speed 1.35");
      await waitFor(() => expect(livePlayback).toHaveBeenLastCalledWith(expect.objectContaining({ speed: 1.35 })));
      await submitPrompt(app, "/voice speaker default");
      await waitFor(() => expect(livePlayback).toHaveBeenCalledTimes(2));
      await submitPrompt(app, "/voice synthesis 1.7b");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("TTS: Qwen3-TTS 1.7B CustomVoice");
      });
      await submitPrompt(app, "/voice output");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Studio Headphones");
      });
      app.mockInput.pressArrow("down");
      app.mockInput.pressArrow("down");
      app.mockInput.pressEnter();
      await waitFor(() =>
        expect(livePlayback).toHaveBeenLastCalledWith(expect.objectContaining({ outputDevice: "Studio Headphones" })),
      );
      await submitPrompt(app, "/voice models");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("First recognizer (in use)");
        expect(app.captureCharFrame()).toContain("Second recognizer");
      });
      app.mockInput.pressArrow("down");
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(liveModel).toHaveBeenCalledWith(nextModel);
        expect(app.captureCharFrame()).toContain("STT: Second recognizer");
      });
      await submitPrompt(app, "/voice sensitivity -45");
      await waitFor(() => expect(liveThreshold).toHaveBeenLastCalledWith(localVoice.voiceThresholdFromDb(-45)));
      await submitPrompt(app, "/voice barge-in off");
      await waitFor(() => expect(liveBargeIn).toHaveBeenLastCalledWith(false));
      await submitPrompt(app, "/voice barge-in on");
      await waitFor(() => expect(liveBargeIn).toHaveBeenLastCalledWith(true));
      expect(capture).toHaveBeenCalledTimes(1);
      const target = capture.mock.calls[0]![1].captureTarget!;
      await submitPrompt(app, "/voice design");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Name your new voice");
      });
      const name = target();
      expect(name.kind).toBe("dictation");
      if (name.kind === "dictation") expect(name.insert("Narrator")).toBe(true);
      app.mockInput.pressEnter();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Voice design style prompt");
      });
      const style = target();
      if (name.kind === "dictation") expect(name.insert("late text")).toBe(false);
      expect(style.kind).toBe("dictation");
      if (style.kind === "dictation") expect(style.insert("Calm and measured")).toBe(true);
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Calm and measured");
      });
      app.mockInput.pressEnter();
      await waitFor(() => expect(target().kind).toBe("blocked"));
      expect(faux.prompts).toHaveLength(0);
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Voice draft");
      });
      app.mockInput.pressEscape();
      await waitFor(() => expect(target().kind).toBe("chat"));
      const preview = capture.mock.calls[0]![1].transcriptPreview!;
      await app.mockInput.typeText("A typed question");
      preview("hello really");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Voice: hello really");
        expect(app.captureCharFrame()).toContain("A typed question");
      });
      app.renderer.resize(62, 30);
      preview(`${"earlier words ".repeat(20)}latest-token`);
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("latest-token");
        expect(app.captureCharFrame()).toContain("A typed question");
      });
      app.renderer.resize(100, 30);
      preview("hello relay");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Voice: hello relay");
        expect(app.captureCharFrame()).not.toContain("hello really");
        expect(faux.prompts).toHaveLength(0);
      });
      turns!.enqueue(Buffer.from("Hello Relay"));
      await waitFor(() => {
        app.renderOnce();
        expect(faux.prompts).toEqual(["Hello Relay"]);
        expect(app.captureCharFrame()).not.toContain("Voice: hello relay");
        expect(app.captureCharFrame()).toContain("A typed question");
      });
      // Leave the typed draft out of the way for the mute command below.
      app.mockInput.pressKey("u", { ctrl: true });
      faux.emit(acpAgentMessageChunk("Hello from the agent. "));
      await waitFor(() => expect({ spoken, faults }).toMatchObject({ spoken: ["Hello from the agent."] }));
      faux.emit(acpAgentMessageChunk("A final fragment"));
      await waitFor(() => expect(spoken).toEqual(["Hello from the agent.", "A final fragment"]));
      await turns!.drain();
      turns!.enqueue(Buffer.from("A tool-only turn"));
      await waitFor(() => expect(faux.prompts).toHaveLength(2));
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("without a text reply to speak");
      });
      expect(spoken).toHaveLength(2);
      await turns!.drain();
      await submitPrompt(app, "/voice mute on");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Muted");
        expect(app.captureCharFrame()).not.toContain("Listening");
      });
      expect(turns!.onset()).toBe(false);
      turns!.enqueue(Buffer.from("discard me"));
      await submitPrompt(app, "A typed question");
      await waitFor(() => expect(faux.prompts.at(2)).toBe("A typed question"));
      faux.emit(acpAgentMessageChunk("An audible typed reply."));
      await waitFor(() => expect(spoken.at(-1)).toBe("An audible typed reply."));
      await turns!.drain();
      await submitPrompt(app, "/voice replies off");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Spoken replies off");
      });
      await submitPrompt(app, "Another typed question");
      await waitFor(() => expect(faux.prompts).toHaveLength(4));
      faux.emit(acpAgentMessageChunk("Only in the transcript."));
      await turns!.drain();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Only in the transcript.");
      });
      expect(spoken).toEqual(["Hello from the agent.", "A final fragment", "An audible typed reply."]);
      await submitPrompt(app, "/voice replies on");
      await submitPrompt(app, "/voice mute off");
      await waitFor(() => {
        app.renderOnce();
        const frame = app.captureCharFrame();
        expect(frame).toContain("Listening");
        expect(frame).not.toContain("Muted");
      });
      await submitPrompt(app, "A typed turn to interrupt");
      await waitFor(() => expect(faux.prompts).toHaveLength(5));
      faux.emit(acpAgentMessageChunk("Interrupt this reply. Do not resume this sentence."));
      await waitFor(() => expect(spoken.at(-1)).toBe("Interrupt this reply."));
      const detector = new localVoice.UtteranceDetector(
        localVoice.defaultVoiceThreshold,
        () => expect(turns!.onset()).toBe(true),
        (pcm) => turns!.enqueue(pcm),
      );
      detector.push(Buffer.alloc(8 * 640, Buffer.from([0, 32])));
      expect(interruptedPlayback).toBe(true);
      detector.push(Buffer.alloc(25 * 640));
      await waitFor(() => expect(faux.cancellations).toBe(1));
      expect(faux.prompts).toHaveLength(5);
      faux.emit(acpAgentMessageChunk("Late reply from cancelled turn."));
      await waitFor(() => expect(faux.prompts.at(-1)).toBe("My spoken interruption"));
      faux.emit(acpAgentMessageChunk("A reply to the spoken interruption."));
      await waitFor(() =>
        expect(spoken.slice(-2)).toEqual(["Interrupt this reply.", "A reply to the spoken interruption."]),
      );
      expect(spoken).not.toContain("Do not resume this sentence.");
      expect(spoken).not.toContain("Late reply from cancelled turn.");
      await submitPrompt(app, "/voice auto-submit off");
      await waitFor(() => {
        app.renderOnce();
        expect(target().kind).toBe("draft");
        expect(app.captureCharFrame()).toContain("Draft only");
      });
      await app.mockInput.typeText("Typed prefix:");
      const captureDraft = localVoice.createVoiceCapture({
        threshold: localVoice.defaultVoiceThreshold,
        turns: turns!,
        target,
        transcribe: async () => "Dictated text.",
        onError: (error) => faults.push(String(error)),
      });
      captureDraft.push(Buffer.alloc(8 * 640, Buffer.from([0, 32])));
      captureDraft.push(Buffer.alloc(25 * 640));
      await captureDraft.drain();
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).toContain("Typed prefix: Dictated text.");
      });
      expect(faux.prompts).toHaveLength(6);
      expect(faux.cancellations).toBe(1);
      app.mockInput.pressEnter();
      await waitFor(() => expect(faux.prompts.at(-1)).toBe("Typed prefix: Dictated text."));
      await submitPrompt(app, "/voice auto-submit on");
      await waitFor(() => expect(target().kind).toBe("chat"));
      await turns!.drain();
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      const hook = store.pluginRunner!.onPromptBeforeSubmit(
        { id: "voice-admission-test", name: "Voice admission test", path: "/voice-admission-test" },
        ({ text }) => {
          if (text !== "Held voice transcript") return text;
          held.resolve();
          return release.promise;
        },
      );
      try {
        turns!.enqueue(Buffer.from("Held voice transcript"));
        await held.promise;
        await submitPrompt(app, "/voice mute on");
        await waitFor(() => {
          app.renderOnce();
          expect(app.captureCharFrame()).toContain("Muted");
        });
        release.resolve("Held voice transcript");
        await turns!.drain();
        expect(faux.prompts).not.toContain("Held voice transcript");
      } finally {
        release.resolve("Held voice transcript");
        hook.dispose();
      }
      const admit = new AbortController();
      let attempted: Promise<void> | undefined;
      expect(
        await store.pluginRunner!.register({
          info: { id: "dispatch-abort-test", name: "Dispatch abort test", path: "/dispatch-abort-test" },
          factory(relay) {
            relay.commands.register("abort-at-dispatch", {
              description: "Test the last cancellation point before ACP submission",
              async run() {
                attempted = relay.agent.prompt("Never dispatch this prompt", {
                  signal: admit.signal,
                  waitForTurn: true,
                  onDispatch: () => admit.abort(),
                });
                await attempted;
              },
            });
          },
        }),
      ).toBe(true);
      await submitPrompt(app, "/abort-at-dispatch");
      await waitFor(() => expect(attempted).toBeDefined());
      await attempted;
      expect(admit.signal.aborted).toBe(true);
      expect(faux.prompts).not.toContain("Never dispatch this prompt");
      await submitPrompt(app, "/voice off");
      await waitFor(() => {
        app.renderOnce();
        expect(app.captureCharFrame()).not.toContain("STT: Second recognizer");
        expect(app.captureCharFrame()).not.toContain("TTS: Qwen3-TTS");
      });
    } finally {
      micReady.resolve();
      app.renderer.destroy();
      capture.mockRestore();
      outputs.mockRestore();
      microphones.mockRestore();
      models.mockRestore();
    }
  },
);
