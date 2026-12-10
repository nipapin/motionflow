import "server-only";
import { randomUUID } from "node:crypto";
import type { AiUsageIdentity } from "@/lib/ai-usage-shared";
import { predictionTokens, saveAiPrediction } from "@/lib/ai-usage-store";
import { getReplicateApiToken } from "@/lib/replicate-auth";
import { queuedReplicateFetch } from "@/lib/replicate-request-queue";

const tokenBilledModels = new Set([
  "google/gemini-3.5-flash", "google/gemini-3-flash", "google/gemini-3-pro", "google/gemini-3.8-flash-tts", "anthropic/claude-4.5-haiku",
]);

/** Attribute provider prediction IDs at creation, including each step of chained models. */
export function trackedReplicateFetch(user: AiUsageIdentity, tool?: string, operationId: string = randomUUID()): typeof fetch {
  const identity = { id: user.id, email: user.email, source: user.source, cepClient: user.cepClient };
  return async (input, init) => {
    const response = await queuedReplicateFetch(identity, input, init);
    // Replicate passes a URL object, whereas Request exposes its address as .url.
    // All accounting work is best-effort: a successful provider response must
    // reach the caller even if address parsing, JSON decoding or storage fails.
    try {
      if (response.ok) {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname === "api.replicate.com" &&
            /^\/v1\/(?:models\/[^/]+\/[^/]+\/)?predictions(?:\/[a-zA-Z0-9_-]+(?:\/cancel)?)?$/.test(url.pathname)) {
          const prediction = await response.clone().json();
          const context = tool ? { tool, operationId } : undefined;
          await saveAiPrediction(prediction, identity, context);

          // A successful generation response can lack the final usage details.
          if (prediction?.status === "succeeded" && tokenBilledModels.has(prediction.model) &&
              typeof prediction.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(prediction.id) &&
              predictionTokens(prediction).includes(null)) {
            const token = getReplicateApiToken(identity);
            if (token) {
              const details = await queuedReplicateFetch(identity, `https://api.replicate.com/v1/predictions/${prediction.id}`, {
                headers: { Authorization: `Bearer ${token}` },
                redirect: "error", cache: "no-store", signal: AbortSignal.timeout(2500),
              });
              if (details.ok) {
                const complete = await details.json();
                if (complete?.id === prediction.id && complete.model === prediction.model && complete.status === "succeeded") {
                  await saveAiPrediction(complete, identity, context);
                }
              }
            }
          }
        }
      }
    } catch { console.error("[ai-usage] Could not record Replicate prediction metadata"); }
    return response;
  };
}
