import type { RelayPluginFactory } from "../types";
import { voicePlugin } from "./voice";

export interface BundledRelayPlugin {
  readonly id: string;
  readonly name: string;
  readonly script: string;
  readonly factory: RelayPluginFactory;
  readonly description?: string;
  readonly author?: string;
}

export const BUNDLED_RELAY_PLUGINS: readonly BundledRelayPlugin[] = [
  {
    id: "voice",
    name: "Voice",
    script: "voice.ts",
    factory: voicePlugin,
    description: "Local terminal voice chat on macOS",
  },
];
