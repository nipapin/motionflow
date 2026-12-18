import "server-only";
import type { PoolConnection } from "mysql2/promise";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";
import {
  getMotionflowGenerationContext,
  getMotionflowGenerationContexts,
  type MotionflowGenerationContext,
  type MotionflowGenerationPlan,
} from "@/lib/subscriptions";
import {
  MOTIONFLOW_CREDITS_AUTHOR_ID,
  ensureCreditsRowForUser,
  ensureUserGenerationCreditsSchema,
  decrementExtraBalanceOne,
  fetchCreditsRowLocked,
  getExtraBalance,
  grantSpunkramWelcomeGift,
  getSubscriptionAdjustment,
  subscriptionAdjustmentFromRow,
} from "@/lib/user-generation-credits";

import {
  FREE_GENERATIONS_LIMIT,
  CREATOR_BILLING_PERIOD_GENERATIONS_LIMIT,
  CREATOR_AI_BILLING_PERIOD_GENERATIONS_LIMIT,
} from "@/lib/generation-limits";
export { FREE_GENERATIONS_LIMIT, CREATOR_BILLING_PERIOD_GENERATIONS_LIMIT, CREATOR_AI_BILLING_PERIOD_GENERATIONS_LIMIT } from "@/lib/generation-limits";

export const GENERATION_TOOLS = [
  "image",
  "image_edit",
  "image_remove_bg",
  "image_upscale",
  "svg",
  "video",
  "tts",
  "stt",
  "captions",
  "chapters",
  "sections",
] as const;
export type GenerationTool = (typeof GENERATION_TOOLS)[number];

export interface GenerationStatus {
  used: number;
  /** Baseline plan cap per billing period (before manual adjustment). */
  limit: number;
  /** Active cap = plan `limit` + `user_generation_credits.subscription_adjustment` (SSOT, no date rules). */
  effective_limit: number;
  /** Subscription generations remaining this billing period (backward compat). */
  remaining: number;
  /** True when the user has Creator or Creator + AI (paid monthly quota). */
  hasSubscription: boolean;
  /** Plan that sets the limit and whether usage is monthly or lifetime. */
  plan: MotionflowGenerationPlan | "odin" | "odin_trial";
  /** Server-owned quota period (Odin); panels use this only for display/refresh. */
  period_id?: string | null;
  resets_at?: string | null;
  /** Generations remaining from the monthly subscription quota. */
  subscription_generations_left: number;
  /** Purchased extra generations (never expire) for this author scope. */
  extra_generations_left: number;
  /** Total generations available = subscription_generations_left + extra_generations_left. */
  total_generations_left: number;
}

const TABLE = "user_generations";

let tableEnsured = false;

type ColRow = RowDataPacket & { c: number };

async function columnExists(table: string, column: string): Promise<boolean> {
  const [rows] = await getPool().execute<ColRow[]>(
    `SELECT COUNT(*) AS c
       FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND column_name = ?`,
    [table, column],
  );
  return Number(rows[0]?.c ?? 0) > 0;
}

async function indexExists(table: string, indexName: string): Promise<boolean> {
  const [rows] = await getPool().execute<ColRow[]>(
    `SELECT COUNT(*) AS c
       FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND index_name = ?`,
    [table, indexName],
  );
  return Number(rows[0]?.c ?? 0) > 0;
}

/** Lazily create / migrate the usage ledger. Existing rows → author_id = 0. */
async function ensureTable(): Promise<void> {
  if (tableEnsured) return;
  const pool = getPool();
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`${TABLE}\` (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
       user_id BIGINT UNSIGNED NOT NULL,
       author_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
       tool VARCHAR(32) NOT NULL,
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (id),
       KEY idx_user (user_id),
       KEY idx_user_created (user_id, created_at),
       KEY idx_user_author_created (user_id, author_id, created_at)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  );

  if (!(await columnExists(TABLE, "author_id"))) {
    await pool.query(
      `ALTER TABLE \`${TABLE}\`
         ADD COLUMN \`author_id\` BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER \`user_id\``,
    );
    await pool.query(
      `UPDATE \`${TABLE}\` SET \`author_id\` = ${MOTIONFLOW_CREDITS_AUTHOR_ID}`,
    );
  }
  if (!(await indexExists(TABLE, "idx_user_author_created"))) {
    try {
      await pool.query(
        `ALTER TABLE \`${TABLE}\`
           ADD KEY \`idx_user_author_created\` (\`user_id\`, \`author_id\`, \`created_at\`)`,
      );
    } catch {
      /* ignore */
    }
  }

  tableEnsured = true;
}

