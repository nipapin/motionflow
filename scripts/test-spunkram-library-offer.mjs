import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const discountId = "dsc_01m9bads101a6wv8vja360seag";
const yearly = "pri_01m6k4t971k0zyc38j15grh0tw";
const source = { account: "default", environment: "production" };
const cutoff = "2026-12-09T00:00:00Z";
const discount = {
  status: "active", type: "percentage", amount: "40", recur: false, enabled_for_checkout: false,
  restrict_to: [yearly], expires_at: null, usage_limit: null, times_used: 0,
};

function load(path, mocks, env = {}) {
  const exports = {};
  compileTestFixture(new URL(`../${path}`, import.meta.url), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).runIsolated({
    exports, console, process: { env },
    require(name) {
      if (name === "server-only") return {};
      assert.ok(Object.hasOwn(mocks, name), `Unmocked dependency: ${name}`);
      return mocks[name];
    },
  });
  return exports;
}

test("personal offer uses paid historical purchases of exactly the two Library packs", async () => {
  let owns = true;
  const lookups = [];
  const { getSpunkramLibraryOffer } = load("lib/spunkram-library-offer.ts", {
    "@/lib/db": { getPool: () => ({ async execute(sql, params) {
      assert.match(sql, /item_id IN \(414, 1138\)/);
      assert.match(sql, /status = 1\s+AND sold_price > 0/);
      assert.match(sql, /UNIX_TIMESTAMP\(created_at\) < \?/);
      assert.deepEqual(Array.from(params), [17, Date.parse(cutoff) / 1000]);
      return [owns ? [{}] : []];
    } }) },
    "@/lib/paddle-api": { async getCheckoutDiscount(id) { lookups.push(id); return discount; } },
  }, { SPUNKRAM_LIBRARY_OFFER_CUTOFF_UTC: cutoff });

  const offer = await getSpunkramLibraryOffer(17, source, yearly);
  assert.equal(offer.id, discountId);
  assert.equal(offer.percent, 40);
  owns = false;
  assert.equal(await getSpunkramLibraryOffer(17, source, yearly), null);
  assert.equal(await getSpunkramLibraryOffer(17, { ...source, environment: "sandbox" }, yearly), null);
  assert.deepEqual(lookups, [discountId]);
});

test("offer rejects Paddle settings that permit renewal, manual redemption or other prices", async () => {
  let current;
  const { getSpunkramLibraryOffer } = load("lib/spunkram-library-offer.ts", {
    "@/lib/db": { getPool: () => ({ execute: async () => [[{}]] }) },
    "@/lib/paddle-api": { getCheckoutDiscount: async () => current },
  }, { SPUNKRAM_LIBRARY_OFFER_CUTOFF_UTC: cutoff });

  for (const change of [
    { recur: true }, { enabled_for_checkout: true }, { restrict_to: null },
    { restrict_to: [yearly, "pri_other"] }, { expires_at: "2020-01-01T00:00:00Z" },
    { usage_limit: 1, times_used: 1 }, { amount: "39" },
  ]) {
    current = { ...discount, ...change };
    assert.equal(await getSpunkramLibraryOffer(17, source, yearly), null);
  }
});

function checkoutFixture({ eligible = true } = {}) {
  const created = [];
  const connection = {
    query: async () => [[{ acquired: 1 }]],
    execute: async () => [[]],
    release() {},
  };
  const { POST } = load("app/(main)/api/spunkram/subscription-checkout/route.ts", {
    "next/server": { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    "@/lib/auth/get-session-user": { getSessionUser: async () => ({ id: 17 }) },
    "@/lib/cep-entitlements": { getActiveAuthorSubscription: async () => ({ active: false }) },
    "@/lib/db": { getPool: () => ({ getConnection: async () => connection }) },
    "@/lib/spunkram-library-offer": {
      getSpunkramLibraryOffer: async (id, account, price) => {
        assert.equal(id, 17);
        assert.equal(account, source);
        assert.equal(price, yearly);
        return eligible ? { id: discountId, percent: 40 } : null;
      },
    },
    "@/lib/paddle-actual": { isSpunkramSandboxBuyer: () => false, spunkramSourceForBuyer: () => source },
    "@/lib/paddle-api": { createCheckoutTransaction: async (price, _data, _account, offer) => {
      created.push({ price, offer });
      return { id: "txn_fixture", discount_id: offer };
    } },
    "@/lib/spunkram-paddle-credentials": { isSpunkramCheckoutEnabled: async () => true, spunkramLocalSandbox: false },
    "@/lib/spunkram-paddle-config": { SPUNKRAM_AUTHOR_ID: 1691, spunkramPricesForEnvironment: () => ({
      ai_toolkit: { yearly, monthly: "pri_ai_monthly" }, library: { yearly: "pri_editor_yearly" },
    }) },
  });
  return { created, checkout: (fields) => POST({ json: async () => ({
    attemptId: "fc4c48e2-575a-4606-93f8-65c9e56697e7", tier: "ai_toolkit", billing: "yearly", ...fields,
  }) }) };
}

test("annual Editor AI checkout applies the offer on the server without trusting the client", async () => {
  const owner = checkoutFixture();
  assert.equal((await owner.checkout({})).body.libraryOfferApplied, true);
  assert.deepEqual(owner.created, [{ price: yearly, offer: discountId }]);

  const regular = checkoutFixture({ eligible: false });
  const stale = await regular.checkout({ expectLibraryOffer: true, discountId });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "library_offer_unavailable");
  assert.equal(regular.created.length, 0);
  assert.equal((await regular.checkout({ discountId })).body.libraryOfferApplied, false);
  assert.deepEqual(regular.created, [{ price: yearly, offer: undefined }]);

  const otherPlans = checkoutFixture();
  await otherPlans.checkout({ billing: "monthly" });
  await otherPlans.checkout({ tier: "library" });
  assert.deepEqual(otherPlans.created, [
    { price: "pri_ai_monthly", offer: undefined }, { price: "pri_editor_yearly", offer: undefined },
  ]);
});
