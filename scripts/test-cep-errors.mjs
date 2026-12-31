import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(file, deps = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../" + file, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const result = {};
  new Function("exports", "require", outputText)(result, (name) =>
    name === "server-only" ? {} : (deps[name] ?? require(name)),
  );
  return result;
}
const shared = load("lib/cep-errors-shared.ts");
const classifier = load("lib/cep-error-classifier.ts");
const { groupReports, copyPayload } = shared;
const row = {
  id: 9,
  user_id: 815777,
  client: "spunkram-cep",
  action: "captions.place",
  error: "Premiere did not add Motionflow Caption to the adjustment layer.",
  time: "2026-12-11T00:01:00Z",
};
const event = (changes = {}) => classifier.toReport({ ...row, ...changes });

test("code precedence, nested fields and null placeholders", () => {
  for (const key of ["error_code", "code", "api_code", "reason"]) {
    assert.equal(event({ extra: JSON.stringify({ [key]: "err_a" }) }).code, "ERR_A");
    assert.equal(event({ error_code: "ERR_B", extra: { [key]: "ERR_A" } }).code, "ERR_B");
  }
  assert.equal(event({ extra: { error_code: "null" }, error: "ENOSPC: no space" }).code, "ENOSPC");
  assert.equal(event({ error: "HTTP 502" }).code, "HTTP_502");
  assert.equal(
    event({ error: "undefined is not an object", action: "captions.write" }).code,
    "CAPTION_WRITE_UNDEFINED",
  );
  assert.notEqual(event({ error: "foo" }).code, event({ error: "bar" }).code);
  assert.notEqual(event({ error: "foo" }).code, event({ error: "foo", action: "pack.download" }).code);
});

test("legacy messages group across versions and actions with distinct accounts", () => {
  const [g] = groupReports(
    [
      event(),
      event({
        id: 10,
        extension_version: "1.0.29",
        action: "captions.transcribe",
        error: "Premiere did not confirm Motionflow Caption on the adjustment layer within 2 seconds.",
      }),
      event({ id: 11, user_id: 888 }),
    ],
    [],
  );
  assert.deepEqual(
    [g.code, g.accounts, g.reports.length, g.status, g.pending],
    ["CAPTION_EFFECT_MISSING", 2, 3, "new", 3],
  );
  assert.equal(
    event({ error: 'Could not find sequence "Zoom" after importing the project.' }).code,
    event({ error: 'Could not find sequence "Spin" after importing the project.' }).code,
  );
});

test("late event reopens a fixed group by ingestion ID and only new rows are copied", () => {
  const old = event(),
    newer = event({ id: 10, time: "2026-12-10T00:00:00Z" });
  const review = { code: old.code, throughId: 9, status: "fixed", revision: 1, note: "private note" };
  const [g] = groupReports([old, newer], [review]);
  assert.deepEqual([g.pending, g.status, g.throughId, g.last], [1, "reopened", 10, old.time]);
  const text = copyPayload([g], true);
  assert.doesNotMatch(text, /815777|private note/);
  assert.deepEqual(
    JSON.parse(text)[0].reports.map((r) => r.id),
    [10],
  );
  assert.equal(JSON.parse(copyPayload([g], false))[0].count, 2);
  assert.equal(JSON.parse(copyPayload(groupReports([old], [review]), true)).length, 0);
});

test("only diagnostic extras and bundle coordinates survive redaction", () => {
  const r = event({
    error: "Read user@example.org https://example.org/path?key=secret C:/Users/secret",
    stack: "at file:///Users/secret/main-hash.cjs:12:8",
    extra: { token: "secret", item: "Zoom", sourcePath: "secret", timeout_ms: 10000 },
  });
  assert.doesNotMatch(JSON.stringify(r), /secret|example.org/);
  assert.deepEqual(r.context, { item: "Zoom", timeout_ms: 10000 });
  assert.equal(r.stack, "main-hash.cjs:12:8");
});

