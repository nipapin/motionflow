import { NextRequest, NextResponse } from "next/server";
import { formatAuthorSubscriptionLabel } from "@/lib/author-subscription-label";
import { NO_SPEECH_CODE, NO_SPEECH_MESSAGE } from "@/lib/caption-errors";
import { resolveCepBearerUser, type CepBearerUser } from "@/lib/cep-auth";
import { getCepClientConfig, type CepClientConfig } from "@/lib/cep-client-registry";
import { getActiveAuthorSubscriptionRow } from "@/lib/cep-entitlements";
import { insertCepErrorReport } from "@/lib/cep-error-reports";
import { classifyCepError } from "@/lib/cep-error-classifier";
import { reserveCepAlert } from "@/lib/cep-error-alerts";
import { getPurchasesForUser } from "@/lib/purchases";
import { resolveSpunkramSubscriptionTierId } from "@/lib/spunkram-paddle-config";
import { getActiveSubscriptionForUser } from "@/lib/subscriptions";
import { sendTelegramSupportReport } from "@/lib/telegram";

export const runtime = "nodejs";

const MAX_ACTION = 200;
const MAX_ERROR = 4000;
const MAX_STACK = 4000;
const MAX_OS = 500;
const MAX_LOCALE = 32;
const MAX_VERSION = 64;
const MAX_HOST_FIELD = 64;
const MAX_EXTRA_KEYS = 20;
const MAX_EXTRA_VALUE = 500;
const TELEGRAM_TEXT_LIMIT = 4096;
const STACK_TG_LIMIT = 1500;
const PACKS_TG_LIMIT = 550;
const NON_PURCHASE_SYSTEMS = new Set(["admin", "campaign", "gift", "paddle_sandbox"]);
const RATE_WINDOW_MS = 60_000;
/** Allow a few identical reports per minute (manual retries / CEP double-fire). */
const RATE_MAX = 3;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

type SupportSeverity = "error" | "warning" | "info";

type HostPayload = {
  appId: string;
  appName?: string;
  appVersion: string;
};

type ReportBody = {
  action: string;
  retry_id?: string;
  error: string;
  error_code?: string;
  severity: SupportSeverity;
  stack?: string;
  extension_name?: string;
  extension_version: string;
  host: HostPayload;
  os: string;
  locale?: string;
  client: string;
  occurred_at: string;
  extra?: Record<string, string | number | boolean | null>;
};

type ReportAccount = {
  subscription?: string;
  purchased_packs?: string[];
};

type RateEntry = { count: number; resetAt: number };

const rateBuckets = new Map<string, RateEntry>();

function clientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

function simpleHash(input: string): string {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = Math.imul(h, 31) + input.charCodeAt(i);
  }
  // Retain the original signed 32-bit hash used by the rate limiter.
  return String(Math.imul(h, 1));
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    if (rateBuckets.size >= 4096) rateBuckets.delete(rateBuckets.keys().next().value!);
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  if (entry.count >= RATE_MAX) return true;
  entry.count += 1;
  return false;
}

function clip(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseSeverity(raw: unknown): SupportSeverity {
  if (raw === "warning" || raw === "info" || raw === "error") return raw;
  return "error";
}

function parseHost(raw: unknown): HostPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const appId = clip(o.appId, MAX_HOST_FIELD);
  const appVersion = clip(o.appVersion, MAX_HOST_FIELD);
  if (!appId || !appVersion) return null;
  const appName = clip(o.appName, MAX_HOST_FIELD) || undefined;
  return { appId, appVersion, appName };
}

function parseExtra(
  raw: unknown,
): Record<string, string | number | boolean | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  let n = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_EXTRA_KEYS) break;
    const safeKey = clip(key, 64);
    if (!safeKey || safeKey === "subscription" || safeKey === "purchased_packs" || safeKey.startsWith("retry_")) continue;
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      out[safeKey] = value as string | number | boolean | null;
      n += 1;
      continue;
    }
    if (typeof value === "string") {
      out[safeKey] =
        value.length > MAX_EXTRA_VALUE
          ? value.slice(0, MAX_EXTRA_VALUE)
          : value;
      n += 1;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function parseBody(raw: unknown): ReportBody | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;

  const action = clip(o.action, MAX_ACTION);
  const error = clip(o.error, MAX_ERROR);
  const extension_version = clip(o.extension_version, MAX_VERSION);
  const os = clip(o.os, MAX_OS);
  const client = clip(o.client, 64);
  const occurred_at = clip(o.occurred_at, 64);
  const host = parseHost(o.host);

  if (
    !action ||
    !error ||
    !extension_version ||
    !os ||
    !client ||
    !occurred_at ||
    !host
  ) {
    return null;
  }
  if (!getCepClientConfig(client)) return null;

  return {
    action,
    retry_id: typeof o.retry_id === "string" && /^[a-f0-9]{32}$/.test(o.retry_id) ? o.retry_id : undefined,
    error,
    error_code: clip(o.error_code, 128) || undefined,
    severity: parseSeverity(o.severity),
    stack: clip(o.stack, MAX_STACK) || undefined,
    extension_name: clip(o.extension_name, 128) || undefined,
    extension_version,
    host,
    os,
    locale: clip(o.locale, MAX_LOCALE) || undefined,
    client,
    occurred_at,
    extra: parseExtra(o.extra),
  };
}

