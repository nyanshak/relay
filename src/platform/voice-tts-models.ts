export const ttsEngines = ["qwen", "tiny-voca", "kokoro", "nano-edge", "audio8"] as const;
export type TtsEngine = (typeof ttsEngines)[number];

export const ttsSynthesisChoices = ["0.6b", "1.7b", "tiny-voca", "kokoro", "nano-edge", "audio8"] as const;
export type TtsSynthesisChoice = (typeof ttsSynthesisChoices)[number];

export const tinyVocaRepo = "oddadmix/tiny-voca-english";
export const kokoroRepo = "mlx-community/Kokoro-82M-bf16";
export const nanoEdgeRepo = "drmhse/nano-edge-tts-standalone";
export const audio8Repo = "mlx-community/Audio8-TTS-Realistic-0.6b-bf16";

export interface TinyVocaVoice {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly style: "assistant" | "news" | "story" | "promo";
  readonly gender: "female" | "male";
  readonly description: string;
}

export const tinyVocaVoices: readonly TinyVocaVoice[] = [
  {
    id: "a000",
    index: 0,
    label: "Assistant (F)",
    style: "assistant",
    gender: "female",
    description: "a000 · Assistant female · default",
  },
  {
    id: "am6",
    index: 1,
    label: "Assistant (M)",
    style: "assistant",
    gender: "male",
    description: "am6 · Assistant male",
  },
  { id: "nf2", index: 2, label: "News (F)", style: "news", gender: "female", description: "nf2 · News female" },
  { id: "nm2", index: 3, label: "News (M)", style: "news", gender: "male", description: "nm2 · News male" },
  { id: "sf1", index: 4, label: "Story (F)", style: "story", gender: "female", description: "sf1 · Story female" },
  { id: "sm3", index: 5, label: "Story (M)", style: "story", gender: "male", description: "sm3 · Story male" },
  { id: "pf4", index: 6, label: "Promo (F)", style: "promo", gender: "female", description: "pf4 · Promo female" },
  { id: "pm2", index: 7, label: "Promo (M)", style: "promo", gender: "male", description: "pm2 · Promo male" },
];

export type KokoroLangCode = "a" | "b" | "e" | "f" | "h" | "i" | "p" | "j" | "z";

export interface KokoroVoice {
  readonly id: string;
  readonly label: string;
  readonly langCode: KokoroLangCode;
  readonly group: string;
  readonly gender: "female" | "male";
  readonly grade?: string;
  readonly description: string;
}

export const kokoroLanguageGroups: Readonly<Record<KokoroLangCode, string>> = {
  a: "American English",
  b: "British English",
  e: "Spanish",
  f: "French",
  h: "Hindi",
  i: "Italian",
  p: "Brazilian Portuguese",
  j: "Japanese",
  z: "Mandarin Chinese",
};

export const kokoroLanguageSamples: Readonly<Record<KokoroLangCode, string>> = {
  a: "Hello! This is how I sound in Relay.",
  b: "Hello! This is how I sound in Relay.",
  e: "¡Hola! Así suena mi voz en Relay.",
  f: "Bonjour ! Voici ma voix dans Relay.",
  h: "नमस्ते! Relay में मेरी आवाज़ ऐसी सुनाई देती है।",
  i: "Ciao! Questa è la mia voce in Relay.",
  p: "Olá! É assim que a minha voz soa no Relay.",
  j: "こんにちは。これが Relay での私の声です。",
  z: "你好！这是我在 Relay 中的声音。",
};

type KokoroVoiceSpec = readonly [
  id: string,
  name: string,
  langCode: KokoroLangCode,
  gender: "female" | "male",
  grade?: string,
];

