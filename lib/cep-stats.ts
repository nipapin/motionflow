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
export type Report = Event & { metrics: Metrics };
export function parseReport(input: unknown): Report | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (raw.schema !== 1) return null;
  const metrics = parseMetrics(raw.metrics);
  if (!metrics) return null;
  if (raw.trigger === "request" && typeof raw.requestId === "string" &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(raw.requestId)) {
    return { trigger: "request", requestId: raw.requestId, metrics };
  }
  if (raw.trigger !== "error" || typeof raw.action !== "string" || !actions.includes(raw.action) ||
      typeof raw.kind !== "string" || !["timeout", "memory", "disk", "host", "gpu", "plugin", "other"].includes(raw.kind)) return null;
  return { trigger: "error", action: raw.action, kind: raw.kind, metrics };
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
type Ticket = { id: string; host: Host; issuedAt: number; expiresAt: number; operatorId: number };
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

export type Change = { issue: Host; operatorId: number } | { submit: Report };
// Called under a database row lock. Only a matching reply consumes the ticket.
export function update(state: Stats, change: Change, now: number): number {
  if ("issue" in change) {
    if (state.pending) return 409;
    if (state.requested && now - state.requested.receivedAt < 60_000) return 429;
    state.pending = { id: randomUUID(), host: change.issue, issuedAt: now, expiresAt: now + DAY, operatorId: change.operatorId };
  } else {
    const report = change.submit;
    if (report.trigger === "request") {
      const ticket = state.pending;
      if (!ticket || ticket.id !== report.requestId || ticket.expiresAt <= now ||
          (ticket.host !== "any" && ticket.host !== report.metrics.host)) return 409;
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

export function pending(state: Stats) {
  const ticket = state.pending;
  return { request: ticket ? { id: ticket.id, host: ticket.host } : null };
}
