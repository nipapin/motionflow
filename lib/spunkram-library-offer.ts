import "server-only";

import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";
import type { AccountingSource } from "@/lib/paddle-actual";
import { getCheckoutDiscount } from "@/lib/paddle-api";

const OFFER_DISCOUNT_ID = "dsc_01m9bads101a6wv8vja360seag";
const OFFER_PERCENT = 40;

function offerPurchaseCutoff() {
  const value = process.env.SPUNKRAM_LIBRARY_OFFER_CUTOFF_UTC?.trim();
  if (value === "all") return null;
  if (!value?.endsWith("Z")) return undefined;
  const cutoff = Date.parse(value);
  return Number.isFinite(cutoff) ? cutoff : undefined;
}

export function isSpunkramLibraryOfferConfigured() {
  return offerPurchaseCutoff() !== undefined;
}

export async function getSpunkramLibraryOffer(
  buyerId: number,
  source: AccountingSource,
  priceId: string,
  connection?: PoolConnection,
) {
  const cutoff = offerPurchaseCutoff();
  if (source.environment !== "production" || !priceId.startsWith("pri_") || cutoff === undefined) return null;

  const [purchases] = await (connection ?? getPool()).execute<RowDataPacket[]>(
    `SELECT 1 FROM sold_items
     WHERE buyer_id = ? AND item_id IN (414, 1138) AND status = 1
       AND sold_price > 0 AND \x60system\x60 NOT IN ('campaign', 'admin', 'gift', 'paddle_sandbox')
       ${cutoff === null ? "" : "AND UNIX_TIMESTAMP(created_at) < ?"}
     LIMIT 1`,
    cutoff === null ? [buyerId] : [buyerId, cutoff / 1000],
  );
  if (purchases.length === 0) return null;

  const discount = await getCheckoutDiscount(OFFER_DISCOUNT_ID, source);
  if (discount.status !== "active" || discount.type !== "percentage" ||
      Number(discount.amount) !== OFFER_PERCENT || discount.recur || discount.enabled_for_checkout ||
      discount.restrict_to?.length !== 1 || !discount.restrict_to.includes(priceId) ||
      (discount.expires_at && !(Date.parse(discount.expires_at) > Date.now())) ||
      (discount.usage_limit !== null && discount.times_used >= discount.usage_limit)) return null;

  return { id: OFFER_DISCOUNT_ID, percent: OFFER_PERCENT };
}
