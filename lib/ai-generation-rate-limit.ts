import "server-only";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { getRedis } from "@/lib/redis";

const MAX_REQUESTS = 20;
const WINDOW_MS = 60_000;

// Use Redis time and make the sliding-window check and insert atomic.
const CHECK_AND_CONSUME = `
local key = KEYS[1]
local window_ms = tonumber(ARGV[1])
local max_requests = tonumber(ARGV[2])
local time = redis.call("TIME")
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

redis.call("ZREMRANGEBYSCORE", key, "-inf", now - window_ms)
if redis.call("ZCARD", key) >= max_requests then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  return math.ceil((tonumber(oldest[2]) + window_ms - now) / 1000)
end

redis.call("ZADD", key, now, ARGV[3])
redis.call("PEXPIRE", key, window_ms)
return 0
`;

/** Call once per authenticated POST, using the canonical account ID. */
export async function limitAiGeneration(accountId: number | string): Promise<NextResponse | null> {
  try {
    // Odin IDs already carry the "odin:" prefix. Motion Flow IDs are shared across web and CEP.
    const retryAfter = await getRedis().eval(
      CHECK_AND_CONSUME, 1, `mf:ai-generation:rate:${accountId}`,
      WINDOW_MS, MAX_REQUESTS, randomUUID(),
    );
    if (retryAfter === 0) return null;
    if (typeof retryAfter !== "number" || !Number.isInteger(retryAfter) || retryAfter < 1) {
      throw new Error("Unexpected AI generation rate limit reply");
    }

    return NextResponse.json(
      { error: "Too many AI generation requests. Please try again shortly.", code: "AI_GENERATION_RATE_LIMITED" },
      { status: 429, headers: { "Retry-After": String(retryAfter), "Cache-Control": "no-store" } },
    );
  } catch {
    console.error("[ai-generation-rate-limit] Redis rate limit is unavailable");
    return NextResponse.json(
      { error: "AI generation is temporarily unavailable. Please try again shortly." },
      { status: 503 },
    );
  }
}
