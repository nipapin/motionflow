import "server-only";
import type { RowDataPacket, ResultSetHeader } from "mysql2/promise";
import { getPool } from "@/lib/db";
import { ensureSchema } from "@/lib/cep-error-reports";
import { toReport, type StoredReport } from "@/lib/cep-error-classifier";
import type { Batch, Review } from "@/lib/cep-errors-shared";

let ready = false;
async function prepare() {
  if (ready) return;
  await ensureSchema();
  await getPool().query(`CREATE TABLE IF NOT EXISTS cep_error_reviews (
    code VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    status VARCHAR(32) NOT NULL, note VARCHAR(1000) NOT NULL,
    through_id BIGINT UNSIGNED NOT NULL, revision INT UNSIGNED NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ready = true;
}

const selection = `SELECT id, user_id, client, action, error, error_code, extra, stack,
  host_app_id, host_version, extension_version, os, locale,
  DATE_FORMAT(occurred_at,'%Y-%m-%dT%H:%i:%sZ') AS time
  FROM cep_error_reports WHERE severity='error'`;
const size = 200;

export async function readBatch(since: string, before?: number): Promise<Batch> {
  await prepare();
  const pool = getPool();
  const [rows] = await pool.execute<(StoredReport & RowDataPacket)[]>(
    selection + " AND occurred_at >= ?" + (before ? " AND id < ?" : "") + " ORDER BY id DESC LIMIT " + (size + 1),
    before ? [since, before] : [since],
  );
  const reports = rows.slice(0, size).map(toReport);
  const reviews = before
    ? []
    : (
        await pool.query<(Review & RowDataPacket)[]>(
          "SELECT code, status, note, through_id AS throughId, revision FROM cep_error_reviews",
        )
      )[0];
  return { reports, reviews, before: rows.length > size ? reports[size - 1].id : null };
}

// Save against the last report the reviewer saw, even when another event just arrived.
export async function saveReview(review: Review): Promise<boolean> {
  await prepare();
  const pool = getPool();
  const { code, throughId, status, note, revision } = review;
  const [rows] = await pool.execute<(StoredReport & RowDataPacket)[]>(selection + " AND id = ?", [throughId]);
  if (!rows.length || toReport(rows[0]).code !== code) return false;
  if (revision === 0) {
    try {
      await pool.execute(
        "INSERT INTO cep_error_reviews (code,status,note,through_id,revision) VALUES (?,?,?,?,1)",
        [code, status, note, throughId],
      );
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") return false;
      throw error;
    }
  }
  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE cep_error_reviews SET status=?, note=?, through_id=GREATEST(through_id,?), revision=revision+1
     WHERE code=? AND revision=?`,
    [status, note, throughId, code, revision],
  );
  return result.affectedRows === 1;
}