test("guard reads, validate dates and require same-origin admin review", async () => {
  let admin = false,
    since,
    saved;
  const api = load("app/(main)/api/admin/cep-errors/route.ts", {
    "@/lib/affiliate/admin": { isAffiliateAdmin: () => admin },
    "@/lib/auth/get-session-user": { getSessionUser: async () => ({}) },
    "@/lib/cep-errors-shared": shared,
    "@/lib/cep-error-reviews": {
      readBatch: async (start) => {
        since = start;
        return [];
      },
      saveReview: async (review) => {
        saved = review;
        return review.revision === 0;
      },
    },
  });
  const { NextRequest } = require("next/server");
  const url = "https://motionflow.pro/api/admin/cep-errors";
  const get = (query = "") => api.GET(new NextRequest(url + query));
  const post = (body, origin = "https://motionflow.pro") =>
    api.POST(new NextRequest(url, { method: "POST", headers: { origin }, body: JSON.stringify(body) }));
  const review = { status: "bug", code: "ENOSPC", throughId: 9, revision: 0, note: "test" };
  assert.equal((await get()).status, 403);
  assert.equal((await post(review)).status, 403);
  admin = true;
  assert.equal((await get("?from=2026-02-31")).status, 400);
  assert.equal((await get("?before=-1")).status, 400);
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(since, "2026-12-10 22:00:00");
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await post(review, "https://other.invalid")).status, 403);
  assert.equal((await post({ ...review, status: "__proto__" })).status, 400);
  assert.equal(saved, undefined);
  assert.equal((await post(review)).status, 200);
  assert.equal((await post({ ...review, revision: 1 })).status, 409);
});

test("reviews validate the last report and do not overwrite concurrent updates", async () => {
  const statements = [];
  const pool = {
    query: async () => [[]],
    execute: async (sql, params) => {
      if (sql.startsWith("SELECT")) return [[row]];
      statements.push({ sql, params });
      return [{ affectedRows: 0 }];
    },
  };
  const store = load("lib/cep-error-reviews.ts", {
    "@/lib/db": { getPool: () => pool },
    "@/lib/cep-error-reports": { ensureSchema: async () => {} },
    "@/lib/cep-error-classifier": classifier,
  });
  const review = { code: event().code, throughId: 9, status: "fixed", note: "done", revision: 0 };
  assert.equal(await store.saveReview({ ...review, code: "WRONG" }), false);
  assert.equal(statements.length, 0);
  assert.equal(await store.saveReview(review), true);
  assert.equal(await store.saveReview({ ...review, revision: 1 }), false);
  assert.match(statements[1].sql, /GREATEST.*revision=\?/s);
});

