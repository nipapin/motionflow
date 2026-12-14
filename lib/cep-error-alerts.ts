import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { getRedis } from "@/lib/redis";

const cooldown = 3600;
const pending = 90;
const local = new Map<string, number>();

// Keep anonymous reports out of the shared authenticated cooldown. Also
// bound the process-local fallback if Redis is temporarily unavailable.
function reserveLocal(key: string) {
  const now = Date.now();
  if ((local.get(key) ?? 0) > now) return null;
  if (local.size >= 4096) local.delete(local.keys().next().value!);
  const until = now + pending * 1000;
  local.set(key, until);
  return async (sent: boolean) => {
    if (local.get(key) !== until) return;
    if (sent) local.set(key, Date.now() + cooldown * 1000);
    else local.delete(key);
  };
}

// Only the request holding the short lease can start the full cooldown.
// A crashed worker or failed Telegram send must not mute the group for an hour.
const finish = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('EXPIRE', KEYS[1], ARGV[2])
`;

export async function reserveCepAlert(client: string, appId: string, code: string, verified: boolean) {
  const digest = createHash("sha256").update(JSON.stringify([client, appId.toUpperCase(), code])).digest("hex");
  if (!verified) return reserveLocal("anonymous:" + digest);
  const key = "cep:telegram:v1:" + digest;
  const owner = randomUUID();
  try {
    const redis = getRedis();
    if (!(await redis.set(key, owner, "EX", pending, "NX"))) return null;
    return async (sent: boolean) => {
      try {
        await redis.eval(finish, 1, key, owner, sent ? cooldown : 0);
      } catch {
        console.warn("[cep/support/report] Could not finalize alert cooldown");
      }
    };
  } catch {
    return reserveLocal(key);
  }
}
