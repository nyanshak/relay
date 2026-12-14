export type CohereTranscriptMode = "clean" | "verbatim";
export type ParakeetDecodingMethod = "greedy_search" | "modified_beam_search";

export interface VoiceSttModelOptions {
  readonly cohereMode?: CohereTranscriptMode;
  readonly cohereLanguage?: string;
  readonly nemotronAsrLanguage?: string;
  readonly nemotronAsrDelayMs?: number;
  readonly nemotronAsrContextSize?: readonly [number, number];
  readonly voxtralDelayMs?: number;
  readonly whisperLanguage?: string;
  readonly whisperFrameThreshold?: number;
  readonly whisperPrompt?: string;
  readonly whisperHotwords?: readonly string[];
  readonly nemotronTranscribeLanguage?: string;
  readonly nemotronTranscribePrompt?: string;
  readonly nemotronTranscribeHotwords?: readonly string[];
  readonly nemotronTranscribeSpeculative?: boolean;
  readonly parakeetDecoding?: ParakeetDecodingMethod;
  readonly parakeetHotwords?: readonly string[];
}

export interface SttLanguageOption {
  readonly code: string;
  readonly label: string;
}

export const cohereDefaults = {
  mode: "clean" as CohereTranscriptMode,
  language: "en",
} as const;

export const cohereLanguages: readonly SttLanguageOption[] = [
  { code: "en", label: "English (default)" },
  { code: "auto", label: "Auto-detect (14 languages)" },
  { code: "ar", label: "Arabic" },
  { code: "de", label: "German" },
  { code: "el", label: "Greek" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "it", label: "Italian" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "nl", label: "Dutch" },
  { code: "pl", label: "Polish" },
  { code: "pt", label: "Portuguese" },
  { code: "vi", label: "Vietnamese" },
  { code: "zh", label: "Chinese" },
];

export const nemotronAsrDefaults = {
  language: "auto",
  delayMs: 1120,
  contextSize: [56, 13] as readonly [number, number],
} as const;

export const nemotronAsrDelayPresets: readonly {
  readonly ms: number;
  readonly label: string;
  readonly context: readonly [number, number];
}[] = [
  { ms: 80, label: "80 ms · Ultra-low latency ([56, 0])", context: [56, 0] },
  { ms: 160, label: "160 ms · Low latency ([56, 1])", context: [56, 1] },
  { ms: 320, label: "320 ms · Fast ([56, 3])", context: [56, 3] },
  { ms: 560, label: "560 ms · Balanced ([56, 6])", context: [56, 6] },
  { ms: 1120, label: "1120 ms · Highest accuracy ([56, 13], default)", context: [56, 13] },
];

export const nemotronAsrContextPresets: readonly {
  readonly value: readonly [number, number];
  readonly label: string;
}[] = [
  { value: [56, 0], label: "[56, 0] · 80 ms chunk" },
  { value: [56, 1], label: "[56, 1] · 160 ms chunk" },
  { value: [56, 3], label: "[56, 3] · 320 ms chunk" },
  { value: [56, 6], label: "[56, 6] · 560 ms chunk" },
  { value: [56, 13], label: "[56, 13] · 1120 ms chunk (default)" },
];

export const nemotronAsrLanguages: readonly SttLanguageOption[] = [
  { code: "auto", label: "Auto-detect (default)" },
  { code: "en-US", label: "English (US)" },
  { code: "en-GB", label: "English (UK)" },
  { code: "es-US", label: "Spanish (US)" },
  { code: "es-ES", label: "Spanish (Spain)" },
  { code: "fr-FR", label: "French (France)" },
  { code: "fr-CA", label: "French (Canada)" },
  { code: "de-DE", label: "German" },
  { code: "it-IT", label: "Italian" },
  { code: "pt-BR", label: "Portuguese (Brazil)" },
  { code: "pt-PT", label: "Portuguese (Portugal)" },
  { code: "nl-NL", label: "Dutch" },
  { code: "ja-JP", label: "Japanese" },
  { code: "ko-KR", label: "Korean" },
  { code: "zh-CN", label: "Mandarin Chinese" },
  { code: "hi-IN", label: "Hindi" },
  { code: "ar-AR", label: "Arabic" },
  { code: "ru-RU", label: "Russian" },
  { code: "tr-TR", label: "Turkish" },
  { code: "vi-VN", label: "Vietnamese" },
  { code: "uk-UA", label: "Ukrainian" },
  { code: "pl-PL", label: "Polish" },
  { code: "sv-SE", label: "Swedish" },
  { code: "cs-CZ", label: "Czech" },
  { code: "nb-NO", label: "Norwegian Bokmål" },
  { code: "da-DK", label: "Danish" },
  { code: "bg-BG", label: "Bulgarian" },
  { code: "fi-FI", label: "Finnish" },
  { code: "hr-HR", label: "Croatian" },
  { code: "sk-SK", label: "Slovak" },
  { code: "hu-HU", label: "Hungarian" },
  { code: "ro-RO", label: "Romanian" },
  { code: "et-EE", label: "Estonian" },
];

