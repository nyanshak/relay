import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Effect } from "effect";
import { AcpClient } from "../src/acp/client";
import { acpThreadEventFromSessionUpdate, textFromAcpThreadContent } from "../src/acp/thread-events";
import {
  acpClientOptionsForAgent,
  resolveAcpLaunchAgent,
  resolveAgentBehaviorProfileForLaunchAgent,
} from "../src/application/acp-orchestration";
import { ApprovalResponse } from "../src/core/events";
import { withPromptInputSystemReminders } from "../src/core/prompt-submission";
import {
  customReplyTone,
  maxCustomToneLength,
  replyTones,
  voiceCutoffReminder,
  voiceReplyReminder,
} from "../src/core/voice-reply";
import { runLocalVoice, terminalText } from "../src/platform/local-voice";
import { listVoiceModels } from "../src/platform/voice-models";
import { parseQwenSpeed, qwenSpeakers, type QwenSize } from "../src/platform/voice-qwen";
import {
  kokoroVoices,
  nanoEdgeVoices,
  tinyVocaVoices,
  ttsSynthesisChoices,
  type TtsEngine,
} from "../src/platform/voice-tts-models";

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "list-models": { type: "boolean" },
      "model-dir": { type: "string" },
      sherpa: { type: "string" },
      agent: { type: "string" },
      "acp-command": { type: "string" },
      mic: { type: "string", default: "default" },
      input: { type: "string" },
      "reduce-noise": { type: "boolean" },
      speaker: { type: "string" },
      synthesis: { type: "string", default: "0.6b" },
      speed: { type: "string" },
      tone: { type: "string" },
      "custom-tone": { type: "string" },
      threshold: { type: "string", default: "450" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: bash scripts/pinned-bun.sh run scripts/voice.ts [--list-models | --model-dir DIR]\n  [--agent NAME | --acp-command CMD] [--mic DEVICE | --input AUDIO_FILE] [--threshold RMS] [--reduce-noise] [--sherpa PATH]\n  [--synthesis 0.6b|1.7b|tiny-voca|kokoro|nano-edge|audio8] [--speaker ID] [--speed MULTIPLIER] [--tone natural|warm|direct|formal | --custom-tone TEXT]",
    );
    return;
  }
  if (values["list-models"]) {
    for (const model of await listVoiceModels()) console.log(model);
    return;
  }
  if (process.platform !== "darwin") throw new Error("Voice requires Apple Silicon and macOS.");
  const threshold = Number(values.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 32767) throw new Error("Invalid RMS threshold.");
  if (values.tone !== undefined && values["custom-tone"] !== undefined) {
    throw new Error("Use either --tone or --custom-tone, not both.");
  }
  const tone =
    values["custom-tone"] === undefined
      ? replyTones.find(({ value }) => value === (values.tone ?? "natural").toLowerCase())
      : customReplyTone(values["custom-tone"]);
  if (!tone)
    throw new Error(
      values["custom-tone"] === undefined
        ? "--tone must be natural, warm, direct, or formal."
        : `--custom-tone requires 1–${maxCustomToneLength} characters.`,
    );

  const rate = values.speed === undefined ? undefined : parseQwenSpeed(values.speed);
  if (values.speed !== undefined && rate === undefined) throw new Error("--speed must be a multiplier from 0.5 to 2.");
  const synthesisChoice = ttsSynthesisChoices.find((item) => item === values.synthesis.toLowerCase());
  if (!synthesisChoice) throw new Error(`--synthesis must be one of: ${ttsSynthesisChoices.join(", ")}.`);
  const engine: TtsEngine = synthesisChoice === "0.6b" || synthesisChoice === "1.7b" ? "qwen" : synthesisChoice;
  const size: QwenSize = synthesisChoice === "1.7b" ? "1.7b" : "0.6b";
  const speaker = values.speaker?.toLowerCase();
  if (speaker) {
    const valid =
      engine === "tiny-voca"
        ? tinyVocaVoices.map(({ id }) => id)
        : engine === "kokoro"
          ? kokoroVoices.map(({ id }) => id)
          : engine === "nano-edge"
            ? nanoEdgeVoices.map(({ id }) => id)
            : engine === "qwen"
              ? qwenSpeakers.map(({ id }) => id)
              : [];
    if (!valid.includes(speaker)) {
      throw new Error(
        valid.length
          ? `--speaker for ${synthesisChoice} must be one of: ${valid.join(", ")}.`
          : `--speaker is not supported with --synthesis ${synthesisChoice}.`,
      );
    }
  }
  const model = values["model-dir"] ? resolve(values["model-dir"]) : (await listVoiceModels())[0];
  if (!model) throw new Error("No Relay voice model; download one in the TUI or pass --model-dir.");
  const cwd = process.cwd();
  const agent = resolveAcpLaunchAgent(
    values.agent ?? (values["acp-command"] ? undefined : "code-agent"),
    values["acp-command"],
  );
  if (!agent) throw new Error("Agent runner not found.");
  let chunks: string[] | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  const client = new AcpClient(
    {
      onSessionUpdate: (update) => {
        const event = acpThreadEventFromSessionUpdate(update);
        if (event?.type === "agentMessage" && event.content) {
          const text = textFromAcpThreadContent(event.content, "message");
          if (text) chunks?.push(text);
        }
      },
      onProcessExit: (event) => {
        if (!event.expected) controller.abort(new Error(event.message ?? `Agent exited: ${event.reason}`));
      },
      onPermissionRequest: (request) => request.respond(ApprovalResponse.DENY),
      onElicitationRequest: (request) => request.respond({ action: "decline" }),
    },
    acpClientOptionsForAgent(agent, cwd, resolveAgentBehaviorProfileForLaunchAgent(agent)),
  );
  const interrupt = () => controller.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const session = await Effect.runPromise(
      client.connectEffect().pipe(Effect.andThen(client.newSessionEffect(cwd)), Effect.timeout("30 seconds")),
      { signal },
    );
    const fatal = (error: unknown) => {
      controller.abort(error instanceof Error ? error : new Error(String(error)));
    };
    await runLocalVoice(
      {
        model,
        sherpa: values.sherpa ? resolve(values.sherpa) : undefined,
        mic: values.mic,
        input: values.input,
        threshold,
        reduceNoise: values["reduce-noise"],
        playback: { engine, size, speaker, speed: rate },
      },
      {
        started: () =>
          console.log(terminalText(`Listening with ${model}. Recognition is local; transcripts go to ${agent.name}.`)),
        log: (text) => console.log(terminalText(text)),
        async prompt(text, _output, turnSignal, cutoff, onDispatch) {
          turnSignal.throwIfAborted();
          chunks = [];
          onDispatch();
          try {
            await Effect.runPromise(
              client
                .promptEffect(
                  withPromptInputSystemReminders(text, [voiceReplyReminder(tone), ...voiceCutoffReminder(cutoff)]),
                  session.sessionId,
                )
                .pipe(
                  Effect.timeout("60 seconds"),
                  Effect.tapError((error) => Effect.sync(() => fatal(error))),
                ),
              { signal: turnSignal },
            );
            return chunks.join("").trim();
          } finally {
            chunks = undefined;
          }
        },
        cancel: (turnSignal) =>
          Effect.runPromise(client.cancelEffect(session.sessionId).pipe(Effect.timeout("5 seconds")), {
            signal: turnSignal,
          }),
      },
      signal,
    );
    if (signal.reason instanceof Error && signal.reason.name !== "AbortError") throw signal.reason;
  } catch (error) {
    if (!signal.aborted || signal.reason?.name !== "AbortError") throw signal.reason ?? error;
  } finally {
    controller.abort();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    await Effect.runPromise(client.disposeEffect().pipe(Effect.timeoutOption("5 seconds")));
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(terminalText(String(error)));
    process.exitCode = 1;
  });
}