async function getSubscriptionLabel(userId: number, cfg: CepClientConfig) {
  if (cfg.platformSubscription) {
    const subscription = await getActiveSubscriptionForUser(userId);
    if (!subscription) return undefined;
    const plan = subscription.tier === "creator_ai" ? "Creator + AI" : "Creator";
    return subscription.cancelled ? `${plan} (cancelled, access active)` : plan;
  }
  const subscription = await getActiveAuthorSubscriptionRow(userId, cfg.authorId);
  if (!subscription) return undefined;
  const plan = formatAuthorSubscriptionLabel({
    authorId: cfg.authorId,
    active: true,
    plan: subscription.plan,
    productName: subscription.paddle_product_name,
    priceId: subscription.paddle_price_id,
    tierId: resolveSpunkramSubscriptionTierId({
      priceId: subscription.paddle_price_id,
      plan: subscription.plan,
      productName: subscription.paddle_product_name,
    }),
  });
  if (!plan) return undefined;
  const cancelled = subscription.status === -1 || subscription.scheduled_change_action === "cancel";
  return cancelled ? `${plan} (cancelled, access active)` : plan;
}

async function getPurchasedPackNames(userId: number, authorId: number) {
  const purchases = await getPurchasesForUser(userId);
  const names = new Set<string>();
  for (const { product, system } of purchases) {
    if (NON_PURCHASE_SYSTEMS.has(system) || product?.author_id !== authorId) continue;
    const name = product.name.trim();
    if (name) names.add(name);
  }
  return names.size > 0 ? [...names] : undefined;
}