export const voxtralDefaults = {
  delayMs: 480,
} as const;

export const voxtralDelayPresets: readonly { readonly ms: number; readonly label: string }[] = [
  { ms: 240, label: "240 ms · Low latency" },
  { ms: 480, label: "480 ms · Recommended (default)" },
  { ms: 960, label: "960 ms · Higher accuracy" },
  { ms: 1600, label: "1600 ms · Deliberate" },
  { ms: 2400, label: "2400 ms · Maximum lookahead" },
];

export const whisperDefaults = {
  language: "auto",
  frameThreshold: 25,
} as const;

export const whisperFrameThresholdPresets: readonly { readonly value: number; readonly label: string }[] = [
  { value: 15, label: "15 · Fast (earlier partials)" },
  { value: 25, label: "25 · Balanced (default)" },
  { value: 40, label: "40 · Accurate (more stable emissions)" },
];

export const whisperLanguages: readonly SttLanguageOption[] = [
  { code: "auto", label: "Auto-detect (default)" },
  { code: "en", label: "English" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "it", label: "Italian" },
  { code: "pt", label: "Portuguese" },
  { code: "nl", label: "Dutch" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "zh", label: "Chinese" },
  { code: "hi", label: "Hindi" },
  { code: "ar", label: "Arabic" },
  { code: "ru", label: "Russian" },
  { code: "pl", label: "Polish" },
  { code: "tr", label: "Turkish" },
  { code: "uk", label: "Ukrainian" },
  { code: "vi", label: "Vietnamese" },
  { code: "sv", label: "Swedish" },
  { code: "da", label: "Danish" },
  { code: "fi", label: "Finnish" },
  { code: "no", label: "Norwegian" },
  { code: "cs", label: "Czech" },
  { code: "el", label: "Greek" },
  { code: "he", label: "Hebrew" },
  { code: "id", label: "Indonesian" },
  { code: "ro", label: "Romanian" },
  { code: "hu", label: "Hungarian" },
  { code: "th", label: "Thai" },
];

export const parakeetDecodingMethods: readonly {
  readonly value: ParakeetDecodingMethod;
  readonly label: string;
  readonly description: string;
}[] = [
  { value: "greedy_search", label: "Greedy search (default)", description: "Fastest single-best decoding" },
  {
    value: "modified_beam_search",
    label: "Modified beam search",
    description: "Required for hotword biasing; slightly more compute",
  },
];

export function parseSttDelayMs(input: string, min = 80, max = 2400): number | undefined {
  const trimmed = input.trim().replace(/ms$/iu, "").trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

export function parseAttContextSize(input: string): readonly [number, number] | undefined {
  const cleaned = input
    .trim()
    .replace(/^\[|\]$/gu, "")
    .trim();
  const parts = cleaned.split(/[\s,]+/u).filter(Boolean);
  if (parts.length !== 2) return undefined;
  const left = Number(parts[0]);
  const right = Number(parts[1]);
  if (!Number.isInteger(left) || !Number.isInteger(right)) return undefined;
  if (left < 1 || left > 256 || right < 0 || right > 64) return undefined;
  return [left, right];
}

export function parseWhisperFrameThreshold(input: string): number | undefined {
  const trimmed = input.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 5 || value > 100) return undefined;
  return value;
}

export function parseHotwordsList(input: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const part of input.split(/[\n,]+/u)) {
    const word = part.trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    words.push(word);
  }
  return words;
}

export function parseLanguageCode(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase() === "auto") return "auto";
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z]{2,4})?$/u.test(trimmed)) return undefined;
  return trimmed;
}
