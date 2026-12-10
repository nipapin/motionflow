import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import mysql from "mysql2/promise";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const require = createRequire(import.meta.url);
const compilerOptions = {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
};
const endpoint = "@/app/(main)/api/admin/users/[id]/purchases/transfer/route";

function fixture(mocks) {
  const cache = new Map();
  function load(name) {
    if (name === "server-only") return {};
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (!name.startsWith("@/")) return require(name);
    if (cache.has(name)) return cache.get(name).exports;
    const module = { exports: {} };
    cache.set(name, module);
    compileTestFixture(new URL(`../${name.slice(2)}.ts`, import.meta.url), { compilerOptions })
      .runModule({ require: load, module, exports: module.exports });
    return module.exports;
  }
  return load;
}

function request(route, body, id = "11", contentType = "application/json") {
  return route.POST(new Request("http://localhost", {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
}

test("the transfer endpoint requires an admin, valid IDs and a reviewed selection", async () => {
  let session = null;
  const route = fixture({
    "@/lib/auth/get-session-user": { getSessionUser: async () => session },
    "@/lib/affiliate/admin": { isAffiliateAdmin: (user) => user.id === 99 },
    "@/lib/db": { getPool() { assert.fail("Invalid or unauthorized request accessed the database"); } },
  })(endpoint);
  const selection = { action: "preview", targetUserId: 22, purchaseId: null };
  assert.equal((await request(route, selection)).status, 403);
  session = { id: 33 };
  assert.equal((await request(route, selection)).status, 403);
  session = { id: 99 };
  assert.equal((await request(route, selection, "1e2")).status, 400);
  assert.equal((await request(route, selection, "11", "text/plain")).status, 415);
  assert.equal((await request(route, { ...selection, targetUserId: "22" })).status, 400);
  assert.equal((await request(route, { ...selection, purchaseId: undefined })).status, 400);
  assert.equal((await request(route, { ...selection, action: "transfer" })).status, 400);
});

const port = Number(process.env.PURCHASE_TRANSFER_TEST_PORT);

test("SQL: transfer one or all purchases, record both accounts and preserve payment identity", { skip: !port }, async () => {
  // This connects only to a disposable database server running locally.
  const options = { host: "127.0.0.1", port, user: "root", password: process.env.PURCHASE_TRANSFER_TEST_PASSWORD };
  const admin = await mysql.createConnection(options);
  const schema = `codex_purchase_transfer_test_${process.pid}`;
  let pool;
  try {
    await admin.query(`CREATE DATABASE \`${schema}\``);
    pool = mysql.createPool({ ...options, database: schema, connectionLimit: 4 });
    await pool.query("CREATE TABLE users (id BIGINT UNSIGNED PRIMARY KEY, name VARCHAR(50), email VARCHAR(100), extra_tax FLOAT, balance FLOAT DEFAULT 0) ENGINE=InnoDB");
    await pool.query("CREATE TABLE marketplace_items (id INT PRIMARY KEY, author_id BIGINT UNSIGNED, team TEXT) ENGINE=InnoDB");
    await pool.query(`CREATE TABLE sold_items (
      id BIGINT UNSIGNED PRIMARY KEY, buyer_id INT NOT NULL, item_id INT NOT NULL, author_id INT,
      status TINYINT NOT NULL, system VARCHAR(40), payment_id VARCHAR(100), purchase_code VARCHAR(32),
      author_earn FLOAT, co_author_id INT, ref_author_id INT, co_earn FLOAT, ref_earn FLOAT,
      co_ref_earn FLOAT, sold_summary FLOAT, system_tax FLOAT, platform_earn FLOAT, updated_at DATETIME
    ) ENGINE=InnoDB`);
    await pool.query(`CREATE TABLE user_account_audit (
      id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT, user_id BIGINT UNSIGNED, actor_user_id BIGINT UNSIGNED,
      source VARCHAR(64), action VARCHAR(16), changes JSON, created_at DATETIME(3)
    ) ENGINE=InnoDB`);
    await pool.query("INSERT INTO users (id,name,email,balance) VALUES (11,'Old','old@example.test',0),(22,'New','new@example.test',0),(33,'Other','other@example.test',0),(60,'Author','author@example.test',10)");
    await pool.query("INSERT INTO marketplace_items (id,author_id) VALUES (1,60)");
    await pool.query(`INSERT INTO sold_items (id,buyer_id,item_id,author_id,status,system,payment_id,purchase_code,author_earn,system_tax)
      VALUES (101,11,1,60,1,'paddle','txn_example-txnitm_one','original-code',5,1),
             (102,11,2,60,0,'admin','revoked','revoked-code',0,0),
             (103,33,1,60,1,'admin','other','other-code',0,0)`);

    const load = fixture({
      "@/lib/auth/get-session-user": { getSessionUser: async () => ({ id: 99 }) },
      "@/lib/affiliate/admin": { isAffiliateAdmin: () => true },
      "@/lib/db": { getPool: () => pool },
    });
    const route = load(endpoint);
    const review = async (targetUserId, purchaseId) => {
      const response = await request(route, { action: "preview", targetUserId, purchaseId });
      assert.equal(response.status, 200);
      return (await response.json()).preview;
    };
    const apply = (preview) => request(route, {
      action: "transfer", targetUserId: preview.target.id, purchaseId: preview.purchaseId, snapshot: preview.snapshot,
    });

    assert.equal((await request(route, { action: "preview", targetUserId: 11, purchaseId: null })).status, 400);
    for (const [targetUserId, purchaseId] of [[999, 101], [22, 103]]) {
      assert.equal((await request(route, { action: "preview", targetUserId, purchaseId })).status, 404);
    }

    const single = await review(22, 101);
    assert.equal(single.target.email, "new@example.test");
    assert.deepEqual(await (await apply(single)).json(), { transferred: 1 });
    assert.equal((await apply(single)).status, 404);
    const [[moved]] = await pool.query("SELECT buyer_id, payment_id, purchase_code, author_earn FROM sold_items WHERE id=101");
    assert.deepEqual(moved, { buyer_id: 22, payment_id: "txn_example-txnitm_one", purchase_code: "original-code", author_earn: 5 });

    const all = await review(22, null);
    await pool.query("INSERT INTO sold_items (id,buyer_id,item_id,status) VALUES (104,11,3,1)");
    assert.equal((await apply(all)).status, 409);

    const current = await review(22, null);
    assert.equal(current.purchaseCount, 2);
    await pool.query("CREATE TRIGGER reject_audit BEFORE INSERT ON user_account_audit FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Audit failure'");
    assert.equal((await apply(current)).status, 500);
    const [[afterFailure]] = await pool.query("SELECT COUNT(*) AS count FROM sold_items WHERE buyer_id=11");
    assert.equal(afterFailure.count, 2);
    await pool.query("DROP TRIGGER reject_audit");
    const attempts = await Promise.all([apply(current), apply(current)]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
    const [owners] = await pool.query("SELECT buyer_id,status FROM sold_items ORDER BY id");
    assert.deepEqual(owners, [
      { buyer_id: 22, status: 1 }, { buyer_id: 22, status: 0 },
      { buyer_id: 33, status: 1 }, { buyer_id: 22, status: 1 },
    ]);
    const [history] = await pool.query("SELECT user_id,actor_user_id,changes FROM user_account_audit ORDER BY id");
    assert.deepEqual(history.map(({ user_id, actor_user_id }) => [user_id, actor_user_id]), [[11, 99], [22, 99], [11, 99], [22, 99]]);
    assert.deepEqual(JSON.parse(history[3].changes).purchases_transferred, { before: null, after: "102, 104" });

    const paddle = load("@/lib/paddle-laravel-port");
    const replay = await paddle.addSoldItemFromTransactionLine({ buyerId: 11, itemId: 1, paymentId: "txn_example-txnitm_one" });
    assert.equal(replay.soldItemId, 101);
    assert.equal(replay.reason, "sold_item_already_exists");
    assert.equal((await paddle.handleAdjustmentRefund({ transactionId: "txn_example", adjustmentItemId: "txnitm_one" })).ok, true);
    const [[refund]] = await pool.query("SELECT buyer_id,status FROM sold_items WHERE id=101");
    assert.deepEqual(refund, { buyer_id: 22, status: 0 });
  } finally {
    await pool?.end();
    if (pool) await admin.query(`DROP DATABASE \`${schema}\``);
    await admin.end();
  }
});
