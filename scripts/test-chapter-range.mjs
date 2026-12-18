import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const route = compileTestFixture(fileURLToPath(new URL("../app/(main)/api/generations/chapters/route.ts", import.meta.url)), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const chunks = Array.from({ length: 24 }, (_, i) => ({ text: "Topic " + i, timestamp: [i * 10, i * 10 + 10] }));

function fixture(...counts) {
  const prompts = [], charges = [];
  const mocks = {
    "next/server": { NextResponse: Response },
    "@/lib/ai-generation-rate-limit": { limitAiGeneration: async () => null },
    "@/lib/ai-usage-shared": { aiAccountForUser: () => "gal" },
    "@/lib/odin-ai-context": { odinAiOperationContext: { getStore: () => undefined } },
    "@/lib/odin-ai-operations": { withOdinAiOperation: (_req, _user, _tool, _payload, run) => run() },
    "@/lib/user-activity": { withGenerationActivity: (_user, _tool, run) => run() },
    "@/lib/replicate-usage-fetch": { trackedReplicateFetch: () => undefined },
    "@/lib/replicate-auth": { getReplicateApiToken: () => "fixture" },
    "@/lib/auth/resolve-captions-user": {
      bearerFromRequest: () => "fixture", requireCaptionsAuth: async () => ({ ok: true, user: { id: 1 } }),
    },
    "@/lib/cep-generations": {
      isMeteredCaptionsUser: () => true,
      generationsStatusForResolvedUser: async () => ({ total_generations_left: 8 }),
      consumeGenerationForResolvedUser: async (_user, _tool, cost) => { charges.push(cost); return { ok: true }; },
    },
    "@/lib/generation-cost": {
      parseDurationSeconds: () => 240, durationFromTimestampChunks: () => 240,
      resolveMeterDuration: () => 240, durationGenerationsCost: () => 1,
    },
    "@/lib/captions-chapters-receipt": { claimCaptionsChaptersReceipt: async () => null },
    replicate: { default: class {
      async run(_model, { input }) {
        prompts.push(input.system_instruction);
        const sections = Array.from({ length: counts.shift() }, (_, start_index) => ({ start_index, topic: "Topic " + start_index }));
        return JSON.stringify({ sections, titles: ["A", "B", "C"], description: "Video", tags: ["tag"] });
      }
    } },
  };
  const exports = {};
  route.runModule({ exports, require: name => mocks[name] ?? {}, console: { warn() {}, error() {} } });
  const post = (chapterRange, options) => exports.POST({
    json: async () => ({ chunks, target: "chapters", style: "balanced", chapterRange, ...options }),
    signal: new AbortController().signal,
  });
  return { post, prompts, charges };
}

test("full generation retries an invalid count and charges once", async () => {
  const { post, prompts, charges } = fixture(13, 8);
  const response = await post({ min: 8, max: 12 }, { target: "all" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).sections.length, 8);
  assert.match(prompts[0], /at least 8 and at most 12/);
  assert.doesNotMatch(prompts[0], /usually 2 to 10/);
  assert.match(prompts[1], /Check the number/);
  assert.deepEqual(charges, [1]);
});

test("regeneration handles exact endpoints, short clips and legacy clients", async () => {
  const { post, prompts } = fixture(20, 1, 2, 4);
  for (const n of [20, 1]) {
    assert.equal((await post({ min: n, max: n })).status, 200);
    assert.match(prompts.at(-1), new RegExp("exactly " + n + " entries"));
  }
  const short = await post({ min: 8, max: 12 }, { chunks: [chunks[0], chunks[1], chunks[1]] });
  assert.equal((await short.json()).sections.length, 2);
  assert.match(prompts.at(-1), /exactly 2 entries/);
  assert.equal((await post()).status, 200);
  assert.match(prompts.at(-1), /usually 2 to 10/);
});

test("invalid inputs never call the provider and repeated undercounts never consume credits", async () => {
  const { post, prompts, charges } = fixture(5, 6);
  for (const bad of [null, {}, { min: 0, max: 8 }, { min: 5, max: 21 }, { min: 9, max: 7 }, { min: 1.5, max: 8 }, { min: "1", max: 8 }]) {
    assert.equal((await post(bad)).status, 400);
  }
  assert.equal(prompts.length, 0);
  assert.equal((await post({ min: 8, max: 12 })).status, 502);
  assert.equal(prompts.length, 2);
  assert.deepEqual(charges, []);
});
