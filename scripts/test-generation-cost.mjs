import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";
import ts from "typescript";
import * as crypto from "node:crypto";
import * as asyncHooks from "node:async_hooks";

function load(file, imports = {}) {
  const compiledFixture = compileTestFixture(new URL(file, import.meta.url), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  compiledFixture.runIsolated({
    exports, require: name => { if (name === "@/lib/ai-usage-shared") return load("../lib/ai-usage-shared.ts"); if (name === "@/lib/replicate-usage-fetch") return imports[name] ?? { trackedReplicateFetch: () => undefined }; if (name === "@/lib/replicate-auth") return load("../lib/replicate-auth.ts", { "server-only": {} });
      if (name === "@/lib/viral-titles") return load("../lib/viral-titles.ts", {
        "server-only": {},
        "@/lib/viral-titles-prompts.json": { default: JSON.parse(readFileSync(new URL("../lib/viral-titles-prompts.json", import.meta.url), "utf8")) },
      });
      if (name === "@/lib/odin-ai-context") return load("../lib/odin-ai-context.ts", {
        "server-only": {}, "node:async_hooks": asyncHooks,
      });
      if (name === "@/lib/odin-ai-operations") return load("../lib/odin-ai-operations.ts", {
        "server-only": {}, "node:crypto": crypto,
        "@/lib/db": { getPool: () => assert.fail("Motionflow cost checks must not access the Odin ledger") },
        "@/lib/odin-ai": {}, "@/lib/odin-ai-context": {},
      });
      if (!Object.hasOwn(imports, name)) throw new Error(`Unexpected import: ${name}`);
      return imports[name];
    },
    File, Buffer, console,
    process: { env: { REPLICATE_API_TOKEN: "test-only", REPLICATE_SPUNKRAM_API_TOKEN: "spunkram-test", REPLICATE_TOOLKIT_API_TOKEN: "toolkit-test" } },
  });
  return exports;
}

const metering = load("../lib/generation-cost.ts");

test("audio is billed per started five minutes, including fractional seconds", () => {
  for (const [seconds, cost] of [[1, 1], [299.99, 1], [300, 1], [300.01, 2], [600, 2], [600.01, 3], [900, 3], [3600, 12]]) {
    assert.equal(metering.durationGenerationsCost(seconds), cost, `${seconds} seconds`);
  }
  for (const seconds of [0, -1, Number.NaN, Infinity]) assert.equal(metering.durationGenerationsCost(seconds), 1);
});

function route(tool, { seconds = 301, modelSeconds = seconds, left = 10, highlights = false, receipt = false, cepClient, providerError, outputForCall } = {}) {
  let modelCalls = 0;
  const models = [];
  const modelInputs = [];
  const usageRuns = [];
  const charges = [];
  const status = { total_generations_left: left };
  const module = load(`../app/(main)/api/generations/${tool}/route.ts`, {
    "@/lib/caption-errors": load("../lib/caption-errors.ts"),
    "@/lib/ai-generation-rate-limit": { limitAiGeneration: async () => null },
    "@/lib/user-activity": { withGenerationActivity: async (_user, _tool, operation) => operation() },
    "node:crypto": crypto,
    "@/lib/replicate-usage-fetch": { trackedReplicateFetch: (_user, tool, runId) => usageRuns.push([tool, runId]) },
    "next/server": { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    replicate: { default: class { async run(model, { input } = {}) {
      modelCalls++;
      models.push(model);
      modelInputs.push(input);
      if (providerError) throw providerError;
      if (model.startsWith("elevenlabs/")) return {
        text: "Hello", duration_seconds: modelSeconds,
        words: [{ text: "Hello", start: 0, end: modelSeconds, type: "word" }],
      };
      const override = outputForCall?.(input, modelCalls);
      if (override !== undefined) return override;
      const systemPrompt = input?.system_instruction ?? input?.system_prompt;
      if (systemPrompt?.includes("EDITOR TASK AND OUTPUT CONTRACT")) {
        const { candidates } = JSON.parse(input.prompt);
        return JSON.stringify({
          reviews: candidates.map(({ id }) => ({ candidate_id: id, click_score: 4, angle: `Angle ${id}`, reason: "Fixture candidate" })),
          final_titles: candidates.slice(-3).map(({ id, title }) => ({
            source_candidate_id: id, action: "keep", title,
            angle: `Angle ${id}`, hook: "Fixture hook", reason: "Fixture selection",
          })),
          selection_note: "Fixture editor output",
        });
      }
      const titles = systemPrompt?.includes("exactly 9")
        ? ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"]
        : ["One", "Two", "Three"];
      return JSON.stringify({ titles, sections: [{ start_index: 0, topic: "Intro" }], description: "Description", tags: ["audio"] });
    } } },
    "@/lib/auth/resolve-captions-user": {
      bearerFromRequest: () => "test", identityFromFormData: () => ({}), identityFromJsonBody: () => ({}),
      requireCaptionsAuth: async () => ({ ok: true, user: { id: 7, cepClient } }),
    },
    "@/lib/ai-generation-gate": { GENERATION_LIMIT_REACHED_CODE: "GENERATION_LIMIT_REACHED" },
    "@/lib/cep-generations": {
      isMeteredCaptionsUser: () => true, billableAccountRequiredResponse: () => ({ status: 403 }),
      generationsStatusForResolvedUser: async () => status,
      consumeGenerationForResolvedUser: async (_user, tool, cost) => {
        charges.push({ tool, cost }); return { ok: true, status };
      },
    },
    "@/lib/r2-storage": { uploadBufferToR2: async () => ({ url: "https://example.test/audio.mp3" }) },
    "@/lib/captions-chapters-receipt": {
      issueCaptionsChaptersReceipt: ({ usageRunId, usageAccount }) => JSON.stringify({ usageRunId, usageAccount }),
      claimCaptionsChaptersReceipt: async () => ({ ok: Boolean(receipt), payload: receipt || undefined }),
    },
    "@/lib/generation-languages": { LANGUAGE_NAMES: {} },
    "@/lib/generation-cost": metering,
    "@/lib/caption-highlights": { highlightCaptionWords: async words => words.map(word => ({ ...word, highlight: true })) },
    "@/lib/jumpcut-analysis": {},
  });
  const form = new Map([["file", new File(["audio"], "test.mp3", { type: "audio/mpeg" })], ["durationSeconds", String(seconds)]]);
  if (highlights) form.set("highlights", "true");
  return {
    call: (body = {}, signal = new AbortController().signal) => module.POST({
      formData: async () => form,
      json: async () => ({ chunks: [{ text: "Hello", timestamp: [0, seconds] }], durationSeconds: seconds, ...body }),
      signal,
    }),
    charges, usageRuns, models, modelInputs, modelCalls: () => modelCalls,
  };
}

test("Chapters uses Gemini 3 Pro for generation and editing", async () => {
  const r = route("chapters");
  assert.equal((await r.call()).status, 200);
  assert.deepEqual(r.models, ["google/gemini-3-pro", "google/gemini-3-pro"]);
  assert.equal(r.charges.length, 1);
});

test("regenerating Viral titles retries invalid Gemini output at each stage and charges once", async () => {
  const r = route("chapters", {
    outputForCall: (_input, call) => ({
      1: ['{"titles":["A title'],
      3: ["Here are the titles I would choose."],
    })[call],
  });
  const response = await r.call({ target: "titles" });

  assert.equal(response.status, 200);
  assert.deepEqual(Array.from(response.body.titles), ["Seven", "Eight", "Nine"]);
  assert.deepEqual(r.models, Array(4).fill("google/gemini-3-pro"));
  const [draft, draftRetry, editor, editorRetry] = r.modelInputs;
  assert.equal(JSON.parse(draft.system_instruction.match(/JSON syntax example[^\n]*: (\{[^\n]+\})/)[1]).titles.length, 9);
  assert.equal(draftRetry.prompt, draft.prompt);
  assert.equal(editorRetry.prompt, editor.prompt);
  for (const [index, input] of r.modelInputs.entries()) {
    assert.equal(input.thinking_level, "low");
    assert.equal(input.max_output_tokens, 8192);
    assert.equal(input.system_instruction.includes("previous response failed JSON validation"), index % 2 === 1);
  }
  assert.deepEqual(r.charges, [{ tool: "chapters", cost: 1 }]);
});

test("full Viral generation retries only the editor on malformed JSON and uses its selection", async () => {
  const r = route("chapters", {
    outputForCall: (_input, call) => {
      if (call === 2) return ['{"reviews":[{"candidate_id":1} {"candidate_id":2}]}'];
    },
  });
  const response = await r.call({ target: "all", style: "viral" });
  assert.equal(response.status, 200);
  assert.equal(r.modelCalls(), 3);
  const [draft, editor, retry] = r.modelInputs;
  const example = JSON.parse(draft.system_instruction.match(/JSON syntax example[^\n]*: (\{[^\n]+\})/)[1]);
  assert.deepEqual(Object.keys(example), ["titles", "sections", "description", "tags"]);
  assert.equal(example.titles.length, 9);
  assert.equal(retry.prompt, editor.prompt);
  assert.match(retry.system_instruction, /previous response failed JSON validation/);
  for (const input of [draft, editor, retry]) {
    assert.equal(input.thinking_level, "low");
    assert.equal(input.max_output_tokens, 8192);
  }
  assert.deepEqual(Array.from(response.body.titles), ["Seven", "Eight", "Nine"]);
  assert.deepEqual(r.charges, [{ tool: "chapters", cost: 2 }]);
});

test("two invalid Viral edits preserve the full draft and the free captions follow-up", async () => {
  const r = route("chapters", {
    receipt: true, left: 0,
    outputForCall: (_input, call) => {
      if (call === 2) return ['{"reviews":'];
      if (call === 3) return ['{"final_titles":[]}'];
    },
  });
  const response = await r.call({ target: "all", style: "viral", chaptersReceipt: "receipt" });
  assert.equal(response.status, 200);
  assert.equal(r.modelCalls(), 3);
  assert.deepEqual(Array.from(response.body.titles), ["One", "Two", "Three"]);
  assert.equal(response.body.sections.length, 1);
  assert.equal(response.body.sections[0].topic, "Intro");
  assert.equal(response.body.sections[0].time, 0);
  assert.equal(response.body.description, "Description");
  assert.deepEqual(Array.from(response.body.tags), ["audio"]);
  assert.equal(response.body.cost, 0);
  assert.deepEqual(r.charges, [{ tool: "chapters", cost: 0 }]);
});

test("cancelling the Viral editor retry never commits the fallback or charges credits", async () => {
  const controller = new AbortController();
  const r = route("chapters", {
    outputForCall: (_input, call) => {
      if (call === 3) controller.abort();
      if (call > 1) return ["invalid"];
    },
  });
  const response = await r.call({ target: "all", style: "viral" }, controller.signal);
  assert.equal(r.modelCalls(), 3);
  assert.notEqual(response.status, 200);
  assert.deepEqual(r.charges, []);
});

test("regenerating Viral titles with two invalid editor responses fails without charging", async () => {
  const r = route("chapters", { outputForCall: (_input, call) => call > 1 ? ['{"final_titles":[]}'] : undefined });
  const response = await r.call({ target: "titles" });

  assert.equal(response.status, 502);
  assert.equal(response.body.code, "CHAPTERS_EDITOR_PARSE_FAILED");
  assert.equal(r.modelCalls(), 3);
  assert.deepEqual(r.charges, []);
});

test("a retired Chapters provider model returns unavailable without retrying or charging", async () => {
  const providerError = Object.assign(new Error("Model unavailable"), { response: { status: 410 } });
  const r = route("chapters", { providerError });
  const response = await r.call();
  assert.equal(response.status, 503);
  assert.equal(response.body.code, "CHAPTERS_REPLICATE_FAILED");
  assert.equal(r.modelCalls(), 1);
  assert.deepEqual(r.charges, []);
});

for (const tool of ["captions", "chapters"]) {
  test(`${tool} preflight rejects a one-credit balance for audio over five minutes`, async () => {
    const r = route(tool, { left: 1 });
    const response = await r.call();
    assert.equal(response.status, 402);
    assert.equal(response.body.cost, 2);
    assert.equal(r.modelCalls(), 0);
    assert.deepEqual(r.charges, []);
  });

  test(`${tool} returns and consumes the same five-minute cost`, async () => {
    const r = route(tool);
    const response = await r.call();
    assert.equal(response.status, 200);
    assert.equal(response.body.cost, 2);
    assert.deepEqual(r.charges, [{ tool, cost: 2 }]);
  });
}

test("captions use model duration when it exceeds the client estimate", async () => {
  const r = route("captions", { seconds: 300, modelSeconds: 601 });
  const response = await r.call();
  assert.equal(response.status, 200);
  assert.equal(response.body.cost, 3);
  assert.deepEqual(r.charges, [{ tool: "captions", cost: 3 }]);
});

test("captions highlights add one generation to the new audio cost", async () => {
  const r = route("captions", { highlights: true });
  const response = await r.call();
  assert.equal(response.status, 200);
  assert.equal(response.body.cost, 3);
  assert.deepEqual(r.charges, [{ tool: "captions", cost: 3 }]);
});

test("a valid captions receipt still avoids charging again for chapters", async () => {
  const r = route("chapters", { receipt: true, left: 0 });
  const response = await r.call({ chaptersReceipt: "receipt" });
  assert.equal(response.status, 200);
  assert.equal(response.body.cost, 0);
  assert.deepEqual(r.charges, [{ tool: "chapters", cost: 0 }]);
});

test("Captions and Chapters share a workflow ID only within the same account", async () => {
  for (const [cepClient, account] of [[undefined, "default"], ["spunkram-cep", "spunkram"], ["gal-cep", "toolkit"]]) {
    const captions = route("captions", { cepClient });
    const result = await captions.call();
    assert.equal(result.status, 200);
    const token = result.body.chaptersReceipt;
    const receipt = JSON.parse(token);
    assert.equal(receipt.usageAccount, account);
    assert.match(receipt.usageRunId, /^workflow-captions-/);
    assert.deepEqual(captions.usageRuns, [["captions", receipt.usageRunId]]);

    const chapters = route("chapters", { cepClient, receipt });
    assert.equal((await chapters.call({ chaptersReceipt: token })).status, 200);
    assert.deepEqual(chapters.usageRuns, [["chapters", receipt.usageRunId]]);

    const otherAccount = route("chapters", { cepClient, receipt: { ...receipt, usageAccount: "odinpro" } });
    assert.equal((await otherAccount.call({ chaptersReceipt: token })).status, 200);
    assert.deepEqual(otherAccount.usageRuns, [["chapters", undefined]]);

    const standalone = route("chapters", { cepClient });
    assert.equal((await standalone.call({ chaptersReceipt: token })).status, 200);
    assert.deepEqual(standalone.usageRuns, [["chapters", undefined]]);
  }
});
