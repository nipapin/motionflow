// Wire format v1. Keep the two independent CEP APIs compatible.
import { randomUUID } from "node:crypto";

const actions = [
  "captions.place", "captions.write", "captions.transcribe", "captions.render",
  "captions", "chapters", "silence", "voiceover", "auth", "plugins", "pack", "gal",
  "uncaught", "unhandledrejection", "other",
];
const enums: Record<string, string[]> = {
  host: ["PPRO", "AEFT", "unknown"], platform: ["darwin", "win32", "unknown"],
  arch: ["arm64", "x64", "ia32", "unknown"], renderer: ["metal", "cuda", "none"],
  gpuStatus: ["not-applicable", "missing", "unavailable", "unknown", "registered", "ready", "fallback", "error"],
  gpuReason: ["none", "clock", "parameters", "device", "packet", "memory", "pipeline", "other"],
};
const versions = ["version", "hostVersion", "osVersion", "nodeVersion"];
const counters = [
  "cores", "ramMB", "freeMB", "processMB", "sessionSeconds", "errors",
  "hostCalls", "hostFailed", "hostSlow", "hostMaxMs", "captionCalls", "timeReads", "timeMaxMs",
  "gpuReady", "gpuFallback", "gpuErrors", "gpuAgeMinutes",
];
type Metrics = Record<string, string | number>;
function parseMetrics(input: unknown): Metrics | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>, clean: Metrics = {};
  for (const [field, values] of Object.entries(enums)) {
    const value = raw[field];
    if (typeof value !== "string" || !values.includes(value)) return null;
    clean[field] = value;
  }
  for (const field of versions) {
    const value = raw[field];
    if (typeof value !== "string" || !/^(?:unknown|\d{1,6}(?:\.\d{1,6}){0,4}(?:-beta\.\d{1,6})?)$/.test(value)) return null;
    clean[field] = value;
  }
  for (const field of counters) {
    const value = raw[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2147483647) return null;
    clean[field] = value;
  }
  return clean;
}

type Host = "PPRO" | "AEFT" | "any";
export function validHost(value: unknown): value is Host {
  return value === "PPRO" || value === "AEFT" || value === "any";
}

type Event = { trigger: "error"; action: string; kind: string } | { trigger: "request"; requestId: string };
export type Report = Event & { metrics: Metrics; logs?: Record<string, string> };
// File names and line formats are fixed by the panel. Never store arbitrary device files.
const gpuLine = /^(?:(?:CUDA|GPU) (?:filter registered|instance ready)|(?:(?:CUDA|GPU) render error|Software fallback): (?:Font family is not installed; publish its DirectWrite family name from CEP|No CEP lookup packet; retaining software rendering|Caption clock is not supported by GPU; retaining software rendering|The Premiere GPU backend is unavailable; retaining software rendering|Cannot obtain Premiere GPU timeline clock|Unexpected Premiere GPU parameter type|Unexpected CUDA point control|Unsupported GPU frame pixel format|Cannot obtain GPU frame memory|Premiere could not allocate GPU device memory|Panel data is missing; republish this effect from the panel|Invalid panel font or content lengths|Unsupported panel payload version|Invalid panel header|Invalid panel payload size \(maximum 32 MiB\)|Cannot read panel data|Cannot read GPU effect parameter \d{1,4}|\[(?:clock|parameters|packet|memory|pipeline|device|other)\]))$/;
const logFormats: Record<string, RegExp> = {
  "cuda-status.log": gpuLine,
  "metal-status.log": gpuLine,
  "captions-placement.log": /^\d{1,9}ms (?:read_input|empty_input|preflight|insert_native_caption|find_existing_caption|verify_existing_clip|resolve_native_effect|prepare_adjustment_source|insert_adjustment|add_native_effect|confirm_native_effect|prepare_caption_lookup|publish_caption_lookup|enable_caption_clip|verify_timeline_clip|read_timeline_result|source|importMGT|importMGT_returned|trim|readiness|fill_system_props|system_props_written|readiness_after_write|fit|complete|failed)$/,
  "captions-host.log": /^\d{13} (?:nativeCaptionPreflight|nativeCaptionPreflightFromFile|createCaptions|createCaptionsFromFile|loadCaptionsFromTimeline|applyStyleProject|applyCaptionStyleValues|setCaptionParentSize|needsNativeCaptionMigration|resegmentCaptionsFromFile|updateCaptionTextFromFile|findAppliedCaptions|getCurrentTime) (?:ok|failed) \d{1,9}ms$/,
  "captions-layer.log": /^(?:layer=(?:native|no-sequence|multiple|no-target|mogrt|other|unknown|timeout|unavailable)|source=(?:selected|linked|playhead|unknown)|checked-at=(?:playhead|sample)|samples=(?:same|different|partial|unknown)|panel-target=(?:same|different|unknown)|clip=(?:disabled|inside|outside|unknown)|track=(?:enabled|muted|unknown)|overlap=(?:another-native|none|unknown)|scale=(?:zero|positive|unknown)|group-font=(?:on|off)|clock=(?:shifted|aligned|unknown)|(?:packet|editor)=(?:no-id|readable|invalid|missing|large|unavailable)|lookup=(?:same|different)|active-cue=(?:unknown|same|different|gap|panel-only|renderer-only))$/,
};
function parseLogs(raw: unknown, metrics: Metrics, trigger: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const logs: Record<string, string> = {};
  for (const [file, text] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(logFormats, file) || typeof text !== "string" || !text || text.length > 800) return null;
    if (file !== "captions-host.log" && metrics.host !== "PPRO") return null;
    if (file === "captions-layer.log" && trigger !== "request") return null;
    if (file.endsWith("-status.log") && file !== metrics.renderer + "-status.log") return null;
    if (text.split("\n").some(line => !logFormats[file].test(line))) return null;
    logs[file] = text;
  }
  return logs;
}

