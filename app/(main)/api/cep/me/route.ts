import { setTimeout as sleep } from "node:timers/promises";
import { NextRequest, NextResponse } from "next/server";
import { listDevicesForUser, resolveCepBearerUser } from "@/lib/cep-auth";
import { getCepClientConfig } from "@/lib/cep-client-registry";
import {
  cepEntitlementsForTier,
  cepManageSubscriptionUrl,
  cepSubscribeUrl,
  resolveCepTier,
} from "@/lib/cep-entitlements";
import { getGenerationsStatus } from "@/lib/generations";
import { isTransientDbError } from "@/lib/db";
import { getCepAuthorPermissions } from "@/lib/cep-author-permissions";
import {
  getActiveSubscriptionForUser,
} from "@/lib/subscriptions";

export const runtime = "nodejs";

// Leave time for the response inside the CEP client's 20-second HTTP timeout.
const PROFILE_RETRY_DELAYS_MS = [500, 1500, 3000, 4500, 6000];
const PROFILE_RETRY_BUDGET_MS = 16_000;

// Only retry the profile read. Do not change retry semantics for DB writes.
function isProfileUnavailable(error: unknown): error is { code: string } {
  if (isTransientDbError(error)) return true;
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ER_CON_COUNT_ERROR" || error.code === "ER_TOO_MANY_USER_CONNECTIONS" ||
    error.code === "ER_LOCK_WAIT_TIMEOUT" || error.code === "ER_LOCK_DEADLOCK";
}

/**
 * GET /api/cep/me — profile for the CEP / DaVinci client that issued the token.
 *
 * - Author clients (e.g. `spunkram-cep`): Spunkram subscription / packs.
 * - Platform clients (e.g. `motionflow-davinci`): Motion Flow Creator subscription
 *   + generation quota. `subscription.active` = can download marketplace templates.
 *
 * @see CEP/spunkram-library/docs/BACKEND_CEP_API.md §1.4
 */
export async function GET(req: NextRequest) {
  const startedAt = performance.now();

  for (let attempt = 0; ; attempt++) {
    try {
      // Include pool queueing and the final attempt in the same response budget.
      // A late query cannot turn this timeout into a negative authentication result.
      const remaining = PROFILE_RETRY_BUDGET_MS - (performance.now() - startedAt);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          loadProfile(req),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(Object.assign(
              new Error("Profile deadline exceeded"), { code: "ETIMEDOUT" },
            )), Math.max(0, remaining));
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    } catch (error) {
      // Never log database parameters, account details or bearer credentials.
      if (!isProfileUnavailable(error)) {
        console.error("[cep/me] profile lookup failed");
        return NextResponse.json(
          { error: "SERVER_ERROR", message: "Could not load profile" },
          { status: 500 },
        );
      }

      const delay = PROFILE_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined && !req.signal.aborted &&
          performance.now() - startedAt + delay < PROFILE_RETRY_BUDGET_MS) {
        await sleep(delay, undefined, { signal: req.signal }).catch(() => undefined);
        if (!req.signal.aborted) continue;
      }

      console.warn("[cep/me] database temporarily unavailable", error.code);
      return NextResponse.json(
        { error: "SERVICE_UNAVAILABLE", message: "Profile temporarily unavailable" },
        { status: 503, headers: { "Cache-Control": "private, no-store", "Retry-After": "5" } },
      );
    }
  }
}

async function loadProfile(req: NextRequest) {
  const user = await resolveCepBearerUser(req.headers.get("authorization"));
  if (!user) {
    return NextResponse.json(
      { error: "UNAUTHORIZED", message: "Invalid or revoked token" },
      { status: 401 },
    );
  }

  const cfg = getCepClientConfig(user.client);
  if (!cfg) return NextResponse.json({ error: "UNKNOWN_CLIENT" }, { status: 403 });

  const hostRaw = (req.nextUrl.searchParams.get("host") || "").toUpperCase();
  const host = hostRaw === "AE" || hostRaw === "PR" ? hostRaw : undefined;

  const [devices, permissions] = await Promise.all([
    listDevicesForUser(user.id, user.deviceId, user.client),
    getCepAuthorPermissions({ provider: "motionflow", subjectId: String(user.id) }, cfg.authorId),
  ]);

  if (cfg.platformSubscription) {
    const [activeSubscription, generations, { purchases }] =
      await Promise.all([
        getActiveSubscriptionForUser(user.id),
        getGenerationsStatus(user.id),
        resolveCepTier(user.id, cfg, { host }),
      ]);

    const creatorActive = !!activeSubscription;
    const generationPlan = activeSubscription?.tier ?? "none";

    const tier =
      generationPlan === "creator_ai"
        ? "subscribed"
        : generationPlan === "creator"
          ? "subscribed"
          : purchases.length > 0
            ? "purchased"
            : "free";

    return NextResponse.json({
      user: {
        id: `user_${user.id}`,
        email: user.email,
        name: user.name || undefined,
      },
      client: cfg.client,
      permissions,
      tier,
      subscription: {
        active: creatorActive,
        plan:
          generationPlan === "none"
            ? null
            : generationPlan === "creator_ai"
              ? "Creator + AI"
              : "Creator",
        status: creatorActive ? "active" : "none",
        renews_at: activeSubscription?.currentPeriodEnd ?? null,
        generation_plan: generationPlan,
      },
      /** Explicit platform flags for DaVinci / marketplace clients */
      platform: {
        marketplace_download: creatorActive,
        generation_plan: generationPlan,
        generations,
      },
      purchases,
      entitlements: {
        free_pack_slots: cfg.freePackSlots,
        ai_generations_limit: generations.effective_limit,
        marketplace_download: creatorActive,
        creator_ai: generationPlan === "creator_ai",
      },
      subscribe_url: cepSubscribeUrl(cfg),
      manage_subscription_url: cepManageSubscriptionUrl(cfg),
      devices,
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  const { tier, subscription, purchases } = await resolveCepTier(
    user.id,
    cfg,
    { host },
  );
  const entitlements = cepEntitlementsForTier(tier, cfg, subscription);

  return NextResponse.json({
    user: {
      id: `user_${user.id}`,
      email: user.email,
      name: user.name || undefined,
    },
    client: cfg.client,
    permissions,
    tier,
    subscription: {
      active: subscription.active,
      plan: subscription.plan,
      status: subscription.status,
      renews_at: subscription.renews_at,
    },
    purchases,
    entitlements,
    subscribe_url: cepSubscribeUrl(cfg),
    manage_subscription_url: cepManageSubscriptionUrl(cfg),
    devices,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