function isValidTool(value: unknown): value is GenerationTool {
  return (
    typeof value === "string" &&
    (GENERATION_TOOLS as readonly string[]).includes(value)
  );
}

export function parseTool(value: unknown): GenerationTool | null {
  return isValidTool(value) ? value : null;
}

/** Fallback when `subscription_systems.paddle_billing_period_*` is not filled yet. */
function utcMonthBounds(): { start: string; endExclusive: string } {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1, 0, 0, 0));
  const endExclusive = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0));
  const fmt = (x: Date) => x.toISOString().slice(0, 19).replace("T", " ");
  return { start: fmt(start), endExclusive: fmt(endExclusive) };
}

function resolveUsageWindow(
  ctx: MotionflowGenerationContext,
): { start: string; endExclusive: string } {
  const start = ctx.paddleBillingPeriodStartsAt;
  const end = ctx.paddleBillingPeriodEndsAt;
  if (start && end) {
    return { start, endExclusive: end };
  }
  return utcMonthBounds();
}

/** Same window as `countUsed` for the user's Paddle period (UTC month fallback). */
export async function getBillingPeriodUsageWindow(
  userId: number,
): Promise<{ start: string; endExclusive: string }> {
  const ctx = await getMotionflowGenerationContext(userId);
  return resolveUsageWindow(ctx);
}

function getLimitForPlan(plan: MotionflowGenerationPlan): {
  limit: number;
  hasSubscription: boolean;
} {
  switch (plan) {
    case "creator_ai":
      return {
        hasSubscription: true,
        limit: CREATOR_AI_BILLING_PERIOD_GENERATIONS_LIMIT,
      };
    case "creator":
      return {
        hasSubscription: true,
        limit: CREATOR_BILLING_PERIOD_GENERATIONS_LIMIT,
      };
    default:
      return { hasSubscription: false, limit: FREE_GENERATIONS_LIMIT };
  }
}

async function countUsed(
  userId: number,
  authorId: number,
  plan: MotionflowGenerationPlan,
  usageWindow: { start: string; endExclusive: string },
  conn?: PoolConnection,
): Promise<number> {
  type CountRow = RowDataPacket & { c: number };
  const executor = conn ?? getPool();
  if (plan === "none") {
    const lock = conn ? " FOR UPDATE" : "";
    const [rows] = await executor.execute<CountRow[]>(
      `SELECT COUNT(*) AS c FROM \`${TABLE}\`
        WHERE user_id = ? AND author_id = ?${lock}`,
      [userId, authorId],
    );
    return Number(rows[0]?.c ?? 0);
  }
  const { start, endExclusive } = usageWindow;
  const lock = conn ? " FOR UPDATE" : "";
  const [rows] = await executor.execute<CountRow[]>(
    `SELECT COUNT(*) AS c FROM \`${TABLE}\`
     WHERE user_id = ?
       AND author_id = ?
       AND created_at >= ?
       AND created_at < ?${lock}`,
    [userId, authorId, start, endExclusive],
  );
  return Number(rows[0]?.c ?? 0);
}

