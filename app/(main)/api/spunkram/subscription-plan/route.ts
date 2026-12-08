import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { getActiveAuthorSubscriptionRow } from "@/lib/cep-entitlements";
import { getPool } from "@/lib/db";
import { isSpunkramSandboxBuyer, spunkramSourceForBuyer, type AccountingSource } from "@/lib/paddle-actual";
import { changePaddleSubscriptionPlan, getSubscription, PaddleApiError } from "@/lib/paddle-api";
import { refreshSubscription } from "@/lib/paddle-server";
import { SPUNKRAM_AUTHOR_ID, spunkramCheckoutEnvironment, spunkramPricesForEnvironment } from "@/lib/spunkram-paddle-config";
import { isSpunkramCheckoutEnabled } from "@/lib/spunkram-paddle-credentials";

function failure(error: string, status = 409) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) return failure("Sign in to change your plan.", 401);

  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return failure("Choose a valid Spunkram plan.", 415);
  }
  const body = await request.json().catch(() => null) as { tier?: unknown; billing?: unknown; quote?: unknown } | null;
  const { tier, billing, quote } = body ?? {};
  if ((tier !== "library" && tier !== "ai_toolkit") ||
      (billing !== "monthly" && billing !== "yearly") ||
      (quote !== undefined && (typeof quote !== "string" || !/^[a-f0-9]{64}$/.test(quote)))) {
    return failure("Choose a valid Spunkram plan.", 400);
  }

  let connection: PoolConnection | undefined;
  const lock = `spunkram_plan_change:${user.id}`;
  let locked = false;
  try {
    if (quote) {
      connection = await getPool().getConnection();
      const [[row]] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, 4) AS acquired", [lock]);
      locked = row?.acquired === 1;
      if (!locked) return failure("A plan change is already in progress.");
    }
    const row = await getActiveAuthorSubscriptionRow(user.id, SPUNKRAM_AUTHOR_ID, connection);
    if (!row?.subscription_id?.startsWith("sub_") || row.status !== 1 || row.scheduled_change_action) {
      return failure("This subscription cannot be changed here.");
    }

    const sandbox = row.system === "paddle_sandbox";
    if (sandbox ? !isSpunkramSandboxBuyer(user.id) : !await isSpunkramCheckoutEnabled()) {
      return failure("Plan changes are currently unavailable.", 403);
    }
    if (!sandbox && spunkramCheckoutEnvironment !== "production") return failure("Plan changes are currently unavailable.", 403);

    let source: AccountingSource = sandbox ? spunkramSourceForBuyer(user.id) : { account: "default", environment: "production" };
    let subscription;
    try {
      subscription = await getSubscription(row.subscription_id, { ...source, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      if (!(error instanceof PaddleApiError) || error.status !== 404 || sandbox) throw error;
      source = { account: "spunkram", environment: "production" };
      subscription = await getSubscription(row.subscription_id, { ...source, signal: AbortSignal.timeout(10_000) });
    }
    const paddleBuyer = subscription.custom_data?.buyer_id ?? subscription.custom_data?.userId;
    const item = subscription.items?.[0];
    if ((paddleBuyer != null && Number(paddleBuyer) !== user.id) ||
        subscription.status !== "active" || subscription.scheduled_change ||
        subscription.collection_mode !== "automatic" ||
        subscription.items?.length !== 1 || item?.quantity !== 1 || !item.price?.id || !item.price.billing_cycle) {
      return failure("This subscription cannot be changed here.");
    }

    const priceId = spunkramPricesForEnvironment(source.environment, source.account)[tier][billing];
    if (!priceId.startsWith("pri_")) return failure("This plan is currently unavailable.");
    if (priceId === item.price.id) return failure("This is already your current plan.");

    const preview = await changePaddleSubscriptionPlan(subscription.id, priceId, source, true);
    const due = preview.immediate_transaction?.details.totals;
    const renewal = preview.next_transaction?.details.totals;
    if (!renewal || !/^\d+$/.test(renewal.grand_total) || (due && !/^\d+$/.test(due.grand_total))) {
      return failure("Paddle could not calculate the new billing amounts.", 502);
    }
    const amounts = {
      dueToday: due?.grand_total ?? "0",
      dueCurrency: due?.currency_code ?? renewal.currency_code,
      nextAmount: renewal.grand_total,
      nextCurrency: renewal.currency_code,
    };
    const quoteId = createHash("sha256").update(JSON.stringify([
      user.id, subscription.id, item.price.id, priceId, subscription.next_billed_at, amounts,
    ])).digest("hex");
    if (!quote || quote !== quoteId) return NextResponse.json({ ...amounts, quote: quoteId, changed: !!quote });

    const updated = await changePaddleSubscriptionPlan(subscription.id, priceId, source, false);
    await refreshSubscription(updated, updated.updated_at).catch((error) => {
      console.error("[spunkram] waiting for plan change webhook", error);
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof PaddleApiError && error.status === 404) {
      return failure("Open Manage subscription to update this subscription.", 404);
    }
    console.error("[spunkram] subscription plan change failed", error);
    return failure("Could not change your plan. Please try again or manage your subscription.", 502);
  } finally {
    if (connection && locked) {
      try {
        await connection.query("SELECT RELEASE_LOCK(?)", [lock]);
        connection.release();
      } catch {
        connection.destroy();
      }
    } else {
      connection?.release();
    }
  }
}
