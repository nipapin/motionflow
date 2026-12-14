import "server-only";
import { createHash } from "node:crypto";
import type { Report } from "./cep-errors-shared";

export type StoredReport = {
  id: number;
  user_id: number;
  client: string;
  action: string;
  error: string;
  error_code: string | null;
  extra: Record<string, unknown> | string | null;
  stack: string | null;
  extension_version: string | null;
  host_app_id: string | null;
  host_version: string | null;
  os: string | null;
  locale: string | null;
  time: string;
};

// Older panels sent the same failure from different actions, sometimes with a preset name.
const patterns: [RegExp, string][] = [
  [/^ENOSPC\b/i, "ENOSPC"],
  [/^(?:read )?ECONNRESET\b/i, "ECONNRESET"],
  [/self-signed certificate in certificate chain/i, "SELF_SIGNED_CERT_IN_CHAIN"],
  [/decryption failed or bad record mac/i, "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC"],
  [/^Download timed out/i, "DOWNLOAD_TIMEOUT"],
  [/^Source file not found:/i, "SOURCE_MISSING"],
  [/^Could not load host scripts: I\/O error/i, "HOST_LOAD_IO"],
  [/^Could not load host scripts: Cannot convert/i, "HOST_LOAD_CONVERT"],
  [/^After Effects did not answer\./, "AE_APPLY_TIMEOUT"],
  [/^Premiere did not (?:add|confirm) Motionflow Caption (?:to|on) the adjustment layer/, "CAPTION_EFFECT_MISSING"],
  [/^Adobe did not answer while binding the panel/, "HOST_BIND_TIMEOUT"],
  [/^Adobe did not answer while loading the host scripts/, "HOST_LOAD_TIMEOUT"],
  [/^Could not find sequence .* after importing the project/, "SEQUENCE_NOT_FOUND"],
  [/^This pack requires panel/, "PANEL_VERSION_REQUIRED"],
  [/^Could not check the Adobe host/, "PLUGIN_HOST_TIMEOUT"],
  [/^Host script failed\./, "HOST_SCRIPT_FAILED"],
  [/^Could not find the loaded caption clip/, "CAPTION_CLIP_NOT_FOUND"],
  [/did not answer "createCaptionsFromFile"/, "CAPTION_CREATE_TIMEOUT"],
  [/^Session changed\./, "SESSION_CHANGED"],
  [/^Motionflow library failed to load: I\/O/, "LIBRARY_IO"],
  [/did not answer "nativeCaptionPreflight"/, "CAPTION_PREFLIGHT_TIMEOUT"],
  [/did not answer "removeSilences"/, "SILENCE_CALLBACK_TIMEOUT"],
];

function clean(value: unknown, limit = 500): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\bBearer\s+\S+|(?:https?|file):\/\/\S+|\S+@\S+\.\S+/gi, "[redacted]")
    .replace(/\b(token|password|api[_-]?key|authorization|cookie)\s*[:=]\s*[^\r\n]*/gi, "[redacted]")
    .replace(
      /(?:[a-z]:[\\/]|\/(?:home|Users|Volumes|private|var|tmp|Library|Applications)\/|\\\\)[^\r\n]*/gi,
      "[path]",
    )
    .trim()
    .slice(0, limit);
}

export function classifyCepError(
  row: { action: string; error: string; error_code?: string | null },
  extra: Record<string, unknown> = {},
) {
  const message = clean(row.error, 4000);
  for (const [source, value] of Object.entries({
    error_code: row.error_code,
    "extra.error_code": extra.error_code,
    "extra.code": extra.code,
    "extra.api_code": extra.api_code,
    "extra.reason": extra.reason,
  })) {
    const code = typeof value === "number" ? String(value) : clean(value, 129).toUpperCase();
    if (
      /^[A-Z0-9][A-Z0-9_:. -]{0,127}$/.test(code) &&
      !["NULL", "UNDEFINED", "UNKNOWN", "UNKNOWN_ERROR"].includes(code)
    ) {
      return { code, source };
    }
  }
  const http = /^HTTP[ _](\d{3})\b/i.exec(message);
  if (http) return { code: "HTTP_" + http[1], source: "Message" };
  if (row.action === "captions.write" && message === "undefined is not an object")
    return { code: "CAPTION_WRITE_UNDEFINED", source: "Message" };
  if (row.action === "silence.remove" && message === "Unknown error exception")
    return { code: "SILENCE_UNKNOWN", source: "Message" };
  for (const [pattern, code] of patterns) if (pattern.test(message)) return { code, source: "Message" };
  const key = row.action + "\n" + message.replace(/\s+/g, " ").toLowerCase();
  return {
    code: "OTHER_" + createHash("sha256").update(key).digest("hex").slice(0, 16).toUpperCase(),
    source: "Action and message",
  };
}

export function toReport(row: StoredReport): Report {
  const extra = (typeof row.extra === "string" ? JSON.parse(row.extra) : row.extra) ?? {};
  const message = clean(row.error, 4000);
  const context: Report["context"] = {};
  for (const k of [
    "item",
    "ctype",
    "pack_name",
    "http_status",
    "stage",
    "primary_result",
    "recovery",
    "attempts",
    "replies",
    "host_method",
    "host_line",
    "timeout_ms",
    "consecutive_timeouts",
    "bytes_received",
    "total_bytes",
    "resumed_from_bytes",
    "caption_placement_log",
  ]) {
    if (typeof extra[k] === "number") context[k] = extra[k];
    else if (clean(extra[k])) context[k] = clean(extra[k]);
  }
  // Keep the compiled bundle coordinates. Never return the raw stack or the complete extra JSON.
  const stack =
    (row.stack ?? "")
      .match(/[\w.-]+\.(?:cjs|js|jsx):\d+:\d+/g)
      ?.slice(0, 10)
      .join("\n") ?? "";
  return {
    ...classifyCepError(row, extra),
    id: Number(row.id),
    account: Number(row.user_id),
    action: clean(row.action),
    client: clean(row.client),
    message,
    time: row.time,
    version: clean(row.extension_version),
    host: [clean(row.host_app_id), clean(row.host_version)].filter(Boolean).join(" "),
    os: clean(row.os),
    locale: clean(row.locale),
    context,
    stack,
  };
}