function supportFixture() {
  const { NextRequest } = require("next/server");
  const saved = [], sent = [], keys = new Map();
  const state = { now: 0, success: true, offline: false };
  const redis = {
    async set(key, owner, ex, ttl, nx) {
      if (state.offline) throw new Error("offline");
      if (keys.get(key)?.until > state.now) return null;
      keys.set(key, { owner, until: state.now + ttl, ex, nx });
      return "OK";
    },
    async eval(script, count, key, owner, ttl) {
      if (keys.get(key)?.owner === owner) keys.get(key).until = state.now + ttl;
    },
  };
  const alerts = load("lib/cep-error-alerts.ts", { "@/lib/redis": { getRedis: () => redis } });
  const { POST } = load("app/(main)/api/cep/support/report/route.ts", {
    "@/lib/author-subscription-label": {},
    "@/lib/caption-errors": { NO_SPEECH_CODE: "NO_SPEECH" },
    "@/lib/cep-auth": { resolveCepBearerUser: async token => token ? JSON.parse(token) : null },
    "@/lib/cep-client-registry": { getCepClientConfig: client => ({ client, authorId: 1 }) },
    "@/lib/cep-entitlements": { getActiveAuthorSubscriptionRow: async () => null },
    "@/lib/cep-error-reports": { insertCepErrorReport: async report => saved.push(report) },
    "@/lib/cep-error-classifier": classifier,
    "@/lib/cep-error-alerts": alerts,
    "@/lib/purchases": { getPurchasesForUser: async () => [] },
    "@/lib/spunkram-paddle-config": {},
    "@/lib/subscriptions": {},
    "@/lib/telegram": { sendTelegramSupportReport: async text => { sent.push(text); return { ok: state.success }; } },
  });
  async function report(changes = {}, id = 1) {
    const body = {
      client: row.client, action: "pack.apply_full_project", extension_version: "1.0.29",
      error: 'Could not find sequence "Spin" after importing the project.',
      os: "Windows", host: { appId: "PPRO", appVersion: "26" }, occurred_at: row.time, ...changes,
    };
    const headers = id ? { authorization: JSON.stringify({ id, client: body.client, email: "fixture@example.invalid" }) } : {};
    const response = await POST(new NextRequest("https://example.invalid/api/cep/support/report", {
      method: "POST", headers, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 202);
    return response.json();
  }
  return { saved, sent, keys, state, report };
}

test("only eligible Premiere errors store the private retry ID, even when Telegram is suppressed", async () => {
  const f = supportFixture();
  const retry_id = "bc".repeat(16);
  const error = { retry_id, client: "gal-cep", error_code: "BRIDGE_MISSING",
    extra: { retry_success_at: "forged", retry_id: "forged", stage: "bridge_preflight" } };
  await f.report(error);
  assert.equal((await f.report(error)).reason, "duplicate_alert");
  await f.report({ retry_id, error_code: "PASTE_UNCONFIRMED" });
  await f.report({ retry_id, error_code: "HOST_SCRIPT_FAILED", extra: { stage: "paste" } });
  for (const r of f.saved) {
    assert.equal(r.extra.retry_id, retry_id);
    assert.equal(r.extra.retry_success_at, undefined);
  }
  for (const change of [{ retry_id: "bad" }, { action: "pack.apply_item" }, { client: "odin-cep" },
    { host: { appId: "AEFT", appVersion: "26" } }, { error_code: "SEQUENCE_NOT_FOUND" }]) {
    await f.report({ ...error, ...change });
    assert.equal(f.saved.at(-1).extra.retry_id, undefined);
  }
  assert.doesNotMatch(f.sent.join(""), /retry_|forged|bcbcbcbc/);
});

test("apply recovery updates only matching rows once, with no error insert or alert", async () => {
  const { NextRequest } = require("next/server");
  const calls = [];
  const pool = {
    query: async () => {},
    execute: async (sql, params) => {
      calls.push({ sql, params });
      return [{ affectedRows: calls.length === 1 ? 2 : 0 }];
    },
  };
  const reports = load("lib/cep-error-reports.ts", { "@/lib/db": { getPool: () => pool } });
  const { POST } = load("app/(main)/api/cep/support/apply-recovery/route.ts", {
    "@/lib/cep-auth": { resolveCepBearerUser: async client => client ? { id: 8, deviceId: 7, client } : null },
    "@/lib/cep-error-reports": reports,
  });
  const body = { retry_id: "a".repeat(32), elapsed_ms: 4200, failures: 3, extension_version: "0.10.34" };
  const post = (changes = {}, client = "gal-cep") => POST(new NextRequest("https://example.invalid/", {
    method: "POST", headers: client ? { authorization: client } : {},
    body: JSON.stringify({ ...body, user_id: 44, device_id: 123, ...changes }),
  }));
  for (const client of [null, "odin-cep"]) assert.equal((await post({}, client)).status, 401);
  for (const change of [{ retry_id: "a" }, { elapsed_ms: -1 }, { elapsed_ms: 86_400_001 },
    { failures: 0 }, { extension_version: "wrong" }]) assert.equal((await post(change)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await (await post()).json()).recorded, true);
  assert.equal((await (await post()).json()).recorded, false);
  assert.equal(calls.length, 2);
  for (const { sql, params } of calls) {
    assert.match(sql, /^UPDATE .*cep_error_reports.*JSON_SET/s);
    assert.match(sql, /user_id = \? AND device_id = \? AND client = \?/);
    assert.match(sql, /host_app_id = 'PPRO'.*pack\.apply_full_project.*INTERVAL 1 DAY.*retry_id.*retry_success_at'\) IS NULL/s);
    assert.deepEqual(params, [4200, 3, "0.10.34", 8, 7, "gal-cep", body.retry_id]);
  }
});

test("parallel reports persist separately but share an hourly alert across accounts, versions and items", async () => {
  const f = supportFixture();
  const replies = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    f.report({ extension_version: "1.0." + i, error: 'Could not find sequence "' + i + '" after importing the project.' }, i + 1)));
  assert.equal(f.saved.length, 10);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /SEQUENCE_NOT_FOUND/);
  assert.equal(replies.filter(r => r.persisted && r.reason === "duplicate_alert").length, 9);
  assert.deepEqual([...f.keys.values()].map(v => [v.ex, v.nx, v.until]), [["EX", "NX", 3600]]);
  f.state.now = 3599;
  assert.equal((await f.report({ extra: { error_code: "SEQUENCE_NOT_FOUND" } })).delivered, false);
  f.state.now = 3600;
  assert.equal((await f.report()).delivered, true);
});