export async function getGenerationsStatus(
  userId: number,
): Promise<GenerationStatus> {
  await ensureTable();
  await ensureUserGenerationCreditsSchema();
  const authorId = MOTIONFLOW_CREDITS_AUTHOR_ID;
  const ctx = await getMotionflowGenerationContext(userId);
  const plan = ctx.plan;
  const { limit, hasSubscription } = getLimitForPlan(plan);
  const usageWindow = resolveUsageWindow(ctx);
  const used = await countUsed(userId, authorId, plan, usageWindow);
  const subAdj =
    plan === "creator" || plan === "creator_ai"
      ? await getSubscriptionAdjustment(userId, authorId)
      : 0;
  const effectiveLimit = limit + subAdj;
  const subscription_generations_left = Math.max(0, effectiveLimit - used);
  const extra_generations_left = await getExtraBalance(userId, authorId);
  const total_generations_left =
    subscription_generations_left + extra_generations_left;
  return {
    used,
    limit,
    effective_limit: effectiveLimit,
    remaining: subscription_generations_left,
    hasSubscription,
    plan,
    subscription_generations_left,
    extra_generations_left,
    total_generations_left,
  };
}

export type GenerationBalance = Pick<GenerationStatus,
  "subscription_generations_left" | "extra_generations_left" | "total_generations_left" | "hasSubscription"
>;

/** Read the stored balances for one admin page. Opening Authors must never claim a welcome gift. */
export async function getPageGenerationBalances(
  authorId: number,
  users: { userId: number; subscribed: boolean; limit: number }[],
): Promise<Map<number, GenerationBalance>> {
  const balances = new Map<number, GenerationBalance>();
  if (!users.length) return balances;
  const platform = authorId === MOTIONFLOW_CREDITS_AUTHOR_ID;
  const contexts = platform ? await getMotionflowGenerationContexts(users.map(u => u.userId)) : null;
  const month = utcMonthBounds();
  const quotas = users.map(({ userId, subscribed, limit }) => {
    const ctx = contexts?.get(userId);
    const quota = ctx ? getLimitForPlan(ctx.plan) : { limit, hasSubscription: subscribed };
    const window = quota.hasSubscription ? (ctx ? resolveUsageWindow(ctx) : month) : null;
    return { userId, ...quota, window };
  });

  // One indexed count per account in a single round trip. A null start means lifetime usage.
  const periods = quotas.map(() => "SELECT ? AS user_id, ? AS starts_at, ? AS ends_at").join(" UNION ALL ");
  const extraDefault = platform ? "u.extra_generations_count" : "0";
  const [rows] = await getPool().execute<(RowDataPacket & {
    user_id: number; used: number; extra_balance: number; subscription_adjustment: number;
  })[]>(
    `SELECT u.id AS user_id, COALESCE(c.subscription_adjustment, 0) AS subscription_adjustment,
            COALESCE(c.extra_balance, ${extraDefault}) AS extra_balance,
            (SELECT COUNT(*) FROM \`${TABLE}\` g
              WHERE g.user_id = u.id AND g.author_id = ?
                AND (p.starts_at IS NULL OR (g.created_at >= p.starts_at AND g.created_at < p.ends_at))) AS used
     FROM (${periods}) p JOIN users u ON u.id = p.user_id
     LEFT JOIN user_generation_credits c ON c.user_id = u.id AND c.author_id = ?`,
    [authorId, ...quotas.flatMap(q => [q.userId, q.window?.start ?? null, q.window?.endExclusive ?? null]), authorId],
  );
  const byUser = new Map(rows.map(row => [Number(row.user_id), row]));
  for (const { userId, limit, hasSubscription } of quotas) {
    const row = byUser.get(userId);
    if (!row) continue;
    const adjustment = platform && hasSubscription ? subscriptionAdjustmentFromRow(row) : 0;
    const left = Math.max(0, limit + adjustment - Number(row.used));
    const extra = Number(row.extra_balance ?? 0);
    balances.set(userId, {
      hasSubscription, subscription_generations_left: left,
      extra_generations_left: extra, total_generations_left: left + extra,
    });
  }
  return balances;
}

export type ConsumeResult =
  | { ok: true; status: GenerationStatus }
  | { ok: false; status: GenerationStatus; reason: "limit_reached" };

