import "server-only";
import { getPool } from "@/lib/db";

const billableMetrics = ["image_output_count", "generic_output_count"] as const;
// Nano-USD per billable unit. Laravel keeps its rate table for historical rows without a stored estimate.
const ratesByModel: Record<string, Record<string, number>> = {
  "google/gemini-3.5-flash": { input_tokens: 1500, output_tokens: 9000 },
  "google/gemini-3-pro": { input_tokens: 2000, output_tokens: 12000 },
  "google/gemini-3.8-flash-tts": { input_tokens: 500, output_tokens: 9000 },
  "bytedance/seedream-5-lite": { image_output_count: 35000000 },
  "elevenlabs/scribe-v2": { generic_output_count: 3667000 },
  "anthropic/claude-4.5-haiku": { input_tokens: 1000, output_tokens: 5000 },
};

let schema: Promise<void> | undefined;
/** Only numeric billable units are retained. Never store prompts, outputs or logs. */
export async function saveAiBillingMetrics(id: string, metrics: Record<string, unknown>,
  completedRun?: { model: string; inputTokens: number | null; outputTokens: number | null },): Promise<void> {
  const units = Object.fromEntries(billableMetrics.flatMap(key => {
    const value = metrics[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : [];
  }));
  if (completedRun && Object.hasOwn(ratesByModel, completedRun.model)) {
    const counts: Record<string, number | null> = {
      ...units, input_tokens: completedRun.inputTokens, output_tokens: completedRun.outputTokens,
    };
    const rates = Object.entries(ratesByModel[completedRun.model]);
    if (rates.every(([key]) => counts[key] != null)) {
      const estimate = rates.reduce((total, [key, rate]) => total + (counts[key] ?? 0) * rate, 0);
      if (Number.isSafeInteger(estimate)) units.estimated_cost_nano_usd = estimate;
    }
  }
  if (!Object.keys(units).length) return;
  if (!schema) schema = getPool().query(`CREATE TABLE IF NOT EXISTS ai_usage_billing_metrics (
    prediction_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, metrics_json JSON NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`).then(() => {}).catch(error => { schema = undefined; throw error; });
  await schema;
  await getPool().execute(`INSERT INTO ai_usage_billing_metrics (prediction_id, metrics_json) VALUES (?, ?)
    ON DUPLICATE KEY UPDATE metrics_json = JSON_MERGE_PATCH(metrics_json, VALUES(metrics_json))`, [id, JSON.stringify(units)]);
}
