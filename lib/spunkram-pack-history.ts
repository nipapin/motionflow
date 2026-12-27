import "server-only";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { Reader, TextWriter, ZipReader } from "@zip.js/zip.js";
import type { RowDataPacket, PoolConnection } from "mysql2/promise";
import { getPool } from "@/lib/db";
import { getR2Client, getR2Bucket } from "@/lib/r2-storage";
import { resolvePackContentStem } from "@/lib/pack-showcase-prefix";
import { normalizePackManifest } from "@/lib/packages-pack-diff";
import type { PackagesAuthor } from "@/lib/packages-admin";

const maxNotes = 128 * 1024;
const logNames = ["updatelog.txt", "update.log.txt"];
const packFile = /\.(spunkram|motionflow)$/i;

function missing(error: unknown) {
  const err = error as { name?: string; Code?: string };
  return err.name === "NoSuchKey" || err.Code === "NoSuchKey" || err.name === "NotFound";
}

async function objectText(bucket: string, key: string, limit: number) {
  try {
    const result = await getR2Client().send(new GetObjectCommand({
      Bucket: bucket, Key: key, Range: `bytes=0-${limit}`,
    }));
    if (!result.Body) throw new Error("Missing R2 response body");
    const bytes = await result.Body.transformToByteArray();
    if (bytes.length > limit) throw new Error("Pack metadata exceeds size limit");
    return Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "").trim();
  } catch (error) {
    if (missing(error) || (error as Error).name === "InvalidRange") return null;
    throw error;
  }
}

// Read the central directory and the selected entry only, even for multi-GB packs.
async function archiveNotes(bucket: string, key: string) {
  const client = getR2Client();
  const source = { Bucket: bucket, Key: key };
  const head = await client.send(new HeadObjectCommand(source)).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!head?.ContentLength) return null;
  const reader = new Reader(source);
  reader.size = head.ContentLength;
  reader.readUint8Array = async (start, length) => {
    const end = Math.min(reader.size, start + length);
    if (start >= end) return new Uint8Array();
    if (end - start > 32 * 1024 * 1024) throw new Error("Pack directory too large");
    const response = await client.send(new GetObjectCommand({
      ...source, IfMatch: head.ETag, Range: `bytes=${start}-${end - 1}`,
    }));
    if (!response.Body) throw new Error("Missing archive data");
    return response.Body.transformToByteArray();
  };
  const zip = new ZipReader(reader, { useWebWorkers: false });
  try {
    const entries = await zip.getEntries();
    const pack = entries.find(entry => !entry.directory && packFile.test(entry.filename)
      && !entry.filename.startsWith("__MACOSX/"));
    if (!pack) return null;
    const prefix = pack.filename.slice(0, pack.filename.lastIndexOf("/") + 1);
    for (const name of logNames) {
      const entry = entries.find(item => item.filename === prefix + name);
      if (!entry || entry.directory) continue;
      if (entry.uncompressedSize > maxNotes) throw new Error("Pack notes too large");
      return (await entry.getData(new TextWriter(), { checkSignature: true })).trim();
    }
    return null;
  } finally {
    await zip.close();
  }
}

export async function readPublishedNotes(author: PackagesAuthor, key: string) {
  const stem = resolvePackContentStem(key);
  if (!stem) return null;
  const bucket = author.r2Bucket?.trim() || process.env.R2_BUCKET?.trim() || getR2Bucket();
  const manifest = await objectText(bucket, `${stem}/manifest.json`, 16 * 1024 * 1024);
  const files = manifest ? normalizePackManifest(JSON.parse(manifest)) : null;
  const pack = files && [...files.keys()].find(file => packFile.test(file));
  const folder = pack ? pack.slice(0, pack.lastIndexOf("/") + 1) : "";
  for (const name of logNames) {
    const relative = folder + name;
    if (files && !files.has(relative)) continue;
    const text = await objectText(bucket, `${stem}/${relative}`, maxNotes);
    if (text !== null) return text;
  }
  return /\.zip$/i.test(key) ? archiveNotes(bucket, key) : null;
}

let ready = false;
async function ensureHistory() {
  if (ready) return;
  await getPool().query(`CREATE TABLE IF NOT EXISTS spunkram_pack_history (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    project_id BIGINT UNSIGNED NOT NULL,
    version VARCHAR(64) NOT NULL,
    notes MEDIUMTEXT NOT NULL,
    UNIQUE KEY pack_version (project_id, version)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  ready = true;
}

export async function publishWithNotes(
  projectId: number, version: string, notes: string,
  update: (connection: PoolConnection) => Promise<void>,
) {
  await ensureHistory();
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    await update(connection);
    await connection.query(
      `INSERT INTO spunkram_pack_history (project_id, version, notes) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE notes = ?`, [projectId, version, notes, notes],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function packHistory(projectId: number) {
  await ensureHistory();
  const [rows] = await getPool().query<RowDataPacket[]>(
    "SELECT version, notes FROM spunkram_pack_history WHERE project_id = ? ORDER BY id DESC",
    [projectId],
  );
  return rows;
}
