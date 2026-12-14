export const voiceTurnPause = { min: 100, max: 5000, default: 500 } as const;

export function validVoiceTurnPause(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= voiceTurnPause.min && value <= voiceTurnPause.max
  );
}

export interface VoiceTranscriptSettings {
  readonly cleanup?: "basic" | "english";
  readonly pauseMs?: number;
  readonly vocabulary?: readonly VocabularyRule[];
  readonly sendCues?: boolean;
  readonly nemotronMode?: "plain" | "speakers" | "style";
}

export interface VocabularyRule {
  readonly heard: string;
  readonly replacement: string;
}

export function parseVoiceVocabulary(input: string): VocabularyRule[] | undefined {
  const lines = input.split(/\r?\n/u).filter((line) => line.trim());
  if (lines.length > 50) return;
  const result: VocabularyRule[] = [];
  for (const line of lines) {
    const separator = line.indexOf("=>");
    if (separator < 0) return;
    const heard = line.slice(0, separator).trim();
    const replacement = line.slice(separator + 2).trim();
    if (
      !/[\p{L}\p{N}]/u.test(heard) ||
      !replacement ||
      heard.length > 100 ||
      replacement.length > 100 ||
      /\p{Cc}/u.test(heard + replacement)
    )
      return;
    if (result.some((rule) => rule.heard.toLowerCase() === heard.toLowerCase())) return;
    result.push({ heard, replacement });
  }
  return result;
}

const numbers = new Map([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ")
    .map((word, i) => [word, i] as const),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, i) => [word, (i + 2) * 10] as const),
]);
const numberPattern =
  /(?<![\p{L}\p{N}-])(?:(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](one|two|three|four|five|six|seven|eight|nine))?|(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen))\s+(percent|milliseconds?|seconds?|minutes?|hours?|bytes?|kilobytes?|megabytes?|gigabytes?)(?![\p{L}\p{N}-])/giu;

export function processVoiceText(raw: string, settings: VoiceTranscriptSettings, dictation = false): string {
  let text = raw.trim();
  const protectedWords: string[] = [];
  let marker = "\uE000";
  while (text.includes(marker)) marker += "\uE000";
  const rules = [...(settings.vocabulary ?? [])].sort((a, b) => b.heard.length - a.heard.length);
  if (rules.length) {
    const escaped = rules.map(({ heard }) => heard.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    const replacements = new Map(rules.map(({ heard, replacement }) => [heard.toLowerCase(), replacement]));
    text = text.replace(
      new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join("|")})(?![\\p{L}\\p{N}_])`, "giu"),
      (match) => {
        const replacement = replacements.get(match.toLowerCase());
        if (replacement === undefined) return match;
        return `${marker}${protectedWords.push(replacement) - 1}${marker}`;
      },
    );
  }
  if (settings.cleanup) {
    // These are explicit ASR/noise markers, not arbitrary words judged to be gibberish.
    text = text.replace(
      /\[(?:blank_audio|inaudible|unintelligible|silence|noise)\]|\((?:inaudible|unintelligible|silence|noise)\)/giu,
      " ",
    );
    // Collapse a whole-utterance decoder loop only when the same multiword block repeats at least four times.
    const words = text.trim().split(/\s+/u);
    for (let width = 3; width <= 16 && width * 4 <= words.length; width++) {
      if (words.length % width === 0 && words.every((word, index) => word === words[index % width])) {
        text = words.slice(0, width).join(" ");
        break;
      }
    }
    if (settings.cleanup === "english" && /^(?:\p{Script=Latin}|[^\p{L}])*$/u.test(text)) {
      text = text.replace(/(?<![\p{L}\p{N}_'-])(?:u+m+|u+h+|e+r+m+)(?![\p{L}\p{N}_'-])(?:,\s*)?/giu, " ");
      text = text.replace(
        numberPattern,
        (
          match,
          tens: string | undefined,
          units: string | undefined,
          small: string | undefined,
          unit: string,
          offset: number,
          original: string,
        ) => {
          // Do not rewrite parts of a larger or decimal spoken number.
          if (
            /\b(?:hundred|thousand|million|billion|point|and)\s+$/iu.test(
              original.slice(Math.max(0, offset - 24), offset),
            )
          )
            return match;
          const value =
            (numbers.get((tens ?? small ?? "").toLowerCase()) ?? 0) + (numbers.get(units?.toLowerCase() ?? "") ?? 0);
          return unit.toLowerCase() === "percent" ? `${value}%` : `${value} ${unit}`;
        },
      );
      // Only remove an exact repeated stutter when written with an explicit separator.
      text = text.replace(/(?<![\p{L}\p{N}_-])([a-z]{1,3})-\s+\1(?=\s|$)/giu, "$1");
      text = text
        .replace(/[ \t]{2,}/gu, " ")
        .replace(/ +([,.!?;:])/gu, "$1")
        .trim();
      if (/^\p{P}+$/u.test(text)) return "";
      if (!dictation && /^(?:i\b|[a-z]{2,}\s)/u.test(text)) {
        text = text[0]!.toUpperCase() + text.slice(1);
        if (/^[A-Z][a-z]+ [a-z0-9][a-z0-9 %]+$/u.test(text)) {
          text +=
            /^(?:who|what|when|where|why|how|can you|could you|would you|do you|did you|will you|is it|are you)\b/iu.test(
              text,
            )
              ? "?"
              : ".";
        }
      }
    }
  }
  return text
    .replace(
      new RegExp(`${marker}(\\d+)${marker}`, "gu"),
      (_match, index: string) => protectedWords[Number(index)] ?? "",
    )
    .trim();
}

export function mergeVoiceSpeakers(segments: unknown): { speaker: number; text: string }[] {
  if (!Array.isArray(segments)) return [];
  const merged: { speaker: number; text: string }[] = [];
  for (const entry of segments as unknown[]) {
    if (!entry || typeof entry !== "object" || !("speaker" in entry) || !("text" in entry)) continue;
    const { speaker, text } = entry;
    if (
      typeof speaker !== "number" ||
      !Number.isInteger(speaker) ||
      speaker < 0 ||
      speaker > 7 ||
      typeof text !== "string" ||
      !text.trim()
    )
      continue;
    const previous = merged.at(-1);
    if (previous?.speaker === speaker) previous.text += ` ${text.trim()}`;
    else merged.push({ speaker, text: text.trim() });
  }
  return merged;
}

export function voiceStyleTags(raw: string): { text: string; tags: string[] } {
  const tags = new Set<string>();
  const text = raw
    .replace(/<(ev|sty):([a-z][a-z0-9_-]{0,31})>/giu, (match, kind: string, value: string) => {
      if (tags.size < 8) tags.add(`${kind.toLowerCase()}:${value.toLowerCase()}`);
      return " ";
    })
    .trim();
  return { text, tags: [...tags] };
}
