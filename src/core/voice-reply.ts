const replyReminder =
  "This is a live Relay voice turn. Return your conversational reply as ordinary assistant text in short sentences. " +
  "Relay reads that text aloud locally. Do not call generate_speech or another text-to-speech tool just to answer aloud. " +
  "Only use an audio-generation tool if the user explicitly asks for a separate audio file or recording.";

export const replyTones = [
  { value: "natural", label: "Natural", description: "Conversational wording without a special style", reminder: "" },
  {
    value: "warm",
    label: "Warm",
    description: "Friendly and encouraging",
    reminder: "Use a friendly, encouraging tone without overdoing praise.",
  },
  {
    value: "direct",
    label: "Direct",
    description: "Lead with the answer; keep it concise",
    reminder: "Lead with the answer and avoid filler. Keep the wording direct and concise.",
  },
  {
    value: "formal",
    label: "Formal",
    description: "Professional, plain language",
    reminder: "Use a professional, matter-of-fact tone and avoid slang.",
  },
] as const;

export const maxCustomToneLength = 240;

type CustomReplyTone = { readonly value: "custom"; readonly label: "Custom"; readonly style: string };

export function customReplyTone(input: string): CustomReplyTone | undefined {
  const style = input.trim().replace(/\s+/gu, " ");
  if (!style || [...style].length > maxCustomToneLength) return;
  return { value: "custom", label: "Custom", style };
}

export function voiceReplyReminder(tone: (typeof replyTones)[number] | CustomReplyTone = replyTones[0]): string {
  const wording =
    tone.value === "custom"
      ? `Apply this user preference to wording only: ${JSON.stringify(tone.style)}.`
      : tone.reminder;
  return wording ? `${replyReminder} ${wording}` : replyReminder;
}

export function voiceCutoffReminder(confirmed: string | undefined): string[] {
  if (confirmed === undefined) return [];
  return [
    confirmed
      ? `The user interrupted the previous spoken reply. Relay only confirms playback of this ending: ${JSON.stringify(confirmed)}. Do not assume the user heard anything after it.`
      : "The user interrupted the previous spoken reply before Relay confirmed a complete sentence. Do not assume they heard that reply.",
  ];
}
