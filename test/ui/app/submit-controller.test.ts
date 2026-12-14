import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { ThreadInfo } from "../../../src/core/threads";
import { PluginRunner } from "../../../src/plugins/runner";
import { isPromptDispatchReserved, releaseCurrentPromptDispatch } from "../../../src/ui/app/prompt-dispatch";
import { store } from "../../../src/ui/app/runtime-store";
import { createSubmitController, type SubmitController } from "../../../src/ui/app/submit-controller";

test("aborting a voice prompt blocked in a plugin hook releases dispatch and resumes the typed queue", async () => {
  const thread: ThreadInfo = {
    id: "voice-admission-test",
    title: "Voice admission",
    cwd: tmpdir(),
    workspaceKind: "local",
    sessionId: "voice-session",
    status: "paused",
    archived: false,
  };
  const app = { state: { activeThreadId: thread.id, connecting: false, threads: [thread] } } as Parameters<
    SubmitController["submitPromptToAgent"]
  >[1];
  const runner = new PluginRunner({ cwd: thread.cwd });
  const previousRunner = store.pluginRunner;
  const reachedHook = Promise.withResolvers<void>();
  const finishHook = Promise.withResolvers<string>();
  const events: string[] = [];
  const unexpected = () => {
    throw new Error("Unexpected prompt dispatch");
  };
  const { submitPromptToAgent } = createSubmitController({
    queuePrompt(input) {
      events.push(`queued:${input}`);
      return true;
    },
    drainReadyPromptQueue(_app, id) {
      expect(isPromptDispatchReserved(id)).toBe(false);
      events.push(`drained:${id}`);
      return true;
    },
    setQueueFocusIndex: unexpected,
    isEditingQueuedPrompt: () => false,
    admitPromptToThreadQueue: unexpected,
    threadClient: unexpected,
    ensureThreadSession: unexpected,
    threadUiAdapter: unexpected,
    agentSlashSkillInvocationEcho: unexpected,
    threadNotificationContext: unexpected,
    getThreadPendingQueue: unexpected,
  });
  try {
    await runner.register({
      info: { id: "admission-hook", name: "Admission hook", path: "/admission-hook" },
      factory: (relay) => {
        relay.input.onBeforeSubmit(() => {
          reachedHook.resolve();
          return finishHook.promise;
        });
      },
    });
    store.pluginRunner = runner;
    const admission = new AbortController();
    const pending = submitPromptToAgent("voice", app, "in-place", {
      source: "plugin",
      queueIfBusy: false,
      targetThreadId: thread.id,
      signal: admission.signal,
    });
    await reachedHook.promise;
    await submitPromptToAgent("typed", app, "in-place", { targetThreadId: thread.id });
    expect(events).toEqual(["queued:typed"]);
    admission.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toEqual(["queued:typed", `drained:${thread.id}`]);
  } finally {
    finishHook.resolve("voice");
    releaseCurrentPromptDispatch(thread.id);
    store.pluginRunner = previousRunner;
    runner.dispose();
  }
});
