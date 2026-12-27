import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import ts from "typescript";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

const require = createRequire(import.meta.url);
const reader = { host: "PR", writer: "af".repeat(16) };
const second = { ...reader, writer: "01".repeat(16) };
const empty = {
  epoch: "",
  settings: { mode: "default", activeId: "", presets: [] },
  usage: {},
  favorites: [],
};
const item = "Переходы-@-Увеличение 🎥 / #01";
const state = {
  epoch: "2b".repeat(16),
  settings: {
    mode: "month", activeId: "тест-🚀",
    presets: [{ id: "тест-🚀", name: "Моя раскладка", order: {
      "[]": ["Переходы", "Титры"], '["Переходы"]': ["Увеличение", "Вспышка"],
    } }],
  },
  usage: {
    [item]: { used: 37, recent: 1798000000000, days: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [20780 + i, 1])) },
    "legacy/id": { used: 1, recent: 1 },
  },
  favorites: [item],
};
const write = { ...reader, baseRevision: 0, sequence: 1, state };
const initial = { revision: 0, sequence: 0, state: empty };

function compile(file) {
  const fixture = compileTestFixture(new URL("../" + file, import.meta.url), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return imports => {
    const exports = {};
    fixture.runModule({ exports, require(name) {
      assert.ok(Object.hasOwn(imports, name), "Unexpected dependency " + name);
      return imports[name];
    } });
    return exports;
  };
}
const store = compile("lib/gal-effects-preferences.ts");
const route = compile("app/(main)/api/cep/gal/effects/preferences/route.ts");

// Execute the real statements in a disposable in-memory database. Only adapt MySQL-specific syntax.
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (7), (8)");
  let commits = 0, rollbacks = 0, locks = 0, pending = Promise.resolve();
  function execute(sql, params) {
    if (sql.endsWith(" FOR UPDATE")) locks++;
    const statement = db.prepare(sql.replace(/ FOR UPDATE$/, "")
      .replace("ON DUPLICATE KEY UPDATE revision = revision", "ON CONFLICT(user_id, host) DO NOTHING")
      .replace("ON DUPLICATE KEY UPDATE last_sequence = ?", "ON CONFLICT(user_id, host, writer) DO UPDATE SET last_sequence = ?"));
    return [/^SELECT/.test(sql) ? statement.all(...params) : statement.run(...params)];
  }
  const pool = {
    query(sql) {
      db.exec(sql.replace(/ CHARACTER SET ascii( COLLATE ascii_bin)?/g, "").replace(/ ENGINE=InnoDB.*/, ""));
    },
    execute,
    async getConnection() {
      // SQLite has one writer. Assert the production query also requests the MySQL row lock.
      const prior = pending;
      let release;
      pending = new Promise(resolve => { release = resolve; });
      await prior;
      return {
        beginTransaction() { db.exec("BEGIN"); },
        commit() { db.exec("COMMIT"); commits++; },
        rollback() { db.exec("ROLLBACK"); rollbacks++; },
        release,
        execute,
      };
    },
  };
  const users = {
    primary: { id: 7, client: "gal-cep", deviceId: 1 },
    laptop: { id: 7, client: "gal-cep", deviceId: 2 },
    other: { id: 8, client: "gal-cep", deviceId: 3 },
    wrongClient: { id: 7, client: "spunkram-cep", deviceId: 4 },
  };
  const { POST } = route({
    "next/server": require("next/server"),
    "@/lib/cep-auth": { resolveCepBearerUser: header => Object.hasOwn(users, header) ? users[header] : null },
    "@/lib/cep-client-registry": { GAL_CEP_CLIENT: "gal-cep" },
    "@/lib/gal-effects-preferences": store({ "server-only": {}, "@/lib/db": { getPool: () => pool } }),
  });
  async function send(data, status = 200, auth = "primary", headers = {}) {
    const body = typeof data === "string" || data instanceof Uint8Array ? data : JSON.stringify(data);
    const req = new Request("https://test.invalid/api/cep/gal/effects/preferences", {
      method: "POST", headers: { authorization: auth, ...headers }, body,
    });
    const res = await POST(req);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    return res.json();
  }
  return { send, db, stats: () => ({ commits, rollbacks, locks }) };
}

