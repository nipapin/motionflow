/**
 * CEP WebSocket hub — plain Node ESM (used by server.mjs).
 * Auth: first JSON message `{ type: "auth", token: "mfcep_…" }`
 * Subscribe: `{ type: "hello", host: "AE"|"PR" }`
 * Events arrive via Redis `cep:events:{authorId}`, `cep:extension`, `cep:device`.
 */
import { createHash } from "crypto";
import { createPool } from "mysql2/promise";
import Redis from "ioredis";
import { WebSocketServer } from "ws";

const AUTH_FRAME_TIMEOUT_MS = 5000;
const AUTH_LOOKUP_TIMEOUT_MS = 12000;
const HEARTBEAT_MS = 25000;
const RECHECK_EVERY_BEATS = 3;
const MAX_SOCKETS_PER_USER = 4;
const PRESENCE_TTL_SEC = 90;

function stripEnvQuotes(value) {
  if (value == null) return undefined;
  const t = String(value).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function presenceKey(deviceId) {
  return `cep:presence:dev:${deviceId}`;
}

function makePool() {
  return createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USERNAME,
    password: stripEnvQuotes(process.env.DB_PASSWORD),
    database: process.env.DB_DATABASE,
    waitForConnections: true,
    connectionLimit: 4,
    queueLimit: 64,
  });
}

// Bound both the wait for a seat in this dedicated pool and the statement.
// Never hand a busy connection back to the pool after a timeout.
async function executeWithDeadline(pool, sql, args) {
  let connection;
  let expired = false;
  let timer;
  const query = pool.getConnection().then(conn => {
    if (expired) {
      conn.release();
      throw new Error("Expired queue entry");
    }
    connection = conn;
    return conn.execute(sql, args);
  });
  try {
    return await Promise.race([
      query,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error("SQL deadline"));
        }, AUTH_LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (expired) connection?.destroy();
    else connection?.release();
  }
}

