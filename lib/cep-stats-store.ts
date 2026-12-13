import "server-only";
import type { RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";
import { current, retention, update, type Change } from "@/lib/cep-stats";

let schema: Promise<unknown> | undefined;
let nextPurge = 0;

export async function deviceStats(owner: { id: number; deviceId: number; client: string }, change?: Change) {
  if (!["spunkram-cep", "gal-cep"].includes(owner.client)) return null;
  const pool = getPool();
  schema ??= pool.query(`CREATE TABLE IF NOT EXISTS cep_device_stats (
  device_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  state JSON NOT NULL,
  updated_ms BIGINT NOT NULL,
  KEY cep_stats_by_user (user_id),
  KEY cep_stats_by_time (updated_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`).catch(error => {
    schema = undefined;
    throw error;
  });
  await schema;
  if (Date.now() >= nextPurge) {
    nextPurge = Date.now() + 3600000;
    void pool.execute("DELETE FROM cep_device_stats WHERE updated_ms <= ?", [Date.now() - retention]).catch(() => {});
  }
  const db = await pool.getConnection();
  try {
    if (change) await db.beginTransaction();
    const [devices] = await db.execute<RowDataPacket[]>(`SELECT id FROM cep_devices
      WHERE id=? AND user_id=? AND client=? AND revoked_at IS NULL${change ? " FOR UPDATE" : ""}`,
    [owner.deviceId, owner.id, owner.client]);
    if (!devices.length) {
      if (change) await db.rollback();
      return null;
    }
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT state FROM cep_device_stats WHERE device_id=? AND user_id=?", [owner.deviceId, owner.id]);
    const raw = rows[0]?.state;
    const now = Date.now();
    const state = current(typeof raw === "string" ? JSON.parse(raw) : raw, now);
    const status = change ? update(state, change, now) : 200;
    if (change) {
      if (status === 200) {
        await db.execute(`INSERT INTO cep_device_stats (device_id,user_id,state,updated_ms) VALUES (?,?,?,?)
          ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),state=VALUES(state),updated_ms=VALUES(updated_ms)`,
        [owner.deviceId, owner.id, JSON.stringify(state), now]);
      }
      await db.commit();
    }
    return { status, state };
  } catch (error) {
    if (change) await db.rollback().catch(() => {});
    throw error;
  } finally { db.release(); }
}
