import "server-only";

import { getActiveAuthorSubscriptionRow } from "@/lib/cep-entitlements";
import { subscriptionDateToIso } from "@/lib/subscriptions";
import { resolveSpunkramSubscriptionTierId, SPUNKRAM_AUTHOR_ID, spunkramPricesForEnvironment } from "@/lib/spunkram-paddle-config";

export async function getSpunkramCurrentPlan(userId: number) {
  const row = await getActiveAuthorSubscriptionRow(userId, SPUNKRAM_AUTHOR_ID);
  if (!row) return null;

  const tier = resolveSpunkramSubscriptionTierId({
    priceId: row.paddle_price_id, plan: row.plan, productName: row.paddle_product_name,
  });
  const priceId = row.paddle_price_id?.trim();
  const prices = [
    spunkramPricesForEnvironment("production"),
    spunkramPricesForEnvironment("sandbox"),
    spunkramPricesForEnvironment("sandbox", "default"),
  ];
  const cadence = tier === "library" || tier === "ai_toolkit"
    ? prices.map((catalog) => catalog[tier]).find(({ monthly, yearly }) => priceId && (priceId === monthly || priceId === yearly))
    : undefined;
  const storedPlan = row.plan?.trim().toLowerCase();
  const billing = cadence ? (priceId === cadence.yearly ? "yearly" : "monthly")
    : storedPlan === "annual" || storedPlan === "yearly" ? "yearly"
    : storedPlan === "monthly" ? "monthly" : null;
  const cancelled = row.status === -1 || row.scheduled_change_action === "cancel";
  const renewsAt = subscriptionDateToIso(row.paddle_billing_period_ends_at ?? row.ends_at);

  return {
    tier,
    name: row.paddle_product_name?.trim() || "Spunkram",
    billing,
    renewsAt,
    cancelled,
    canChange: row.status === 1 && !row.scheduled_change_action && !!renewsAt &&
      !!row.subscription_id?.startsWith("sub_"),
  } as const;
}

export type SpunkramCurrentPlan = Awaited<ReturnType<typeof getSpunkramCurrentPlan>>;