const kokoroVoiceSpecs: readonly KokoroVoiceSpec[] = [
  // American English (a)
  ["af_heart", "Heart", "a", "female", "A"],
  ["af_bella", "Bella", "a", "female", "A-"],
  ["af_nicole", "Nicole", "a", "female", "B-"],
  ["af_aoede", "Aoede", "a", "female", "C+"],
  ["af_kore", "Kore", "a", "female", "C+"],
  ["af_sarah", "Sarah", "a", "female", "C+"],
  ["af_alloy", "Alloy", "a", "female", "C"],
  ["af_nova", "Nova", "a", "female", "C"],
  ["af_sky", "Sky", "a", "female", "C-"],
  ["af_jessica", "Jessica", "a", "female", "D"],
  ["af_river", "River", "a", "female", "D"],
  ["am_fenrir", "Fenrir", "a", "male", "C+"],
  ["am_michael", "Michael", "a", "male", "C+"],
  ["am_puck", "Puck", "a", "male", "C+"],
  ["am_echo", "Echo", "a", "male", "D"],
  ["am_eric", "Eric", "a", "male", "D"],
  ["am_liam", "Liam", "a", "male", "D"],
  ["am_onyx", "Onyx", "a", "male", "D"],
  ["am_santa", "Santa", "a", "male", "D-"],
  ["am_adam", "Adam", "a", "male", "F+"],
  // British English (b)
  ["bf_emma", "Emma", "b", "female", "B-"],
  ["bf_isabella", "Isabella", "b", "female", "C"],
  ["bf_alice", "Alice", "b", "female", "D"],
  ["bf_lily", "Lily", "b", "female", "D"],
  ["bm_fable", "Fable", "b", "male", "C"],
  ["bm_george", "George", "b", "male", "C"],
  ["bm_lewis", "Lewis", "b", "male", "D+"],
  ["bm_daniel", "Daniel", "b", "male", "D"],
  // Spanish (e)
  ["ef_dora", "Dora", "e", "female"],
  ["em_alex", "Alex", "e", "male"],
  ["em_santa", "Santa", "e", "male"],
  // French (f)
  ["ff_siwis", "Siwis", "f", "female", "B-"],
  // Hindi (h)
  ["hf_alpha", "Alpha", "h", "female", "C"],
  ["hf_beta", "Beta", "h", "female", "C"],
  ["hm_omega", "Omega", "h", "male", "C"],
  ["hm_psi", "Psi", "h", "male", "C"],
  // Italian (i)
  ["if_sara", "Sara", "i", "female", "C"],
  ["im_nicola", "Nicola", "i", "male", "C"],
  // Brazilian Portuguese (p)
  ["pf_dora", "Dora", "p", "female"],
  ["pm_alex", "Alex", "p", "male"],
  ["pm_santa", "Santa", "p", "male"],
  // Japanese (j) - requires misaki[ja]
  ["jf_alpha", "Alpha", "j", "female", "C+"],
  ["jf_gongitsune", "Gongitsune", "j", "female", "C"],
  ["jf_tebukuro", "Tebukuro", "j", "female", "C"],
  ["jf_nezumi", "Nezumi", "j", "female", "C-"],
  ["jm_kumo", "Kumo", "j", "male", "C-"],
  // Mandarin Chinese (z) - requires misaki[zh]
  ["zf_xiaobei", "Xiaobei", "z", "female", "D"],
  ["zf_xiaoni", "Xiaoni", "z", "female", "D"],
  ["zf_xiaoxiao", "Xiaoxiao", "z", "female", "D"],
  ["zf_xiaoyi", "Xiaoyi", "z", "female", "D"],
  ["zm_yunjian", "Yunjian", "z", "male", "D"],
  ["zm_yunxi", "Yunxi", "z", "male", "D"],
  ["zm_yunxia", "Yunxia", "z", "male", "D"],
  ["zm_yunyang", "Yunyang", "z", "male", "D"],
];

export const kokoroVoices: readonly KokoroVoice[] = kokoroVoiceSpecs.map(([id, name, langCode, gender, grade]) => {
  const group = kokoroLanguageGroups[langCode];
  const extra = langCode === "j" ? " · requires misaki[ja]" : langCode === "z" ? " · requires misaki[zh]" : "";
  return {
    id,
    label: `${name} (${gender === "female" ? "F" : "M"})`,
    langCode,
    group,
    gender,
    ...(grade ? { grade } : {}),
    description: `${id} · ${group}${grade ? ` · grade ${grade}` : ""}${extra}`,
  };
});

export const nanoEdgeVoices: readonly KokoroVoice[] = kokoroVoices.filter(
  ({ langCode }) => langCode === "a" || langCode === "b",
);

export const tinyVocaDefaults = {
  voice: "a000",
  pitchShift: 0,
  pitchRange: 1,
  pauseMs: 120,
} as const;

export const tinyVocaPausePresets: readonly { readonly ms: number; readonly label: string }[] = [
  { ms: 0, label: "0 ms · No pause" },
  { ms: 60, label: "60 ms · Tight" },
  { ms: 120, label: "120 ms · Default" },
  { ms: 200, label: "200 ms · Relaxed" },
  { ms: 350, label: "350 ms · Deliberate" },
];

export const kokoroDefaults = {
  voice: "af_heart",
  blendWeight: 0.5,
} as const;

export const nanoEdgeDefaults = {
  voice: "af_heart",
  blendWeight: 0.5,
  seed: 0,
  noiseScale: 1,
  creakScale: 1,
} as const;