test("distinct clients, codes and hosts still alert, and anonymous traffic cannot silence authenticated reports", async () => {
  const f = supportFixture();
  assert.equal((await f.report({}, null)).persisted, false);
  assert.equal((await f.report({}, null)).reason, "duplicate_alert");
  for (const change of [{}, { client: "gal-cep" }, { error_code: "LIBRARY_IO" }, { host: { appId: "AEFT", appVersion: "26" } }])
    assert.equal((await f.report(change)).delivered, true);
  assert.equal((await f.report({ severity: "warning" })).reason, "severity_filtered");
  assert.equal(f.saved.length, 4);
  assert.equal(f.sent.length, 5);
});

for (const offline of [false, true]) test("failed sends can retry and successful repeats stay quiet, Redis offline=" + offline, async () => {
  const f = supportFixture();
  f.state.offline = offline;
  f.state.success = false;
  assert.equal((await f.report()).delivered, false);
  f.state.success = true;
  assert.equal((await f.report()).delivered, true);
  assert.equal((await f.report()).reason, "duplicate_alert");
  assert.equal(f.saved.length, 3);
  assert.equal(f.sent.length, 2);
});

test("legacy background events never reach storage, cooldowns or Telegram", async () => {
  const f = supportFixture();
  const failure = { error: "Could not check the Adobe host. Close any open Adobe dialog and click Try again." };
  for (const action of ["plugins.check", "host.startup", "auth.refresh_profile", "auth.refresh_market",
    "gal.effects.catalog", "uncaught", "unhandledrejection", "pack.auto_retry", "other.check"]) {
    assert.equal((await f.report({ ...failure, action })).reason, "background_action");
  }
  await f.report({ action: "pack.install", extra: { sourcePath: "temp.zip" } });
  assert.deepEqual([f.saved.length, f.sent.length, f.keys.size], [0, 0, 0]);
  assert.equal((await f.report({ ...failure, action: "pack.apply_item" })).delivered, true);
  assert.equal((await f.report({ action: "pack.install", error: "ENOSPC" })).delivered, true);
  assert.equal(f.saved.length, 2);
});

test("Adobe action filtering keeps the existing behavior for other clients", async () => {
  const f = supportFixture();
  for (const client of ["spunkram-cep", "gal-cep", "odin-cep"]) {
    assert.equal((await f.report({ client, action: "host.startup" })).persisted, false);
    assert.equal((await f.report({ client, action: "footage.download", error: "ENOTFOUND" })).delivered, true);
  }
  assert.equal((await f.report({ client: "motionflow-davinci", action: "uncaught" })).delivered, true);
});
