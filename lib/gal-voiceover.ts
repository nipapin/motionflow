export const GAL_VOICEOVER_MODEL = "google/gemini-3.8-flash-tts";

const VOICES = [
  ["Achernar", "Soft"], ["Achird", "Friendly"], ["Algenib", "Gravelly"],
  ["Algieba", "Smooth"], ["Alnilam", "Firm"], ["Aoede", "Breezy"],
  ["Autonoe", "Bright"], ["Callirrhoe", "Easy-going"], ["Charon", "Informative"],
  ["Despina", "Smooth"], ["Enceladus", "Breathy"], ["Erinome", "Clear"],
  ["Fenrir", "Excitable"], ["Gacrux", "Mature"], ["Iapetus", "Clear"],
  ["Kore", "Firm"], ["Laomedeia", "Upbeat"], ["Leda", "Youthful"],
  ["Orus", "Firm"], ["Pulcherrima", "Forward"], ["Puck", "Upbeat"],
  ["Rasalgethi", "Informative"], ["Sadachbia", "Lively"], ["Sadaltager", "Knowledgeable"],
  ["Schedar", "Even"], ["Sulafat", "Warm"], ["Umbriel", "Easy-going"],
  ["Vindemiatrix", "Gentle"], ["Zephyr", "Bright"], ["Zubenelgenubi", "Casual"],
] as const;

const voiceIds = new Set<string>(VOICES.map(([id]) => id));

export const galVoiceoverCatalog = VOICES.map(([id, character]) => ({
  id,
  name: id,
  character,
  previewPath: `/voice-previews/gal/${id}.mp3`,
}));

export function resolveGalVoiceoverInput(body: { voice_id?: unknown; style?: unknown }, text: string) {
  const voice = body.voice_id;
  if (typeof voice !== "string" || !voiceIds.has(voice)) return { error: "Choose an available voice." } as const;

  const style = typeof body.style === "string" ? body.style.trim() : "";
  if (style.length > 300) return { error: "Keep the style to 300 characters or fewer." } as const;

  return {
    input: { text, voice, ...(style ? { style } : {}), output_format: "wav" },
  } as const;
}
