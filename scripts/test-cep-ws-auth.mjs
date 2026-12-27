import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { attachCepWebSocket } from "../server/cep-ws-hub.mjs";

const settle = () => new Promise(resolve => setImmediate(resolve));
const hash = value => createHash("sha256").update(value).digest("hex");
const first = "mfcep_test_first", second = "mfcep_test_second";

async function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const state = { current: first, lookups: 0, updates: 0, destroyed: 0, released: 0, online: 0 };
  const sub = Object.assign(new EventEmitter(), {
    async connect() {}, async psubscribe() {}, async subscribe() {}, disconnect() {},
  });
  const cmd = {
    async connect() {}, disconnect() {},
    async set() { state.online++; }, async del() {},
  };
  const pool = {
    async end() {},
    async getConnection() {
      await state.queued;
      return {
        release() { state.released++; },
        destroy() { state.destroyed++; },
        async execute(sql, params) {
          if (sql.startsWith("UPDATE")) {
            state.updates++;
            return [{}];
          }
          if (state.unavailable) throw new Error("offline");
          if (sql.includes("d.id IN")) {
            return [state.current ? [{ id: 21, token_hash: hash(state.current) }] : []];
          }
          state.lookups++;
          const valid = state.current && params[0] === hash(state.current);
          await state.wait;
          return [valid ? [{ user_id: 7, device_id: 21, client: "spunkram-cep" }] : []];
        },
      };
    },
  };
  const { wss, shutdown } = attachCepWebSocket(new EventEmitter(), { pool, sub, cmd });
  t.after(shutdown);
  await settle();
  function connect() {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, frames: [],
      close(code, reason) {
        this.closed = [code, reason];
        this.readyState = 3;
        this.emit("close", code);
      },
      send(data) { this.frames.push(JSON.parse(data).type); },
      auth(token = first) { this.emit("message", JSON.stringify({ type: "auth", token })); },
    });
    wss.emit("connection", ws);
    return ws;
  }
  function change(type) { sub.emit("message", "cep:device", JSON.stringify({ type, device_id: 21 })); }
  return { connect, state, change, tick: ms => t.mock.timers.tick(ms) };
}

test("no first frame, malformed frame, missing device and DB error have distinct outcomes", async t => {
  const { connect, state, tick } = await setup(t);
  const idle = connect();
  tick(5000);
  assert.deepEqual(idle.closed, [4500, "AUTH_TIMEOUT"]);
  const malformed = connect();
  malformed.emit("message", JSON.stringify({ type: "hello" }));
  assert.deepEqual(malformed.closed, [4400, "EXPECTED_AUTH"]);
  const invalid = connect();
  invalid.auth(second);
  await settle();
  assert.deepEqual(invalid.closed, [4401, "UNAUTHORIZED"]);
  state.unavailable = true;
  const unavailable = connect();
  unavailable.auth();
  await settle();
  assert.deepEqual(unavailable.closed, [4500, "AUTH_ERROR"]);
  assert.equal(state.online, 0);
});

test("one frame starts one lookup, including valid responses slower than five seconds", async t => {
  const { connect, state, tick } = await setup(t);
  const gate = Promise.withResolvers();
  state.wait = gate.promise;
  const ws = connect();
  tick(4500);
  ws.auth();
  ws.auth(second);
  await settle();
  tick(5500);
  gate.resolve();
  await settle();
  assert.equal(state.lookups, 1);
  assert.equal(state.updates, 1);
  assert.deepEqual(ws.frames, ["auth.ok"]);
  assert.equal(ws.closed, undefined);
});

for (const stage of ["queued", "wait", "closed", "changed"]) {
  test("late authentication cannot register a socket after " + stage, async t => {
    const { connect, state, change, tick } = await setup(t);
    const gate = Promise.withResolvers();
    state[stage === "queued" ? "queued" : "wait"] = gate.promise;
    const ws = connect();
    ws.auth();
    await settle();
    if (stage === "changed") change("device.revoked");
    else if (stage === "closed") ws.close(1000, "gone");
    else tick(12000);
    await settle();
    gate.resolve();
    await settle();
    if (stage === "changed") assert.deepEqual(ws.closed, [4500, "AUTH_RETRY"]);
    else if (stage === "closed") assert.deepEqual(ws.closed, [1000, "gone"]);
    else assert.deepEqual(ws.closed, [4500, "AUTH_TIMEOUT"]);
    assert.equal(state.lookups, stage === "queued" ? 0 : 1);
    assert.equal(state.destroyed, stage === "wait" ? 1 : 0);
    assert.equal(state.destroyed + state.released, 1);
    assert.equal(state.updates, 0);
    assert.equal(state.online, 0);
    assert.deepEqual(ws.frames, []);
  });
}

test("a delayed rotation keeps the new socket and a revoke ends that session", async t => {
  const { connect, state, change } = await setup(t);
  const old = connect();
  old.auth();
  await settle();
  state.current = second;
  const current = connect();
  current.auth(second);
  await settle();
  change("device.rotated");
  await settle();
  assert.deepEqual(old.closed, [4001, "SESSION_ROTATED"]);
  assert.equal(current.closed, undefined);
  assert.deepEqual(old.frames, ["auth.ok"]);
  state.current = null;
  change("device.revoked");
  assert.deepEqual(current.frames, ["auth.ok", "device.revoked"]);
  assert.deepEqual(current.closed, [4401, "REVOKED"]);
});

for (const unavailable of [true, false]) {
  test("periodic revalidation distinguishes DB outage from a missed revocation, offline=" + unavailable, async t => {
    const { connect, state, tick } = await setup(t);
    const ws = connect();
    ws.auth();
    await settle();
    state.unavailable = unavailable;
    state.current = null;
    for (let i = 0; i < 3; i++) tick(25000);
    await settle();
    assert.deepEqual(ws.closed, unavailable ? [4500, "AUTH_ERROR"] : [4401, "REVOKED"]);
    assert.equal(ws.frames.includes("device.revoked"), !unavailable);
  });
}
