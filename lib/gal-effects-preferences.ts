import "server-only";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";

const modes = ["default", "alpha", "used", "month", "recent", "favorites", "custom"] as const;
type Preset = { id: string; name: string; order: Record<string, string[]> };
type State = {
  epoch: string;
  settings: { mode: typeof modes[number]; activeId: string; presets: Preset[] };
  usage: Record<string, { used: number; recent: number; days?: Record<string, number> }>;
  favorites: string[];
};
type Reader = { host: "PR" | "AE"; writer: string };
type Write = Reader & { baseRevision: number; sequence: number; state: State };
type Snapshot = { revision: number; sequence: number; state: State };

const emptyState: State = {
  epoch: "",
  settings: { mode: "default", activeId: "", presets: [] },
  usage: {},
  favorites: [],
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function only(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function integer(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function identifier(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{32}$/i.test(value);
}

function uniqueStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(label => typeof label === "string") &&
    new Set(value).size === value.length;
}

function validOrder(order: unknown) {
  if (!record(order)) return false;
  return Object.entries(order).every(([key, children]) => {
    try {
      const path: unknown = JSON.parse(key);
      return Array.isArray(path) && path.every(label => typeof label === "string") && uniqueStrings(children);
    } catch { return false; }
  });
}

function validSettings(value: unknown) {
  if (!record(value) || !only(value, "mode", "activeId", "presets") ||
      !modes.some(mode => value.mode === mode) || typeof value.activeId !== "string" ||
      !Array.isArray(value.presets)) return false;
  const ids = new Set<string>();
  for (const preset of value.presets) {
    if (!record(preset) || !only(preset, "id", "name", "order") ||
        typeof preset.id !== "string" || !preset.id || ids.has(preset.id) ||
        typeof preset.name !== "string" || !preset.name.trim() || !validOrder(preset.order)) return false;
    ids.add(preset.id);
  }
  return value.activeId ? ids.has(value.activeId) : value.mode !== "custom";
}

function validState(value: unknown): value is State {
  if (!record(value) || !only(value, "epoch", "settings", "usage", "favorites") ||
      !(value.epoch === "" || identifier(value.epoch)) || !validSettings(value.settings) ||
      !uniqueStrings(value.favorites) || value.favorites.includes("") || !record(value.usage)) return false;
  for (const [id, stats] of Object.entries(value.usage)) {
    if (!id || !record(stats) || !only(stats, "used", "recent", "days") ||
        !integer(stats.used, 1) || !integer(stats.recent, 1)) return false;
    if (stats.days === undefined) continue;
    if (!record(stats.days) || Object.keys(stats.days).length > 30) return false;
    for (const [day, count] of Object.entries(stats.days)) {
      if (!integer(Number(day)) || String(Number(day)) !== day || !integer(count, 1)) return false;
    }
  }
  return true;
}

export function validGalPreferencesRequest(value: unknown): value is Reader | Write {
  if (!record(value) || (value.host !== "PR" && value.host !== "AE") || !identifier(value.writer)) return false;
  if (only(value, "host", "writer")) return true;
  return only(value, "host", "writer", "baseRevision", "sequence", "state") &&
    integer(value.baseRevision) && integer(value.sequence, 1) && validState(value.state);
}

let schemaReady = false;
async function ensureSchema(pool: Pool) {
  if (schemaReady) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS gal_effects_preferences (
    user_id BIGINT UNSIGNED NOT NULL,
    host CHAR(2) CHARACTER SET ascii NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
    state_json MEDIUMTEXT NOT NULL,
    PRIMARY KEY (user_id, host),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS gal_effects_writers (
    user_id BIGINT UNSIGNED NOT NULL,
    host CHAR(2) CHARACTER SET ascii NOT NULL,
    writer CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    last_sequence BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (user_id, host, writer),
    FOREIGN KEY (user_id, host) REFERENCES gal_effects_preferences(user_id, host) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  schemaReady = true;
}

type Row = RowDataPacket & { revision: number; last_sequence: number | null; state_json: string };
async function snapshot(db: Pool | PoolConnection, userId: number, input: Reader, lock = false): Promise<Snapshot> {
  // One consistent read, scoped to the current account and host. Each writer sees only its own acknowledgement.
  const [rows] = await db.execute<Row[]>(
    `SELECT p.revision, p.state_json,
      (SELECT w.last_sequence FROM gal_effects_writers w
        WHERE w.user_id = p.user_id AND w.host = p.host AND w.writer = ?) AS last_sequence
     FROM gal_effects_preferences p WHERE p.user_id = ? AND p.host = ?${lock ? " FOR UPDATE" : ""}`,
    [input.writer.toLowerCase(), userId, input.host],
  );
  if (!rows[0]) {
    if (lock) throw new Error("Missing locked preferences");
    return { revision: 0, sequence: 0, state: emptyState };
  }
  const state: unknown = JSON.parse(rows[0].state_json);
  const revision = Number(rows[0].revision);
  const sequence = Number(rows[0].last_sequence ?? 0);
  if (!validState(state) || !integer(revision) || !integer(sequence)) throw new Error("Invalid saved preferences");
  return { revision, sequence, state };
}

export async function syncGalPreferences(userId: number, input: Reader | Write) {
  const pool = getPool();
  await ensureSchema(pool);
  if (!("state" in input)) return { status: 200, data: await snapshot(pool, userId, input) };

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Acquire the account/host row even if two devices both start at revision zero.
    await conn.execute(
      `INSERT INTO gal_effects_preferences (user_id, host, state_json) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE revision = revision`,
      [userId, input.host, JSON.stringify(emptyState)],
    );
    const current = await snapshot(conn, userId, input, true);
    // A lost response may be retried after another device has already committed.
    if (input.sequence !== current.sequence + 1 || input.baseRevision !== current.revision) {
      await conn.rollback();
      return { status: input.sequence <= current.sequence ? 200 : 409, data: current };
    }
    const revision = current.revision + 1;
    if (!integer(revision)) throw new Error("Invalid next revision");
    await conn.execute(
      `UPDATE gal_effects_preferences SET revision = ?, state_json = ? WHERE user_id = ? AND host = ?`,
      [revision, JSON.stringify(input.state), userId, input.host],
    );
    await conn.execute(
      `INSERT INTO gal_effects_writers (user_id, host, writer, last_sequence) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE last_sequence = ?`,
      [userId, input.host, input.writer.toLowerCase(), input.sequence, input.sequence],
    );
    await conn.commit();
    return { status: 200, data: { revision, sequence: input.sequence, state: input.state } };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}