test("only Gal sessions can access the signed-in account, with independent app and writer scopes", async t => {
  const { send, db } = fixture(t);
  await send(reader, 401, "revoked");
  await send(write, 403, "wrongClient");
  await send({ ...write, userId: 8 }, 400);
  assert.deepEqual(await send(reader), initial);
  assert.deepEqual(await send(write), { revision: 1, sequence: 1, state });
  assert.deepEqual(await send({ ...reader, writer: reader.writer.toUpperCase() }), { revision: 1, sequence: 1, state });
  assert.deepEqual(await send(second, 200, "laptop"), { revision: 1, sequence: 0, state });
  assert.deepEqual(await send(reader, 200, "other"), initial);
  assert.deepEqual(await send({ ...reader, host: "AE" }), initial);
  await send({ ...write, host: "AE" });
  await send(write, 200, "other");
  db.exec("DELETE FROM users WHERE id=7");
  for (const table of ["gal_effects_preferences", "gal_effects_writers"]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 1);
  }
  assert.deepEqual(await send(reader, 200, "other"), { revision: 1, sequence: 1, state });
});

test("concurrent first writes, lost replies, stale sequences, and explicit reconciliation", async t => {
  const { send, stats } = fixture(t);
  const a = { ...write, state: empty };
  const b = { ...write, ...second };
  const requests = [a, b];
  const responses = await Promise.all(requests.map(async candidate => {
    const expected = candidate === a ? 200 : 409;
    return send(candidate, expected);
  }));
  assert.deepEqual(responses, [
    { revision: 1, sequence: 1, state: empty },
    { revision: 1, sequence: 0, state: empty },
  ]);
  assert.deepEqual(await send({ ...b, baseRevision: 1 }), { revision: 2, sequence: 1, state });
  assert.deepEqual(await send(a), { revision: 2, sequence: 1, state });
  assert.deepEqual(await send({ ...a, baseRevision: 2, sequence: 3 }, 409), { revision: 2, sequence: 1, state });
  const latest = { revision: 3, sequence: 2, state: empty };
  assert.deepEqual(await send({ ...a, baseRevision: 2, sequence: 2 }), latest);
  assert.deepEqual(await send(write), latest);
  assert.deepEqual(await send(second), { ...latest, sequence: 1 });
  assert.deepEqual(stats(), { commits: 3, rollbacks: 4, locks: 7 });
});

test("a failed sequence update rolls back the state and permits retry", async t => {
  const { send, db } = fixture(t);
  await send(write);
  db.exec("CREATE TRIGGER broken BEFORE UPDATE ON gal_effects_writers BEGIN SELECT RAISE(FAIL, 'private SQL error'); END");
  const next = { ...write, sequence: 2, baseRevision: 1, state: empty };
  assert.deepEqual(await send(next, 503), { error: "PREFERENCES_UNAVAILABLE" });
  assert.deepEqual(await send(reader), { revision: 1, sequence: 1, state });
  db.exec("DROP TRIGGER broken");
  assert.deepEqual(await send(next), { revision: 2, sequence: 2, state: empty });
});

test("reject malformed and oversized data without changing stored preferences", async t => {
  const { send } = fixture(t);
  await send(write);
  const preset = state.settings.presets[0];
  const invalid = [
    null, [], {}, "not JSON", new Uint8Array([0xff]),
    { ...reader, writer: "bad" }, { ...reader, host: "PP" },
    { ...reader, baseRevision: 1 }, { ...write, state: undefined },
    { ...write, sequence: 0 }, { ...write, baseRevision: -1 }, { ...write, sequence: 2 ** 54 },
    ...[
      { epoch: "bad" }, { favorites: [item, item] }, { favorites: [7] }, { usage: [] },
      { usage: { x: { used: 0, recent: 1 } } }, { usage: { x: { used: 1, recent: 1.5 } } },
      ...[{ "1.5": 1 }, { "1": -1 }, { ...state.usage[item].days, "100": 1 }].map(days =>
        ({ usage: { x: { used: 35, recent: 1, days } } })),
      ...[
        { mode: "bad" }, { activeId: "missing" }, { mode: "custom", activeId: "" },
        { presets: [preset, preset] }, { presets: [{ ...preset, name: " " }] },
        { presets: [{ ...preset, order: { invalid: [] } }] },
        { presets: [{ ...preset, order: { "[]": ["a", "a"] } }] },
      ].map(settings => ({ settings: { ...state.settings, ...settings } })),
    ].map(fields => ({ ...write, state: { ...state, ...fields } })),
  ];
  for (const request of invalid) await send(request, 400);
  await send(reader, 413, "primary", { "content-length": "5000000" });
  await send(" ".repeat(4 * 1024 * 1024 + 1), 413);
  assert.deepEqual(await send(reader), { revision: 1, sequence: 1, state });
});

test("every sorting mode round trips without losing the last selected preset", async t => {
  const { send } = fixture(t);
  let revision = 0;
  for (const mode of ["default", "alpha", "used", "month", "recent", "favorites", "custom"]) {
    const updated = { ...state, settings: { ...state.settings, mode } };
    await send({ ...write, baseRevision: revision, sequence: revision + 1, state: updated });
    revision++;
    assert.deepEqual(await send(reader), { revision, sequence: revision, state: updated });
  }
});