async function getReportAccount(user: CepBearerUser): Promise<ReportAccount> {
  const cfg = getCepClientConfig(user.client);
  if (!cfg) return {};
  const [subscription, purchasedPacks] = await Promise.allSettled([
    getSubscriptionLabel(user.id, cfg),
    getPurchasedPackNames(user.id, cfg.authorId),
  ]);
  const account: ReportAccount = {};
  if (subscription.status === "rejected") {
    console.warn("[cep/support/report] subscription lookup failed:", subscription.reason);
  } else if (subscription.value) {
    account.subscription = subscription.value;
  }
  if (purchasedPacks.status === "rejected") {
    console.warn("[cep/support/report] purchase lookup failed:", purchasedPacks.reason);
  } else if (purchasedPacks.value) {
    account.purchased_packs = purchasedPacks.value;
  }
  return account;
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function formatPurchasedPacks(names: string[]): string {
  const list = names.join(", ");
  if (list.length <= PACKS_TG_LIMIT) return list;
  let visible = "";
  for (let i = 0; i < names.length; i++) {
    const next = visible ? `${visible}, ${names[i]}` : names[i];
    const suffix = ` (+${names.length - i} more)`;
    if (next.length + suffix.length > PACKS_TG_LIMIT) {
      if (visible) return visible + suffix;
      const remaining = names.length > 1 ? ` (+${names.length - 1} more)` : "";
      return truncate(next, PACKS_TG_LIMIT - remaining.length) + remaining;
    }
    visible = next;
  }
  return visible;
}

function telegramTextLength(html: string): number {
  return html.replace(/<[^>]*>/g, "").replace(/&(?:amp|lt|gt);/g, "x").length;
}

function formatTelegramMessage(
  report: ReportBody,
  user: CepBearerUser | null,
  account: ReportAccount,
): string {
  const hostLabel = report.host.appName
    ? `${report.host.appName} (${report.host.appId}) ${report.host.appVersion}`
    : `${report.host.appId} ${report.host.appVersion}`;

  const lines = [
    "🚨 <b>CEP error</b>",
    `extension: <b>${escapeHtml(report.extension_name || report.client)}</b>`,
    `severity: <code>error</code>`,
    `action: <code>${escapeHtml(report.action)}</code>`,
  ];
  const errorIndex = lines.length;
  if (report.error_code) {
    lines.push(`code: <code>${escapeHtml(report.error_code)}</code>`);
  }
  lines.push(
    `ext: <code>${escapeHtml(report.extension_version)}</code>`,
    `host: <code>${escapeHtml(hostLabel)}</code>`,
    `os: ${escapeHtml(report.os)}`,
  );
  if (report.locale) {
    lines.push(`locale: <code>${escapeHtml(report.locale)}</code>`);
  }
  if (user) {
    lines.push(
      `user: ${escapeHtml(truncate(user.email, 255))} (<code>user_${user.id}</code>)`,
    );
  }
  if (account.subscription) {
    lines.push(`subscription: <code>${escapeHtml(truncate(account.subscription, 200))}</code>`);
  }
  if (account.purchased_packs) {
    lines.push(`purchased packs: ${escapeHtml(formatPurchasedPacks(account.purchased_packs))}`);
  }
  lines.push(`time: <code>${escapeHtml(report.occurred_at)}</code>`);

  const errorPrefix = "error: ";
  let remaining = TELEGRAM_TEXT_LIMIT - telegramTextLength(lines.join("\n")) - errorPrefix.length - 1;
  const error = truncate(report.error, remaining);
  lines.splice(errorIndex, 0, errorPrefix + escapeHtml(error));
  remaining -= error.length;
  if (report.extra) {
    for (const [k, v] of Object.entries(report.extra)) {
      const line = `${escapeHtml(k)}: <code>${escapeHtml(String(v))}</code>`;
      const length = telegramTextLength(line) + 1;
      if (length > remaining) break;
      lines.push(line);
      remaining -= length;
    }
  }

  const stackLimit = Math.min(STACK_TG_LIMIT, remaining - "\nstack:\n".length);
  if (report.stack && stackLimit > 0) {
    const stack = truncate(report.stack, stackLimit);
    lines.push(`stack:\n<pre>${escapeHtml(stack)}</pre>`);
  }

  return lines.join("\n");
}

// Older Adobe panels report probes and unscoped exceptions. Only accept terminal
// operations from motionflow-omni's USER_ACTIONS, regardless of the error code.
const adobeClients = new Set(["spunkram-cep", "gal-cep", "odin-cep"]);
const USER_ACTIONS = new Set([
  "auth.device_start", "auth.login", "auth.logout", "auth.switch_account", "auth.remove_account", "auth.revoke",
  "pack.download", "pack.install", "pack.resolve_item", "pack.apply_item", "pack.apply_full_project",
  "pack.apply_text_animator", "pack.apply_photo_animator", "pack.apply_design", "pack.save_design",
  "footage.download", "footage.import",
  "captions.transcribe", "captions.place", "captions.write", "captions.highlight",
  "captions.import", "captions.export", "captions.load", "captions.repair",
  "chapters.generate", "chapters.regenerate_titles", "chapters.regenerate_chapters",
  "chapters.regenerate_description", "chapters.regenerate_tags", "chapters.add_markers",
  "silence.remove", "jumpcut.run", "voiceover.generate", "voiceover.download", "voiceover.copy", "voiceover.import",
  "plugins.install",
]);

/**
 * POST /api/cep/support/report — CEP error observer.
 * Persists to cep_error_reports when Bearer is present; Telegram for severity "error".
 * Adobe panels only persist errors from explicit user operations.
 */
export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(req: NextRequest) {
  try {
    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json(
        { error: "INVALID_BODY", message: "Expected JSON body" },
        { status: 400, headers: CORS_HEADERS },
      );
    }

    const report = parseBody(json);
    if (!report) {
      return NextResponse.json(
        {
          error: "INVALID_BODY",
          message: "Missing or invalid report fields",
        },
        { status: 400, headers: CORS_HEADERS },
      );
    }

    // Older installers also sent an intermediate exception before the download
    // manager had finished recovery. Only the manager knows the final outcome.
    const intermediateInstall = report.action === "pack.install" && typeof report.extra?.sourcePath === "string";
    if (adobeClients.has(report.client) &&
        (report.severity !== "error" || !USER_ACTIONS.has(report.action) || intermediateInstall)) {
      return NextResponse.json(
        { ok: true, delivered: false, persisted: false, reason: report.severity === "error" ? "background_action" : "severity_filtered" },
        { status: 202, headers: CORS_HEADERS },
      );
    }

    // Older panels discard the API code but keep the exact guidance string.
    const expectedNoSpeech = report.action === "captions.transcribe" &&
      (report.error_code === NO_SPEECH_CODE || (!report.error_code && report.error === NO_SPEECH_MESSAGE));
    const expectedCancellation = (report.action === "pack.download" || report.action === "pack.install") &&
      (["ABORTED", "ABORT_ERR", "CANCELLED"].some(code =>
        report.error_code === code || report.extra?.error_code === code || report.extra?.code === code) ||
        /^(?:Download|Installation) cancell?ed\.?$/i.test(report.error));
    if (expectedNoSpeech || expectedCancellation) {
      return NextResponse.json(
        { ok: true, delivered: false, persisted: false, reason: "expected_outcome" },
        { status: 202, headers: CORS_HEADERS },
      );
    }

    const user = await resolveCepBearerUser(
      req.headers.get("authorization"),
    ).catch(() => null);

    const account = user && user.client === report.client && report.severity === "error"
      ? await getReportAccount(user)
      : {};

    let persisted = false;
    if (user) {
      try {
        // Keep the correlation ID out of the Telegram payload. Only the server
        // can write retry_* fields into the stored diagnostic data.
        const trackRetry = user.client === report.client &&
          (report.client === "gal-cep" || report.client === "spunkram-cep") &&
          report.host.appId === "PPRO" && report.action === "pack.apply_full_project" &&
          (/^(?:BRIDGE_|PASTE_|FINISH_NO_REPLY$)/.test(report.error_code ?? "") ||
            report.extra?.stage === "paste" || report.extra?.stage === "confirm_paste");
        await insertCepErrorReport({
          userId: user.id,
          deviceId: user.deviceId,
          client: report.client,
          action: report.action,
          error: report.error,
          errorCode: report.error_code ?? null,
          severity: report.severity,
          stack: report.stack ?? null,
          extensionVersion: report.extension_version,
          hostAppId: report.host.appId,
          hostAppName: report.host.appName ?? null,
          hostVersion: report.host.appVersion,
          os: report.os,
          locale: report.locale ?? null,
          extra: { ...report.extra, ...account, ...(trackRetry && report.retry_id ? { retry_id: report.retry_id } : {}) },
          occurredAt: report.occurred_at,
        });
        persisted = true;
      } catch (err) {
        console.error("[cep/support/report] persist failed:", err);
      }
    }

    // Soft events: accept but do not page Telegram.
    if (report.severity !== "error") {
      return NextResponse.json(
        {
          ok: true,
          delivered: false,
          reason: "severity_filtered",
          persisted,
        },
        { status: 202, headers: CORS_HEADERS },
      );
    }

    // Keep the IP guard for unverified traffic. A saved duplicate is a
    // successful report even when its Telegram notification is suppressed.
    const verified = persisted && user?.client === report.client;
    const { code } = classifyCepError(report, report.extra);
    const rateKey = `${clientIp(req)}:${report.client}:${report.host.appId}:${simpleHash(code)}`;
    if (!verified && isRateLimited(rateKey)) {
      return NextResponse.json(
        { error: "RATE_LIMITED", message: "Too many reports", persisted },
        { status: 429, headers: CORS_HEADERS },
      );
    }

    const finishAlert = await reserveCepAlert(report.client, report.host.appId, code, verified);
    if (!finishAlert) {
      return NextResponse.json(
        { ok: true, delivered: false, persisted, reason: "duplicate_alert" },
        { status: 202, headers: CORS_HEADERS },
      );
    }

    let telegram = false;
    let telegram_error: string | undefined;
    let telegram_diag: Record<string, unknown> | undefined;
    try {
      const text = formatTelegramMessage({ ...report, error_code: code }, user, account);
      const tg = await sendTelegramSupportReport(text);
      telegram = tg.ok;
      telegram_error = tg.error;
      telegram_diag = tg.diag as Record<string, unknown> | undefined;
    } catch (err) {
      console.error("[cep/support/report] telegram threw:", err);
      telegram = false;
      telegram_error =
        err instanceof Error ? err.message : "telegram_threw";
    } finally {
      await finishAlert(telegram);
    }

    return NextResponse.json(
      {
        ok: true,
        delivered: telegram,
        persisted,
        telegram,
        ...(telegram
          ? {}
          : {
              telegram_error:
                telegram_error ||
                "Telegram send failed — check pm2 logs for [telegram]",
              telegram_diag,
            }),
      },
      { status: 202, headers: CORS_HEADERS },
    );
  } catch (err) {
    console.error("[cep/support/report]", err);
    return NextResponse.json(
      { error: "SERVER_ERROR", message: "Could not accept report" },
      { status: 500, headers: CORS_HEADERS },
    );
  }
}
