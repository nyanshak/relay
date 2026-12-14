import { describe, expect, test } from "bun:test";

import { createPluginDialogController, type PluginDialogKeyboardEvent } from "../../../src/ui/app/plugin-dialogs";
import { PluginRunner, type RelayPluginInfo } from "../../../src/plugins";

const plugin: RelayPluginInfo = { id: "plugin", name: "Dialog Plugin", path: "/plugin" };

function key(
  name: string,
  sequence = name,
  overrides: Partial<PluginDialogKeyboardEvent> = {},
): PluginDialogKeyboardEvent {
  return {
    name,
    sequence,
    ctrl: false,
    meta: false,
    option: false,
    alt: false,
    ...overrides,
  };
}

describe("createPluginDialogController", () => {
  test("inserts dictation at the cursor only in the original plugin text dialog", async () => {
    const dialogs = createPluginDialogController();
    const input = dialogs.input(plugin, "Style", "", { defaultValue: "calm voice" });
    dialogs.handleKey({ name: "home" });
    expect(dialogs.dialogTextTarget({ ...plugin, id: "another-plugin" })).toBeUndefined();
    const target = dialogs.dialogTextTarget(plugin)!;
    expect(target.insert("clear\nmeasured")).toBe(true);
    expect(dialogs.current()).toMatchObject({ value: "clear measured calm voice" });
    dialogs.handleKey({ name: "return" });
    expect(await input).toBe("clear measured calm voice");
    expect(target.signal.aborted).toBe(true);
    const editor = dialogs.editor(plugin, "Sample", "Hello");
    expect(target.insert("stale")).toBe(false);
    expect(dialogs.dialogTextTarget(plugin)?.insert("friend")).toBe(true);
    expect(dialogs.current()).toMatchObject({ value: "Hello friend" });
    dialogs.cancelActive();
    await editor;
    const picker = dialogs.select(plugin, "Voice", ["Aiden"]);
    expect(dialogs.dialogTextTarget(plugin)).toBeUndefined();
    dialogs.cancelActive();
    await picker;
  });

  test("confirm resolves the selected action", async () => {
    const controller = createPluginDialogController();
    const result = controller.confirm(plugin, "Deploy", "Deploy to production?", { confirmLabel: "Deploy" });

    expect(controller.current()).toMatchObject({ kind: "confirm", selectedIndex: 0 });
    controller.handleKey(key("right"));
    expect(controller.current()).toMatchObject({ kind: "confirm", selectedIndex: 1 });
    controller.handleKey(key("return", "\r"));

    await expect(result).resolves.toBe(true);
    expect(controller.current()).toBeNull();
  });

  test("input edits text and resolves on enter", async () => {
    const controller = createPluginDialogController();
    const result = controller.input(plugin, "Environment", "prod");

    for (const character of "stage") controller.handleKey(key(character, character));
    controller.handleKey(key("backspace", "\b"));
    controller.handleKey(key("return", "\r"));

    await expect(result).resolves.toBe("stag");
  });

  test("input supports word and line movement and deletion modifiers", async () => {
    const controller = createPluginDialogController();
    const result = controller.input(plugin, "Search", "", { defaultValue: "alpha beta gamma" });

    controller.handleKey(key("left", undefined, { option: true }));
    expect(controller.current()).toMatchObject({ kind: "input", cursorOffset: 11 });
    controller.handleKey(key("backspace", undefined, { option: true }));
    expect(controller.current()).toMatchObject({ kind: "input", value: "alpha gamma", cursorOffset: 6 });
    controller.handleKey(key("right", undefined, { meta: true }));
    expect(controller.current()).toMatchObject({ kind: "input", cursorOffset: 11 });
    controller.handleKey(key("backspace", undefined, { meta: true }));
    expect(controller.current()).toMatchObject({ kind: "input", value: "", cursorOffset: 0 });
    controller.handleKey(key("return", "\r"));

    await expect(result).resolves.toBe("");
  });

  test("select resolves the highlighted item", async () => {
    const controller = createPluginDialogController();
    const result = controller.select(plugin, "Pick", [
      { value: "dev", label: "Development" },
      { value: "prod", label: "Production" },
    ]);

    controller.handleKey(key("down"));
    controller.handleKey(key("return", "\r"));

    await expect(result).resolves.toBe("prod");
  });

  test("select reports active highlights and cleans up the previous one on movement and close", async () => {
    const controller = createPluginDialogController();
    const confirm = controller.confirm(plugin, "First", "Message");
    const events: string[] = [];
    const result = controller.select(plugin, "Pick", ["one", "two"], {
      onHighlight(value) {
        events.push(`highlight:${value}`);
        return () => {
          events.push(`clean:${value}`);
        };
      },
    });
    expect(events).toEqual([]);
    controller.cancelActive();
    await expect(confirm).resolves.toBe(false);
    expect(events).toEqual(["highlight:one"]);
    controller.handleKey(key("home"));
    expect(events).toHaveLength(1);
    controller.handleKey(key("down"));
    expect(events).toEqual(["highlight:one", "clean:one", "highlight:two"]);
    controller.handleKey(key("return", "\r"));
    expect(events.at(-1)).toBe("clean:two");
    await expect(result).resolves.toBe("two");
  });

  test("select cleans the active highlight on plugin unload, without previewing queued options", async () => {
    const controller = createPluginDialogController();
    const events: string[] = [];
    const onHighlight = (value: string) => {
      events.push(`highlight:${value}`);
      return () => {
        events.push(`clean:${value}`);
      };
    };
    const active = controller.select(plugin, "Active", ["a"], { onHighlight });
    const queued = controller.select(plugin, "Queued", ["b"], { onHighlight });
    controller.clearPlugin(plugin);
    await expect(active).resolves.toBeUndefined();
    await expect(queued).resolves.toBeUndefined();
    expect(events).toEqual(["highlight:a", "clean:a"]);
  });

  test("routes highlight failures to the owning runner and isolates unload cleanup errors", async () => {
    const dialogs = createPluginDialogController();
    const oldRunner = new PluginRunner({ cwd: process.cwd(), dialogs });
    const runner = new PluginRunner({ cwd: process.cwd(), dialogs });
    try {
      expect(
        await runner.register({
          info: plugin,
          factory(relay) {
            void relay.ui.select("Preview", ["one", "two"], {
              onHighlight(value) {
                if (value === "one") throw new Error("Preview threw on highlight");
                return () => {
                  relay.ui.getTheme();
                }; // This runtime is already stale during dispose.
              },
            });
          },
        }),
      ).toBe(true);
      expect(runner.diagnostics.at(-1)?.message).toContain("Preview threw on highlight");
      expect(oldRunner.diagnostics).toEqual([]);
      dialogs.handleKey(key("down"));
      expect(() => runner.dispose()).not.toThrow();
      expect(runner.diagnostics.at(-1)?.message).toContain("Plugin select highlight cleanup failed");
      expect(dialogs.current()).toBeNull();
    } finally {
      runner.dispose();
      oldRunner.dispose();
    }
  });

  test("clearPlugin cancels active and queued dialogs for that plugin", async () => {
    const controller = createPluginDialogController();
    const otherPlugin: RelayPluginInfo = { id: "other", name: "Other", path: "/other" };
    const first = controller.confirm(plugin, "First", "first");
    const second = controller.input(plugin, "Second");
    const third = controller.confirm(otherPlugin, "Third", "third", { defaultValue: true });

    controller.clearPlugin(plugin);

    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBeUndefined();
    expect(controller.current()).toMatchObject({ kind: "confirm", plugin: otherPlugin });
    controller.handleKey(key("return", "\r"));
    await expect(third).resolves.toBe(true);
  });

  test("abort signal dismisses a pending dialog", async () => {
    const controller = createPluginDialogController();
    const abortController = new AbortController();
    const result = controller.input(plugin, "Value", "", { signal: abortController.signal });

    abortController.abort();

    await expect(result).resolves.toBeUndefined();
    expect(controller.current()).toBeNull();
  });
});
