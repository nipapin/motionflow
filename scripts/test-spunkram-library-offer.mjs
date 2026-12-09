import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const discountId = "dsc_01m9bads101a6wv8vja360seag";
const yearly = "pri_01m6k4t971k0zyc38j15grh0tw";
const source = { account: "default", environment: "production" };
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

test("personal offer includes paid purchases and admin grants for either Library pack", async () => {
  let owns = true;
  const lookups = [];
  const { getSpunkramLibraryOffer } = load("lib/spunkram-library-offer.ts", {
    "@/lib/db": { getPool: () => ({ async execute(sql, params) {
      assert.match(sql, /item_id IN \(414, 1138\)/);
      assert.match(sql, /status = 1\s+AND \(`system` = 'admin' OR \(sold_price > 0/);
      assert.match(sql, /`system` NOT IN \('campaign', 'gift', 'paddle_sandbox'\)/);
      assert.doesNotMatch(sql, /created_at|UNIX_TIMESTAMP/);
      assert.deepEqual(Array.from(params), [17]);
      return [owns ? [{}] : []];
    } }) },
    "@/lib/paddle-api": { async getCheckoutDiscount(id) { lookups.push(id); return discount; } },
  });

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
  });

  for (const change of [
    { recur: true }, { enabled_for_checkout: true }, { restrict_to: null },
    { restrict_to: [yearly, "pri_other"] }, { expires_at: "2020-01-01T00:00:00Z" },
    { usage_limit: 1, times_used: 1 }, { amount: "39" },
  ]) {
    current = { ...discount, ...change };
    assert.equal(await getSpunkramLibraryOffer(17, source, yearly), null);
  }
});

const initialAttempt = "fc4c48e2-575a-4606-93f8-65c9e56697e7";
const retryAttempt = "f0c7fea5-ba9d-45fb-93e4-dff9f27b0be9";

function checkoutFixture({ eligible = true, transactionStatus = "ready" } = {}) {
  const created = [];
  const cancelled = [];
  let intent;
  const connection = {
    query: async () => [[{ acquired: 1 }]],
    execute: async (sql, parameters) => {
      if (sql.startsWith("SELECT attempt_id")) return [intent ? [intent] : []];
      if (sql.startsWith("INSERT INTO spunkram_checkout_intents")) {
        const [, , attempt_id, transaction_id, price_id] = parameters;
        intent = { attempt_id, transaction_id, price_id, expired: 0 };
      } else if (sql.startsWith("UPDATE spunkram_checkout_intents")) {
        intent.attempt_id = parameters[0];
      } else if (sql.startsWith("DELETE FROM spunkram_checkout_intents")) {
        intent = undefined;
      } else {
        assert.fail("Unexpected checkout query: " + sql);
      }
      return [{}];
    },
    release() {},
  };
  const { POST, DELETE } = load("app/(main)/api/spunkram/subscription-checkout/route.ts", {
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
    "@/lib/paddle-api": {
      createCheckoutTransaction: async (price, _data, _account, offer) => {
        created.push({ price, offer });
        return { id: `txn_fixture_${created.length}`, discount_id: offer };
      },
      getTransaction: async () => ({ status: transactionStatus, discount_id: created.at(-1).offer }),
      cancelCheckoutTransaction: async (id) => {
        cancelled.push(id);
        return { status: "canceled" };
      },
    },
    "@/lib/spunkram-paddle-credentials": { isSpunkramCheckoutEnabled: async () => true, spunkramLocalSandbox: false },
    "@/lib/spunkram-paddle-config": { SPUNKRAM_AUTHOR_ID: 1691, spunkramPricesForEnvironment: () => ({
      ai_toolkit: { yearly, monthly: "pri_ai_monthly" }, library: { yearly: "pri_editor_yearly" },
    }) },
  });
  return {
    created,
    cancelled,
    checkout: (fields) => POST({ json: async () => ({
      attemptId: initialAttempt, tier: "ai_toolkit", billing: "yearly", ...fields,
    }) }),
    close: (attemptId) => DELETE({ json: async () => ({ attemptId }) }),
  };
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
  await otherPlans.close(initialAttempt);
  await otherPlans.checkout({ tier: "library" });
  assert.deepEqual(otherPlans.created, [
    { price: "pri_ai_monthly", offer: undefined }, { price: "pri_editor_yearly", offer: undefined },
  ]);
});

test("returning to the annual Editor AI checkout reuses the discounted transaction", async () => {
  const owner = checkoutFixture();
  const first = await owner.checkout({ expectLibraryOffer: true });
  const blocked = await owner.checkout({ attemptId: retryAttempt, tier: "library" });
  assert.equal(blocked.body.error, "checkout_pending");

  const retry = await owner.checkout({ attemptId: retryAttempt, expectLibraryOffer: true });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.transactionId, first.body.transactionId);
  assert.equal(retry.body.libraryOfferApplied, true);
  assert.deepEqual(owner.created, [{ price: yearly, offer: discountId }]);

  assert.equal((await owner.close(initialAttempt)).status, 200);
  assert.deepEqual(owner.cancelled, []);
  assert.equal((await owner.close(retryAttempt)).status, 200);
  assert.deepEqual(owner.cancelled, [first.body.transactionId]);
});

test("retrying a paid checkout waits for the subscription instead of creating another transaction", async () => {
  const owner = checkoutFixture({ transactionStatus: "paid" });
  await owner.checkout({});
  const retry = await owner.checkout({ attemptId: retryAttempt });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error, "checkout_pending");
  assert.equal(owner.created.length, 1);
  assert.deepEqual(owner.cancelled, []);
});
