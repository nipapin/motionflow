/** Gemini returns PCM WAV. Read its duration for clip placement. */
export function wavDuration(audio: Buffer): number | undefined {
  if (audio.length < 12 || audio.toString("ascii", 0, 4) !== "RIFF" ||
      audio.toString("ascii", 8, 12) !== "WAVE") return;
  let bytesPerSecond = 0;
  let dataBytes = 0;
  for (let offset = 12; offset + 8 <= audio.length;) {
    const name = audio.toString("ascii", offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > audio.length) return;
    if (name === "fmt " && size >= 16) bytesPerSecond = audio.readUInt32LE(start + 8);
    if (name === "data") dataBytes += size;
    offset = start + size + (size % 2);
  }
  if (bytesPerSecond && dataBytes) return dataBytes / bytesPerSecond;
}