export function parseReport(input: unknown): Report | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (raw.schema !== 1) return null;
  const metrics = parseMetrics(raw.metrics);
  if (!metrics) return null;
  const logs = raw.logs === undefined ? undefined : parseLogs(raw.logs, metrics, raw.trigger);
  if (logs === null) return null;
  const files = logs ? { logs } : {};
  if (raw.trigger === "request" && typeof raw.requestId === "string" &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(raw.requestId)) {
    return { trigger: "request", requestId: raw.requestId, metrics, ...files };
  }
  if (raw.trigger !== "error" || typeof raw.action !== "string" || !actions.includes(raw.action) ||
      typeof raw.kind !== "string" || !["timeout", "memory", "disk", "host", "gpu", "plugin", "other"].includes(raw.kind)) return null;
  return { trigger: "error", action: raw.action, kind: raw.kind, metrics, ...files };
}

// Enforce the limit on the stream too, including chunked uploads.
export async function readReport(req: Request) {
  const maxBytes = 4096;
  if (Number(req.headers.get("content-length")) > maxBytes || !req.body) return null;
  const reader = req.body.getReader();
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    return parseReport(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch { return null; }
}

type Saved = Report & { receivedAt: number };
type Ticket = { id: string; host: Host; issuedAt: number; expiresAt: number; operatorId: number; captions?: true; preview?: Saved };
export type Stats = { pending?: Ticket; requested?: Saved; errors: Saved[] };
const DAY = 86_400_000;
export const retention = 7 * DAY;

export function current(state: Stats | null, now: number): Stats {
  return {
    pending: state?.pending && state.pending.expiresAt > now ? state.pending : undefined,
    requested: state?.requested && state.requested.receivedAt > now - retention ? state.requested : undefined,
    errors: (state?.errors || []).filter(r => r.receivedAt > now - retention),
  };
}

export type Change = { issue: Host; operatorId: number; captions?: true } | { cancel: string } | { submit: Report };
// Called under a database row lock. Only a matching reply consumes the ticket.
export function update(state: Stats, change: Change, now: number): number {
  if ("cancel" in change) {
    if (!state.pending || state.pending.id !== change.cancel) return 409;
    delete state.pending;
    return 200;
  }
  if ("issue" in change) {
    if (change.captions && change.issue !== "PPRO") return 409;
    if (state.pending) return 409;
    if (state.requested && now - state.requested.receivedAt < 60_000) return 429;
    state.pending = { id: randomUUID(), host: change.issue, issuedAt: now, expiresAt: now + DAY, operatorId: change.operatorId };
    if (change.captions) state.pending.captions = true;
  } else {
    const report = change.submit;
    if (report.trigger === "request") {
      const ticket = state.pending;
      if (!ticket || ticket.id !== report.requestId || ticket.expiresAt <= now ||
          (ticket.host !== "any" && ticket.host !== report.metrics.host)) return 409;
      if (ticket.captions) {
        const layer = report.logs?.["captions-layer.log"];
        if (!layer) return 409;
        // Keep the first device snapshot available while the editor is closed.
        // The signed panel can finish the same ticket when a layer becomes available.
        if (!/^layer=(?:native|mogrt)(?:\n|$)/.test(layer)) {
          if (ticket.preview) return 409;
          ticket.preview = { ...report, receivedAt: now };
          return 200;
        }
      }
      state.requested = { ...report, receivedAt: now };
      delete state.pending;
    } else {
      const recent = state.errors.filter(r => now - r.receivedAt < 60_000);
      if (recent.length >= 5 || recent.some(r => r.trigger === "error" && r.action === report.action && r.metrics.host === report.metrics.host)) return 429;
      state.errors = [{ ...report, receivedAt: now }, ...state.errors.slice(0, 4)];
    }
  }
  return 200;
}

export function pending(state: Stats, supportsCaptions = false) {
  const ticket = state.pending;
  if (ticket?.captions) {
    // Older builds send metrics only. Never let them consume a Captions request.
    return { request: supportsCaptions ? { id: ticket.id, host: ticket.host, captions: true, waiting: !!ticket.preview } : null };
  }
  return { request: ticket ? { id: ticket.id, host: ticket.host } : null };
}