/**
 * Atomically reserves Motionflow-scoped generation(s).
 * Deducts subscription/free quota first, then platform extra_balance.
 * `amount` defaults to 1; use 0 to skip metering and only return status.
 */
export async function consumeGeneration(
  userId: number,
  tool: GenerationTool,
  amount: number = 1,
): Promise<ConsumeResult> {
  const units = Math.max(0, Math.floor(Number(amount) || 0));
  await ensureTable();
  await ensureUserGenerationCreditsSchema();
  const authorId = MOTIONFLOW_CREDITS_AUTHOR_ID;
  const pool = getPool();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const ctx = await getMotionflowGenerationContext(userId);
    const plan = ctx.plan;
    const { limit, hasSubscription } = getLimitForPlan(plan);
    const usageWindow = resolveUsageWindow(ctx);

    await ensureCreditsRowForUser(userId, authorId, conn);
    const creditsRow = await fetchCreditsRowLocked(userId, authorId, conn);

    const used = await countUsed(userId, authorId, plan, usageWindow, conn);
    const subAdj =
      plan === "creator" || plan === "creator_ai"
        ? subscriptionAdjustmentFromRow(creditsRow)
        : 0;
    const effectiveLimit = limit + subAdj;

    const extraCount = Number(creditsRow?.extra_balance ?? 0);

    const subscriptionLeft = Math.max(0, effectiveLimit - used);
    const totalLeft = subscriptionLeft + extraCount;

    // A rejected multi-unit request leaves the available balance unchanged.
    const unchangedStatus: GenerationStatus = {
      used,
      limit,
      effective_limit: effectiveLimit,
      remaining: subscriptionLeft,
      hasSubscription,
      plan,
      subscription_generations_left: subscriptionLeft,
      extra_generations_left: extraCount,
      total_generations_left: totalLeft,
    };

    if (units === 0) {
      await conn.commit();
      return {
        ok: true,
        status: {
          used,
          limit,
          effective_limit: effectiveLimit,
          remaining: subscriptionLeft,
          hasSubscription,
          plan,
          subscription_generations_left: subscriptionLeft,
          extra_generations_left: extraCount,
          total_generations_left: totalLeft,
        },
      };
    }

    if (totalLeft < units) {
      await conn.rollback();
      return {
        ok: false,
        reason: "limit_reached",
        status: unchangedStatus,
      };
    }

    let newSubscriptionLeft = subscriptionLeft;
    let newExtraLeft = extraCount;
    let newUsed = used;

    for (let i = 0; i < units; i++) {
      if (newSubscriptionLeft > 0) {
        await conn.execute<ResultSetHeader>(
          `INSERT INTO \`${TABLE}\` (user_id, author_id, tool) VALUES (?, ?, ?)`,
          [userId, authorId, tool],
        );
        newSubscriptionLeft -= 1;
        newUsed += 1;
      } else {
        const dec = await decrementExtraBalanceOne(userId, conn, authorId);
        if (!dec) {
          await conn.rollback();
          return {
            ok: false,
            reason: "limit_reached",
            status: unchangedStatus,
          };
        }
        newExtraLeft -= 1;
      }
    }

    await conn.commit();

    const newTotal = newSubscriptionLeft + newExtraLeft;
    return {
      ok: true,
      status: {
        used: newUsed,
        limit,
        effective_limit: effectiveLimit,
        remaining: newSubscriptionLeft,
        hasSubscription,
        plan,
        subscription_generations_left: newSubscriptionLeft,
        extra_generations_left: newExtraLeft,
        total_generations_left: newTotal,
      },
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Spunkram CEP (or other author) monthly quota — scoped by marketplace author_id.
 */
export async function getCepSpunkramGenerationsStatus(
  userId: number,
  monthlyLimit: number,
  authorSubscribed: boolean,
  authorId: number,
): Promise<GenerationStatus> {
  await ensureTable();
  await ensureUserGenerationCreditsSchema();
  await grantSpunkramWelcomeGift(userId, authorId, authorSubscribed);

  const hasSubscription = authorSubscribed;
  const limit = Math.max(0, monthlyLimit);
  // Free = lifetime pool; subscribed = calendar month (UTC).
  const plan: MotionflowGenerationPlan = hasSubscription ? "creator_ai" : "none";
  const usageWindow = utcMonthBounds();
  const used = await countUsed(userId, authorId, plan, usageWindow);
  const extra_generations_left = await getExtraBalance(userId, authorId);
  const subscription_generations_left = Math.max(0, limit - used);
  const total_generations_left =
    subscription_generations_left + extra_generations_left;

  return {
    used,
    limit,
    effective_limit: limit,
    remaining: subscription_generations_left,
    hasSubscription,
    plan: hasSubscription ? "creator_ai" : "none",
    subscription_generations_left,
    extra_generations_left,
    total_generations_left,
  };
}

export async function consumeCepSpunkramGeneration(
  userId: number,
  tool: GenerationTool,
  monthlyLimit: number,
  authorSubscribed: boolean,
  authorId: number,
  amount: number = 1,
): Promise<ConsumeResult> {
  const units = Math.max(0, Math.floor(Number(amount) || 0));
  await ensureTable();
  await ensureUserGenerationCreditsSchema();
  await grantSpunkramWelcomeGift(userId, authorId, authorSubscribed);
  const pool = getPool();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const hasSubscription = authorSubscribed;
    const limit = Math.max(0, monthlyLimit);
    const plan: MotionflowGenerationPlan = hasSubscription ? "creator_ai" : "none";
    const usageWindow = utcMonthBounds();

    await ensureCreditsRowForUser(userId, authorId, conn);
    const creditsRow = await fetchCreditsRowLocked(userId, authorId, conn);

    const used = await countUsed(userId, authorId, plan, usageWindow, conn);
    const extraCount = Number(creditsRow?.extra_balance ?? 0);
    const subscriptionLeft = Math.max(0, limit - used);
    const totalLeft = subscriptionLeft + extraCount;

    const emptyStatus = (u: number): GenerationStatus => ({
      used: u,
      limit,
      effective_limit: limit,
      remaining: 0,
      hasSubscription,
      plan: hasSubscription ? "creator_ai" : "none",
      subscription_generations_left: 0,
      extra_generations_left: 0,
      total_generations_left: 0,
    });

    if (units === 0) {
      await conn.commit();
      return {
        ok: true,
        status: {
          used,
          limit,
          effective_limit: limit,
          remaining: subscriptionLeft,
          hasSubscription,
          plan: hasSubscription ? "creator_ai" : "none",
          subscription_generations_left: subscriptionLeft,
          extra_generations_left: extraCount,
          total_generations_left: totalLeft,
        },
      };
    }

    if (totalLeft < units) {
      await conn.rollback();
      return { ok: false, reason: "limit_reached", status: emptyStatus(used) };
    }

    let newSubscriptionLeft = subscriptionLeft;
    let newExtraLeft = extraCount;
    let newUsed = used;

    for (let i = 0; i < units; i++) {
      if (newSubscriptionLeft > 0) {
        await conn.execute<ResultSetHeader>(
          `INSERT INTO \`${TABLE}\` (user_id, author_id, tool) VALUES (?, ?, ?)`,
          [userId, authorId, tool],
        );
        newSubscriptionLeft -= 1;
        newUsed += 1;
      } else {
        const dec = await decrementExtraBalanceOne(userId, conn, authorId);
        if (!dec) {
          await conn.rollback();
          return { ok: false, reason: "limit_reached", status: emptyStatus(used) };
        }
        newExtraLeft -= 1;
      }
    }

    await conn.commit();
    return {
      ok: true,
      status: {
        used: newUsed,
        limit,
        effective_limit: limit,
        remaining: newSubscriptionLeft,
        hasSubscription,
        plan: hasSubscription ? "creator_ai" : "none",
        subscription_generations_left: newSubscriptionLeft,
        extra_generations_left: newExtraLeft,
        total_generations_left: newSubscriptionLeft + newExtraLeft,
      },
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    conn.release();
  }
}
