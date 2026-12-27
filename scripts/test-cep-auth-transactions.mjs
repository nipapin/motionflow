// Run on Node 22.13+ with node --test scripts/test-cep-auth-transactions.mjs.
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const compiled = new Map();
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT, name TEXT);
    INSERT INTO users VALUES (7, 'test@example.invalid', 'Fixture'), (8, 'other@example.invalid', 'Fixture');
    CREATE TABLE cep_devices(id INTEGER PRIMARY KEY, user_id INTEGER, token_hash TEXT UNIQUE,
      user_fingerprint TEXT, name TEXT, ip TEXT, client TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT, revoked_at TEXT);
    CREATE TABLE cep_auth_sessions(id INTEGER PRIMARY KEY, code TEXT UNIQUE, status TEXT, usp TEXT,
      device_json TEXT, client TEXT, ip TEXT, user_id INTEGER, device_id INTEGER, device_code_hash TEXT,
      token_plain TEXT, expires_at TEXT, claimed_at TEXT);
  `);

  const events = [], logs = [], timeline = [];
  let queue = Promise.resolve();
  function execute(sql, params = []) {
    const stmt = db.prepare(sql.replace(/\s+FOR UPDATE\b/g, "")
      .replace(/DATE_ADD\(NOW\(\), INTERVAL \? SECOND\)/g, "datetime('now','+' || ? || ' seconds')")
      .replaceAll("NOW()", "CURRENT_TIMESTAMP"));
    if (/^\s*SELECT/i.test(sql)) return [stmt.all(...params)];
    const result = stmt.run(...params);
    return [{ insertId: result.lastInsertRowid, affectedRows: result.changes }];
  }

  // SQLite serializes writers. Check the equivalent MySQL locking reads
  // explicitly so removing the FOR UPDATE gates cannot make a test pass.
  const pool = {
    query: async sql => assert.match(sql, /^(CREATE|ALTER)/),
    execute: async (sql, params) => execute(sql, params),
    async getConnection() {
      const turn = queue;
      let release;
      queue = new Promise(resolve => { release = resolve; });
      await turn;
      let lockedUser = false;
      return {
        async beginTransaction() { db.exec("BEGIN"); },
        async execute(sql, params) {
          if (sql.includes("FROM users")) {
            assert.match(sql, /FOR UPDATE/);
            lockedUser = true;
          }
          if (sql.includes("FROM `cep_auth_sessions`")) {
            assert.match(sql, /FOR UPDATE/);
            assert.equal(lockedUser, false);
          }
          if (sql.includes("cep_devices")) assert.ok(lockedUser);
          return execute(sql, params);
        },
        async commit() { db.exec("COMMIT"); timeline.push("commit"); },
        async rollback() { db.exec("ROLLBACK"); timeline.push("rollback"); },
        release() { timeline.push("release"); release(); },
      };
    },
  };
  const redis = {
    async connect() { timeline.push("notify"); },
    async publish(channel, data) { events.push({ channel, ...JSON.parse(data) }); },
  };
  function load(file, imports) {
    if (!compiled.has(file)) {
      compiled.set(file, compileTestFixture(fileURLToPath(new URL(`../${file}.ts`, import.meta.url)), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }));
    }
    const exports = {};
    const capture = (...args) => logs.push(args);
    compiled.get(file).runModule({
      exports, process: { env: { CEP_DEVICE_LIMIT: "2" } },
      console: { log: capture, warn: capture, error: capture },
      require(id) {
        if (id === "server-only") return {};
        if (!Object.hasOwn(imports, id)) throw new Error(`Unmocked import: ${id}`);
        return imports[id];
      },
    });
    return exports;
  }

  const auth = load("lib/cep-auth", {
    crypto, "@/lib/db": { getPool: () => pool },
    "@/lib/cep-device-identity": load("lib/cep-device-identity", {}),
    "@/lib/cep-events": load("lib/cep-events", { "@/lib/redis": { getRedis: () => redis } }),
  });
  const route = load("app/(main)/api/cep/devices/revoke/route", {
    "next/server": { NextResponse: Response }, "@/lib/cep-auth": auth,
  });

  async function begin(index, client = "spunkram-cep") {
    const device = { user: "Shared name", mac: `02:00:00:00:00:0${index}` };
    const { code, deviceCode } = await auth.createAuthSession({ client, device });
    return {
      approve: (userId = 7) => auth.approveAuthSession(code, userId),
      poll: () => auth.claimAuthToken(code, deviceCode),
      replace: revokeDeviceId => auth.replaceDeviceForAuthSession({ code, deviceCode, revokeDeviceId }),
    };
  }
  async function login(index, client, userId) {
    const flow = await begin(index, client);
    assert.equal((await flow.approve(userId)).status, "complete");
    const result = await flow.poll();
    assert.equal(result.status, "complete");
    const user = await auth.resolveCepToken(result.token);
    assert.ok(user);
    return { token: result.token, id: user.deviceId };
  }
  async function revoke(actor, deviceId, reason, beforeSubmit) {
    const response = await route.POST({
      headers: new Headers({ authorization: `Bearer ${actor.token}` }),
      async json() {
        await beforeSubmit?.();
        return { device_id: `dev_${deviceId}`, reason };
      },
    });
    return response.status;
  }
  const active = () => db.prepare("SELECT COUNT(*) AS n FROM cep_devices WHERE revoked_at IS NULL").get().n;
  const valid = async person => Boolean(await auth.resolveCepToken(person.token));
  return { db, begin, login, active, valid, revoke, auth, logs, events, timeline, redis };
}

test("double approval of one code rotates once and exactly one poll can claim it", async t => {
  const f = fixture(t);
  const old = await f.login(1);
  const flow = await f.begin(1);
  const approvals = await Promise.all([flow.approve(), flow.approve()]);
  assert.equal(approvals.filter(result => result.ok).length, 1);
  const polls = await Promise.all([flow.poll(), flow.poll()]);
  assert.equal(polls.filter(result => result.status === "complete").length, 1);
  assert.ok(await f.valid(polls.find(result => result.status === "complete")));
  assert.equal(await f.valid(old), false);
  assert.equal(f.active(), 1);
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0], {
    channel: "cep:device", type: "device.rotated", device_id: old.id, ts: f.events[0].ts,
  });
  const index = f.timeline.indexOf("notify");
  assert.deepEqual(f.timeline.slice(index - 2, index), ["commit", "release"]);
});

test("a superseded or revoked approval never hands out stale credentials", async t => {
  const f = fixture(t);
  const first = await f.begin(1), next = await f.begin(1);
  assert.ok((await first.approve()).ok);
  assert.ok((await next.approve()).ok);
  assert.equal((await first.poll()).status, "expired");
  const { id } = f.db.prepare("SELECT id FROM cep_devices").get();
  assert.ok(await f.auth.revokeDevice(7, id));
  assert.equal((await next.poll()).status, "expired");
  assert.equal(f.active(), 0);
  assert.equal(f.events.at(-1).type, "device.revoked");
  assert.equal(f.logs.at(-1)[1].source, "admin");
});

test("distinct codes share a seat limit; identical OS names cannot displace another machine", async t => {
  const f = fixture(t);
  const original = await f.login(1);
  const flows = await Promise.all([f.begin(2), f.begin(3)]);
  const approvals = await Promise.all(flows.map(flow => flow.approve()));
  assert.deepEqual(approvals.map(x => x.status).sort(), ["complete", "device_limit"]);
  assert.equal(f.active(), 2);
  assert.ok(await f.valid(original));
  assert.equal(f.events.length, 0);
  const limited = flows[approvals.findIndex(x => x.status === "device_limit")];
  const options = await limited.poll();
  assert.equal(options.devices.length, 2);
  const target = Number(options.devices.find(d => d.id !== `dev_${original.id}`).id.slice(4));
  const attempts = await Promise.all([limited.replace(target), limited.replace(original.id)]);
  assert.equal(attempts.filter(result => result.ok).length, 1);
  assert.ok(await f.valid(attempts.find(result => result.ok)));
  assert.equal((await limited.poll()).status, "expired");
  assert.equal(f.active(), 2);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].type, "device.revoked");
  assert.equal(f.events[0].device_id, target);
  assert.equal(f.logs.at(-1)[1].source, "replace_device");
  assert.ok(await f.valid(original));
});

test("a stale picker cannot revoke an extra device when another panel has already made room", async t => {
  const f = fixture(t);
  const first = await f.login(1), other = await f.login(2);
  const flow = await f.begin(3);
  assert.equal((await flow.approve()).status, "device_limit");
  assert.equal(await f.revoke(first, other.id, "device_list"), 200);
  assert.equal((await flow.replace(first.id)).error, "INVALID_DEVICE");
  assert.ok(await f.valid(first));
  assert.equal(f.active(), 1);
  assert.equal(f.events.length, 1);
  assert.equal(f.logs.at(-1)[1].reason, "device_list");
  assert.equal(f.logs.at(-1)[1].actorDeviceId, first.id);
});

test("failed final state change rolls back rotation, insertion and replacement without notification", async t => {
  const f = fixture(t);
  const original = await f.login(1);
  f.db.exec(`CREATE TRIGGER expire BEFORE UPDATE OF status ON cep_auth_sessions
    WHEN NEW.status = 'complete' BEGIN SELECT RAISE(IGNORE); END`);
  for (const index of [1, 2]) {
    const flow = await f.begin(index);
    assert.equal((await flow.approve()).error, "CODE_EXPIRED");
    assert.ok(await f.valid(original));
    assert.equal(f.active(), 1);
  }
  f.db.exec("DROP TRIGGER expire");
  const other = await f.login(2);
  const replace = await f.begin(3);
  assert.equal((await replace.approve()).status, "device_limit");
  f.db.exec(`CREATE TRIGGER failed BEFORE INSERT ON cep_devices
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
  await assert.rejects(replace.replace(original.id), /fixture write failure/);
  assert.equal(f.active(), 2);
  assert.ok(await f.valid(original));
  assert.ok(await f.valid(other));
  assert.equal(f.events.length, 0);
  assert.equal(f.timeline.filter(x => x === "rollback").length, 3);
});