export const audio8Defaults = {
  doSample: true,
  temperature: 0.7,
  topP: 0.9,
  topK: 50,
} as const;

export const qwenPlaybackDefaults = {
  temperature: 0.9,
  topP: 1,
  topK: 50,
  repetitionPenalty: 1.05,
  stream: true,
  streamingInterval: 0.4,
} as const;

export const blendWeightPresets: readonly { readonly value: number; readonly label: string }[] = [
  { value: 0.25, label: "75% primary / 25% blend" },
  { value: 0.5, label: "50% primary / 50% blend (default)" },
  { value: 0.75, label: "25% primary / 75% blend" },
];

export const qwenStreamingIntervalPresets: readonly { readonly value: number; readonly label: string }[] = [
  { value: 0.4, label: "0.4 s · Lowest latency (default)" },
  { value: 1, label: "1.0 s · Balanced chunks" },
  { value: 2, label: "2.0 s · Smoother phrasing" },
  { value: 4, label: "4.0 s · Long phrases" },
];

function parseBoundedNumber(input: string, min: number, max: number, allowNegative = false): number | undefined {
  const trimmed = input.trim();
  const pattern = allowNegative ? /^-?\d+(?:\.\d+)?$/u : /^\d+(?:\.\d+)?$/u;
  if (!pattern.test(trimmed)) return;
  const value = Number(trimmed);
  if (Number.isFinite(value) && value >= min && value <= max) return value;
}

function parseBoundedInteger(input: string, min: number, max: number): number | undefined {
  const trimmed = input.trim();
  if (!/^\d+$/u.test(trimmed)) return;
  const value = Number(trimmed);
  if (Number.isInteger(value) && value >= min && value <= max) return value;
}

export function parseTinyVocaPitchShift(input: string): number | undefined {
  return parseBoundedNumber(input, -6, 6, true);
}

export function parseTinyVocaPitchRange(input: string): number | undefined {
  return parseBoundedNumber(input, 0.5, 2);
}

export function parseNanoEdgeSeed(input: string): number | undefined {
  return parseBoundedInteger(input, 0, 2_147_483_647);
}

export function parseAudio8Temperature(input: string): number | undefined {
  return parseBoundedNumber(input, 0.05, 2);
}

export function parseAudio8TopP(input: string): number | undefined {
  return parseBoundedNumber(input, 0.05, 1);
}

export function parseAudio8TopK(input: string): number | undefined {
  return parseBoundedInteger(input, 0, 200);
}

export function parseBlendWeight(input: string): number | undefined {
  const trimmed = input.trim();
  if (trimmed.endsWith("%")) {
    const pct = parseBoundedNumber(trimmed.slice(0, -1), 10, 90);
    return pct === undefined ? undefined : Math.round(pct) / 100;
  }
  return parseBoundedNumber(trimmed, 0.1, 0.9);
}

export function parseNanoEdgeScale(input: string): number | undefined {
  return parseBoundedNumber(input, 0, 2);
}

export function parseTinyVocaPauseMs(input: string): number | undefined {
  const trimmed = input.trim().replace(/ms$/iu, "").trim();
  return parseBoundedInteger(trimmed, 0, 1000);
}

export function parseQwenRepetitionPenalty(input: string): number | undefined {
  return parseBoundedNumber(input, 1, 2);
}

export function parseQwenStreamingInterval(input: string): number | undefined {
  const trimmed = input.trim().replace(/s$/iu, "").trim();
  return parseBoundedNumber(trimmed, 0.2, 10);
}

export function kokoroLangCodeForVoice(voiceId: string): KokoroLangCode {
  const found = kokoroVoices.find(({ id }) => id === voiceId);
  return found?.langCode ?? "a";
}

export function ttsEngineLabel(engine: TtsEngine, qwenSize: "0.6b" | "1.7b", hasReference = false): string {
  switch (engine) {
    case "qwen":
      return `Qwen3-TTS ${qwenSize.toUpperCase()} ${hasReference ? "Base" : "CustomVoice"}`;
    case "tiny-voca":
      return "Tiny Voca English";
    case "kokoro":
      return "Kokoro 82M";
    case "nano-edge":
      return "Nano Edge TTS";
    case "audio8":
      return hasReference ? "Audio8 Realistic Air (Cloned)" : "Audio8 Realistic Air";
  }
}

export function ttsUsesNativeSpeed(engine: TtsEngine): boolean {
  return engine === "tiny-voca" || engine === "kokoro" || engine === "nano-edge";
}
