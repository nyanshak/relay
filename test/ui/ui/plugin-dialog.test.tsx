import { describe, expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { testRender } from "@opentui/solid";

import { PluginDialogModal } from "../../../src/ui/component/plugin-dialog";
import { getColors } from "../../../src/ui/context/theme";
import { createPluginDialogController, type PluginDialogState } from "../../../src/ui/app/plugin-dialogs";
import type { RelayPluginInfo } from "../../../src/plugins";

const plugin: RelayPluginInfo = { id: "plugin", name: "Dialog Plugin", path: "/plugin" };

describe("PluginDialogModal", () => {
  test("renders a confirm dialog with selected action hints", async () => {
    const colors = getColors();
    const [dialog] = createSignal<PluginDialogState | null>({
      id: 1,
      kind: "confirm",
      plugin,
      title: "Deploy",
      message: "Deploy to production?",
      selectedIndex: 1,
      confirmLabel: "Deploy",
      cancelLabel: "Cancel",
    });
    let app: Awaited<ReturnType<typeof testRender>> | undefined;

    try {
      app = await testRender(
        () => (
          <box width="100%" height="100%" backgroundColor={colors.bg}>
            <PluginDialogModal dialog={dialog} onCancel={() => {}} />
          </box>
        ),
        { width: 90, height: 24, targetFps: 30 },
      );

      await app.renderOnce();
      const frame = app.captureCharFrame();

      expect(frame).toContain("Deploy");
      expect(frame).toContain("Dialog Plugin");
      expect(frame).toContain("Deploy to production?");
      expect(frame).toContain("Cancel");
      expect(frame).toContain(" Deploy ");
      expect(frame).not.toContain("› Deploy");
      expect(frame).not.toContain("[ Deploy ]");
      expect(frame).toContain("←/→ · enter · y/n · esc");

      const lines = frame.split("\n");
      const titleRow = lines.findIndex((line) => line.includes("Deploy") && line.includes("Dialog Plugin"));
      const messageRow = lines.findIndex((line) => line.includes("Deploy to production?"));
      const actionRow = lines.findIndex((line) => line.includes("Cancel") && line.includes(" Deploy "));
      const footerRow = lines.findIndex((line) => line.includes("←/→ · enter · y/n · esc"));
      expect(messageRow - titleRow).toBe(2);
      expect(actionRow - messageRow).toBe(2);
      expect(footerRow - actionRow).toBe(1);
    } finally {
      app?.renderer.destroy();
    }
  });

  test("renders input text with cursor and placeholder", async () => {
    const colors = getColors();
    const [dialog, setDialog] = createSignal<PluginDialogState | null>({
      id: 2,
      kind: "input",
      plugin,
      title: "Environment",
      placeholder: "prod",
      value: "stae",
      cursorOffset: 3,
    });
    let app: Awaited<ReturnType<typeof testRender>> | undefined;

    try {
      app = await testRender(
        () => (
          <box width="100%" height="100%" backgroundColor={colors.bg}>
            <PluginDialogModal dialog={dialog} onCancel={() => {}} />
          </box>
        ),
        { width: 80, height: 18, targetFps: 30 },
      );

      await app.renderOnce();
      expect(app.captureCharFrame()).toContain("sta▌e");

      setDialog({
        id: 3,
        kind: "input",
        plugin,
        title: "Environment",
        placeholder: "prod",
        value: "",
        cursorOffset: 0,
      });
      await app.renderOnce();
      expect(app.captureCharFrame()).toContain("▌prod");
    } finally {
      app?.renderer.destroy();
    }
  });

  test("keeps the caret and editable text visible when reopening a long custom tone", async () => {
    const controller = createPluginDialogController();
    const saved = `Start with a summary. ${"Keep the wording plain. ".repeat(6)}End with a question.`;
    const result = controller.input(plugin, "Describe your reply tone", "", { defaultValue: saved });
    const key = (name: string, sequence = name) =>
      controller.handleKey({
        name,
        sequence,
        ctrl: false,
        meta: false,
        option: false,
        alt: false,
      });
    const app = await testRender(
      () => <PluginDialogModal dialog={controller.current} onCancel={controller.cancelActive} />,
      {
        width: 65,
        height: 18,
        targetFps: 30,
      },
    );
    try {
      await app.renderOnce();
      expect(app.captureCharFrame()).toContain("End with a question.▌");
      key("home");
      await app.renderOnce();
      expect(app.captureCharFrame()).toContain("▌Start with a summary.");
      key("end");
      key("backspace", "\b");
      key("!", "!");
      await app.renderOnce();
      expect(app.captureCharFrame()).toContain("End with a question!▌");
      key("return", "\r");
      await expect(result).resolves.toBe(`${saved.slice(0, -1)}!`);
    } finally {
      controller.cancelActive();
      app.renderer.destroy();
    }
  });

  test("uses available width in select dialogs without prematurely truncating labels or descriptions", async () => {
    const colors = getColors();
    const [dialog, setDialog] = createSignal<PluginDialogState | null>({
      id: 4,
      kind: "select",
      plugin,
      title: "Whisper streaming sensitivity (AlignAtt frame threshold)",
      selectedIndex: 2,
      items: [
        { value: "15", label: "15 · Fast (earlier partials)" },
        { value: "25", label: "25 · Balanced (default) (selected)" },
        { value: "40", label: "40 · Accurate (more stable emissions)" },
        { value: "custom", label: "Custom · 5–100 frames" },
      ],
    });
    let app: Awaited<ReturnType<typeof testRender>> | undefined;

    try {
      app = await testRender(
        () => (
          <box width="100%" height="100%" backgroundColor={colors.bg}>
            <PluginDialogModal dialog={dialog} onCancel={() => {}} />
          </box>
        ),
        { width: 100, height: 20, targetFps: 30 },
      );

      await app.renderOnce();
      const frame = app.captureCharFrame();
      expect(frame).toContain("40 · Accurate (more stable emissions)");
      expect(frame).toContain("25 · Balanced (default) (selected)");
      expect(frame).not.toContain("more stable em...");

      // Mixed labels and descriptions share space so neither is needlessly cut off.
      setDialog({
        id: 5,
        kind: "select",
        plugin,
        title: "Qwen3-TTS options",
        selectedIndex: 0,
        items: [
          {
            value: "temperature",
            label: "Temperature · 0.9",
            description: "Controls vocal randomness and expressiveness (0.05–2.0)",
          },
          {
            value: "very-long-label",
            label: "Inter-sentence pause duration · 120 ms (default)",
            description: "Silence between sentences",
          },
          {
            value: "back",
            label: "Back to text-to-speech settings menu",
          },
        ],
      });
      await app.renderOnce();
      const mixedFrame = app.captureCharFrame();
      expect(mixedFrame).toContain("Controls vocal randomness and expressiveness (0.05–2.0)");
      expect(mixedFrame).toContain("Inter-sentence pause duration · 120 ms (default)");
      expect(mixedFrame).toContain("Silence between sentences");
      expect(mixedFrame).toContain("Back to text-to-speech settings menu");
    } finally {
      app?.renderer.destroy();
    }
  });

  test("scales visible select rows on taller terminals and handles wide CJK labels without clipping", async () => {
    const colors = getColors();
    const [dialog] = createSignal<PluginDialogState | null>({
      id: 6,
      kind: "select",
      plugin,
      title: "Tall CJK menu",
      selectedIndex: 0,
      items: [
        { value: "cjk", label: "日本語カスタム音声", description: "Wide CJK voice label alignment" },
        ...Array.from({ length: 11 }, (_, i) => ({
          value: `item-${i + 1}`,
          label: `Option ${i + 1}`,
          description: `Description ${i + 1}`,
        })),
      ],
    });
    let app: Awaited<ReturnType<typeof testRender>> | undefined;
    try {
      app = await testRender(
        () => (
          <box width="100%" height="100%" backgroundColor={colors.bg}>
            <PluginDialogModal dialog={dialog} onCancel={() => {}} />
          </box>
        ),
        { width: 88, height: 32, targetFps: 30 },
      );
      await app.renderOnce();
      const frame = app.captureCharFrame();
      expect(frame).toContain("日本語カスタム音声");
      expect(frame).toContain("Wide CJK voice label alignment");
      expect(frame).toContain("Option 11");
      expect(frame).not.toContain("1-8 of 12");
    } finally {
      app?.renderer.destroy();
    }
  });
});