test("a delayed self-logout with the previous token cannot revoke a rotated session", async t => {
  const f = fixture(t);
  const old = await f.login(1);
  let current;
  const status = await f.revoke(old, old.id, "logout", async () => { current = await f.login(1); });
  assert.equal(status, 401);
  assert.ok(await f.valid(current));
  assert.deepEqual(f.events.map(e => e.type), ["device.rotated"]);
  assert.equal(await f.revoke(current, current.id, "logout"), 200);
  assert.equal(await f.valid(current), false);
  assert.equal(f.events.at(-1).type, "device.revoked");
  assert.equal(f.logs.at(-1)[1].reason, "logout");
});

test("revoke stays scoped to user and client, logs only known reasons, and survives Redis outage", async t => {
  const f = fixture(t);
  const first = await f.login(1);
  const gal = await f.login(1, "gal-cep");
  const other = await f.login(1, "spunkram-cep", 8);
  assert.equal(await f.revoke(first, gal.id), 404);
  assert.equal(await f.revoke(first, other.id), 404);
  assert.ok(await f.valid(gal));
  assert.ok(await f.valid(other));
  const sentinel = "untrusted diagnostic text";
  f.redis.publish = async () => { throw new Error(sentinel); };
  assert.equal(await f.revoke(first, first.id, sentinel), 200);
  assert.equal(await f.valid(first), false);
  assert.ok(f.logs.some(([, change]) => change?.reason === "unspecified"));
  assert.equal(JSON.stringify(f.logs).includes(sentinel), false);
  assert.equal(JSON.stringify(f.logs).includes(first.token), false);
});