function makeRedis() {
  const password = process.env.REDIS_PASSWORD;
  return new Redis({
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: Number(process.env.REDIS_PORT) || 6379,
    password: !password || password === "null" ? undefined : password,
    db: Number(process.env.REDIS_DB) || 0,
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
}

/** client → authorId (must stay in sync with lib/cep-client-registry.ts) */
const CLIENT_AUTHOR = {
  "motionflow-adobe": 6,
  "spunkram-cep": Number(process.env.SPUNKRAM_AUTHOR_ID) || 1691,
  "gal-cep": Number(process.env.PREMIERE_GAL_AUTHOR_ID) || 4141,
  "odin-cep": 900000001,
};

/**
 * @param {import('http').Server} server
 * @param {{pool?: ReturnType<typeof makePool>, sub?: Redis, cmd?: Redis}} [services]
 */
export function attachCepWebSocket(server, services = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const { pool = makePool(), sub = makeRedis(), cmd = makeRedis() } = services;

  /** @type {Map<string, Set<import('ws').WebSocket>>} */
  const rooms = new Map(); // key = `${authorId}:${host}`
  /** @type {WeakMap<import('ws').WebSocket, { userId: number, authorId: number, host: string, deviceId: number, hash: string }>} */
  const meta = new WeakMap();
  // A device can be revoked while the initial SELECT is already in flight.
  const pending = new Set();
  let connectionNumber = 0;
  /** @type {Map<number, Set<import('ws').WebSocket>>} */
  const byUser = new Map();
  /** @type {Map<number, Set<import('ws').WebSocket>>} */
  const byDevice = new Map();

  function roomKey(authorId, host) {
    return `${authorId}:${host}`;
  }

  function addToRoom(ws, authorId, host) {
    const key = roomKey(authorId, host);
    let set = rooms.get(key);
    if (!set) {
      set = new Set();
      rooms.set(key, set);
    }
    set.add(ws);
  }

  async function markOnline(ws) {
    try {
      await cmd.connect().catch(() => {});
      const deviceId = meta.get(ws)?.deviceId;
      if (!deviceId || ws.readyState !== 1) return;
      await cmd.set(presenceKey(deviceId), "1", "EX", PRESENCE_TTL_SEC);
    } catch {
      /* ignore */
    }
  }

  async function clearOnline(deviceId) {
    if (!deviceId) return;
    try {
      await cmd.connect().catch(() => {});
      if (byDevice.has(deviceId)) return;
      await cmd.del(presenceKey(deviceId));
    } catch {
      /* ignore */
    }
  }

  function removeSocket(ws) {
    const m = meta.get(ws);
    if (m) {
      const key = roomKey(m.authorId, m.host);
      const set = rooms.get(key);
      set?.delete(ws);
      if (set?.size === 0) rooms.delete(key);
      const userSet = byUser.get(m.userId);
      userSet?.delete(ws);
      if (userSet?.size === 0) byUser.delete(m.userId);
      const deviceSet = byDevice.get(m.deviceId);
      deviceSet?.delete(ws);
      if (deviceSet && deviceSet.size === 0) {
        byDevice.delete(m.deviceId);
        void clearOnline(m.deviceId);
      }
      meta.delete(ws);
    }
  }

  async function resolveToken(token) {
    if (!token || typeof token !== "string" || !token.startsWith("mfcep_")) return null;
    const hash = hashToken(token);
    const [rows] = await executeWithDeadline(pool,
      `SELECT d.id AS device_id, u.id AS user_id, d.client
       FROM cep_devices d
       JOIN users u ON u.id = d.user_id
       WHERE d.token_hash = ? AND d.revoked_at IS NULL
       LIMIT 1`,
      [hash],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: Number(row.user_id),
      hash,
      deviceId: Number(row.device_id),
      client: String(row.client || "spunkram-cep"),
    };
  }

  function kickDevice(deviceId, sockets = byDevice.get(deviceId)) {
    if (!sockets) return;
    const frame = JSON.stringify({
      type: "device.revoked",
      device_id: `dev_${deviceId}`,
      ts: Date.now(),
    });
    for (const ws of [...sockets]) {
      if (meta.get(ws)?.deviceId !== deviceId) continue;
      try {
        if (ws.readyState === 1) ws.send(frame);
      } catch {
        /* ignore */
      }
      try {
        ws.close(4401, "REVOKED");
      } catch {
        /* ignore */
      }
      removeSocket(ws);
    }
  }

  // Check only the connections that existed when this read started. An event
  // can arrive after a new login has already connected to the same device.
  async function revalidate(deviceIds) {
    const snapshot = new Map();
    for (const id of deviceIds) {
      const sockets = byDevice.get(id);
      if (sockets?.size) snapshot.set(id, [...sockets]);
    }
    if (!snapshot.size) return;
    try {
      const ids = [...snapshot.keys()];
      const [rows] = await executeWithDeadline(pool,
        `SELECT d.id, d.token_hash FROM cep_devices d JOIN users u ON d.user_id = u.id
         WHERE d.revoked_at IS NULL AND d.id IN (${ids.map(() => "?").join(",")})`, ids);
      const active = new Map(rows.map(row => [Number(row.id), row.token_hash]));
      for (const [id, sockets] of snapshot) {
        if (!active.has(id)) {
          kickDevice(id, sockets);
          continue;
        }
        for (const ws of sockets) {
          const m = meta.get(ws);
          if (m && m.hash !== active.get(id)) {
            removeSocket(ws);
            ws.close(4001, "SESSION_ROTATED");
          }
        }
      }
    } catch {
      // Do not continue to deliver data to unverified sockets on a DB outage.
      console.warn("[cep-ws] session recheck unavailable");
      for (const sockets of snapshot.values()) {
        for (const ws of sockets) {
          if (!meta.has(ws)) continue;
          removeSocket(ws);
          ws.close(4500, "AUTH_ERROR");
        }
      }
    }
  }

  server.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname !== "/api/cep/ws") {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", (ws) => {
    const connection = ++connectionNumber;
    const started = Date.now();
    const changedDevices = new Set();
    let phase = "frame";
    let received;
    ws.__alive = true;
    let authTimer = setTimeout(() => rejectAuth(4500, "AUTH_TIMEOUT"), AUTH_FRAME_TIMEOUT_MS);

    function finish() {
      phase = "closed";
      clearTimeout(authTimer);
      pending.delete(changedDevices);
      removeSocket(ws);
    }

    function rejectAuth(code, reason) {
      if (phase === "closed") return;
      console.warn("[cep-ws] auth rejected", {
        connection, code, reason, phase, elapsedMs: Date.now() - started,
        frameMs: received == null ? null : received - started,
      });
      finish();
      if (ws.readyState === 1) ws.close(code, reason);
    }

    ws.on("pong", () => {
      ws.__alive = true;
      if (meta.has(ws)) void markOnline(ws);
    });

    ws.on("message", async (raw) => {
      if (phase === "closed" || phase === "checking" || ws.readyState !== 1) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (phase === "frame") {
        received = Date.now();
        if (msg.type !== "auth" || typeof msg.token !== "string") {
          rejectAuth(4400, "EXPECTED_AUTH");
          return;
        }
        phase = "checking";
        pending.add(changedDevices);
        clearTimeout(authTimer);
        authTimer = setTimeout(() => rejectAuth(4500, "AUTH_TIMEOUT"), AUTH_LOOKUP_TIMEOUT_MS);
        try {
          const user = await resolveToken(msg.token);
          if (phase !== "checking" || ws.readyState !== 1) return;
          if (Date.now() - received >= AUTH_LOOKUP_TIMEOUT_MS) {
            rejectAuth(4500, "AUTH_TIMEOUT");
            return;
          }
          if (!user) {
            rejectAuth(4401, "UNAUTHORIZED");
            return;
          }
          if (changedDevices.has(user.deviceId)) {
            rejectAuth(4500, "AUTH_RETRY");
            return;
          }
          const authorId = CLIENT_AUTHOR[user.client];
          if (!authorId) {
            rejectAuth(4403, "UNKNOWN_CLIENT");
            return;
          }
          // Cap sockets per user
          let userSet = byUser.get(user.id);
          if (!userSet) {
            userSet = new Set();
            byUser.set(user.id, userSet);
          }
          while (userSet.size >= MAX_SOCKETS_PER_USER) {
            const oldest = userSet.values().next().value;
            if (!oldest) break;
            try {
              oldest.close(4000, "REPLACED");
            } catch {
              /* ignore */
            }
            removeSocket(oldest);
          }
          userSet.add(ws);

          let deviceSet = byDevice.get(user.deviceId);
          if (!deviceSet) {
            deviceSet = new Set();
            byDevice.set(user.deviceId, deviceSet);
          }
          deviceSet.add(ws);

          meta.set(ws, {
            userId: user.id,
            authorId,
            host: "",
            deviceId: user.deviceId,
            hash: user.hash,
          });
          phase = "active";
          clearTimeout(authTimer);
          void executeWithDeadline(pool,
            "UPDATE cep_devices SET last_seen_at = NOW() WHERE id = ? AND token_hash = ? AND revoked_at IS NULL",
            [user.deviceId, user.hash],
          ).catch(() => {});
          void markOnline(ws);
          ws.send(JSON.stringify({ type: "auth.ok", client: user.client }));
        } catch {
          rejectAuth(4500, "AUTH_ERROR");
        } finally {
          pending.delete(changedDevices);
        }
        return;
      }

      if (msg.type === "hello") {
        const host = String(msg.host || "").toUpperCase() === "PR" ? "PR" : "AE";
        const m = meta.get(ws);
        if (!m) return;
        if (m.host) {
          const prev = rooms.get(roomKey(m.authorId, m.host));
          prev?.delete(ws);
        }
        m.host = host;
        addToRoom(ws, m.authorId, host);
        void markOnline(ws);
        ws.send(JSON.stringify({ type: "hello.ok", host }));
        return;
      }

      if (msg.type === "ping") {
        const m = meta.get(ws);
        if (m?.deviceId) void markOnline(ws);
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      }
    });

    ws.on("close", (code) => {
      if (code !== 1000 && phase !== "closed") {
        console.log("[cep-ws] closed", { connection, code, phase, elapsedMs: Date.now() - started });
      }
      finish();
    });
    ws.on("error", finish);
  });

  let beats = 0;
  const heartbeat = setInterval(() => {
    // Redis pub/sub is not durable. Bound stale sessions after a lost event.
    if (++beats % RECHECK_EVERY_BEATS === 0) void revalidate([...byDevice.keys()]);
    for (const ws of wss.clients) {
      if (ws.readyState !== 1) continue;
      if (ws.__alive === false) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        removeSocket(ws);
        continue;
      }
      ws.__alive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  }, HEARTBEAT_MS);

  // Redis fan-in — pack rooms + global extension releases + device revoke
  void (async () => {
    try {
      await sub.connect();
      await cmd.connect().catch(() => {});
      await sub.psubscribe("cep:events:*");
      await sub.subscribe("cep:extension");
      await sub.subscribe("cep:device");

      const broadcastAll = (frame) => {
        for (const ws of wss.clients) {
          if (ws.readyState !== 1) continue;
          if (!meta.get(ws)) continue;
          try {
            ws.send(frame);
          } catch {
            /* ignore */
          }
        }
      };

      sub.on("pmessage", (_pattern, channel, message) => {
        try {
          const event = JSON.parse(message);
          if (!event?.type || !event?.host || !event?.author_id) return;
          const key = roomKey(Number(event.author_id), String(event.host).toUpperCase());
          const set = rooms.get(key);
          if (!set || set.size === 0) return;
          const frame = JSON.stringify(event);
          for (const ws of set) {
            if (ws.readyState === 1) {
              try {
                ws.send(frame);
              } catch {
                /* ignore */
              }
            }
          }
        } catch (err) {
          console.warn("[cep-ws] bad redis message", err?.message || err);
        }
      });

      sub.on("message", (channel, message) => {
        if (channel === "cep:extension") {
          try {
            const event = JSON.parse(message);
            if (event?.type !== "extension.update" || !event?.version) return;
            broadcastAll(JSON.stringify(event));
          } catch (err) {
            console.warn("[cep-ws] bad extension message", err?.message || err);
          }
          return;
        }
        if (channel === "cep:device") {
          try {
            const event = JSON.parse(message);
            if (event?.type !== "device.revoked" && event?.type !== "device.rotated") return;
            const deviceId = Number(event.device_id);
            if (!Number.isSafeInteger(deviceId) || deviceId <= 0) return;
            for (const changed of pending) changed.add(deviceId);
            if (event.type === "device.revoked") kickDevice(deviceId);
            else void revalidate([deviceId]);
          } catch {
            console.warn("[cep-ws] bad device message");
          }
        }
      });

      console.log("[cep-ws] subscribed to cep:events:*, cep:extension, cep:device");
    } catch (err) {
      console.error("[cep-ws] redis subscribe failed", err?.message || err);
    }
  })();

  const shutdown = () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    clearInterval(heartbeat);
    try {
      sub.disconnect();
    } catch {
      /* ignore */
    }
    try {
      cmd.disconnect();
    } catch {
      /* ignore */
    }
    try {
      void pool.end();
    } catch {
      /* ignore */
    }
    wss.close();
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  console.log("[cep-ws] attached on /api/cep/ws");
  return { wss, shutdown };
}
