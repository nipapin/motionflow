import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";
import { publishCepDeviceRevoked, publishCepDeviceRotated } from "@/lib/cep-events";
import {
  findReusableOccupiedDevice,
  parseDeviceFingerprint,
  type CepDeviceFingerprint,
} from "@/lib/cep-device-identity";

export type { CepDeviceFingerprint };

/**
 * CEP (Adobe extension) device-code auth.
 *
 * Flow (see CEP/spunkram-library/docs/BACKEND_CEP_API.md):
 *   1. Panel: POST /api/cep/auth/device        → cep_auth_sessions row + short code
 *   2. Browser: /spunkram?code=… (session) → login modal if needed → allow/deny
 *   3. Panel:  POST /api/cep/auth/token (poll) → one-time token claim (claimAuthToken)
 *   4. Panel:  Authorization: Bearer <token>   → resolveCepBearerUser on every CEP route
 *
 * Tokens are opaque (`mfcep_…`), stored only as SHA-256 hashes in cep_devices.
 * Revoking a device invalidates its token; the next /me returns 401.
 */

const DEVICES_TABLE = "cep_devices";
const SESSIONS_TABLE = "cep_auth_sessions";

export const DEVICE_CODE_TTL_SECONDS = 300;
export const DEVICE_CODE_POLL_INTERVAL_SECONDS = 3;

/** Max simultaneously signed-in CEP devices per user. */
export function cepDeviceLimit(): number {
  const n = Number(process.env.CEP_DEVICE_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3;
}

let schemaEnsured = false;

/** Lazily create the tables on first use (same DDL as db/migrations/2026_08_01_cep_auth_devices.sql). */
async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  const pool = getPool();
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`${DEVICES_TABLE}\` (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
       user_id BIGINT UNSIGNED NOT NULL,
       token_hash CHAR(64) NOT NULL,
       user_fingerprint TEXT NULL,
       name VARCHAR(191) NULL,
       ip VARCHAR(45) NULL,
       client VARCHAR(64) NOT NULL DEFAULT 'spunkram-cep',
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       last_seen_at DATETIME NULL,
       revoked_at DATETIME NULL,
       PRIMARY KEY (id),
       UNIQUE KEY uq_cep_devices_token_hash (token_hash),
       KEY idx_cep_devices_user (user_id)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  );
  await pool.query(
    `CREATE TABLE IF NOT EXISTS \`${SESSIONS_TABLE}\` (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
       code VARCHAR(16) NOT NULL,
       status VARCHAR(16) NOT NULL DEFAULT 'pending',
       usp TEXT NULL,
       device_json TEXT NULL,
       client VARCHAR(64) NOT NULL DEFAULT 'spunkram-cep',
       ip VARCHAR(45) NULL,
       user_id BIGINT UNSIGNED NULL,
       device_id BIGINT UNSIGNED NULL,
       -- SHA-256 of the panel-only device_code (never leave the panel / start response)
       device_code_hash CHAR(64) NULL,
       token_plain VARCHAR(128) NULL,
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       expires_at DATETIME NOT NULL,
       claimed_at DATETIME NULL,
       PRIMARY KEY (id),
       UNIQUE KEY uq_cep_auth_sessions_code (code),
       KEY idx_cep_auth_sessions_created (created_at)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  );
  // Older installs created the table without device_code_hash — add if missing.
  try {
    await pool.query(
      `ALTER TABLE \`${SESSIONS_TABLE}\` ADD COLUMN device_code_hash CHAR(64) NULL AFTER device_id`,
    );
  } catch {
    /* column already exists */
  }
  schemaEnsured = true;
}

/** Client IP behind Cloudflare / reverse proxies (mirrors lib/contact-requests.ts). */
export function cepClientIp(headers: Headers): string | null {
  const candidates = [
    headers.get("cf-connecting-ip"),
    headers.get("true-client-ip"),
    headers.get("x-real-ip"),
    headers.get("x-client-ip"),
  ];
  for (const v of candidates) {
    if (v && v.trim()) return v.trim().slice(0, 45);
  }
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first ? first.slice(0, 45) : null;
}

/** No 0/O/1/I to keep the code easy to retype from the panel. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

function generateToken(): { token: string; hash: string } {
  const token = `mfcep_${randomBytes(32).toString("hex")}`;
  return { token, hash: hashToken(token) };
}

/** Panel-only secret returned once from POST /auth/device; required to claim the token. */
function generateDeviceCode(): { deviceCode: string; hash: string } {
  const deviceCode = `mfdev_${randomBytes(32).toString("hex")}`;
  return { deviceCode, hash: hashToken(deviceCode) };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a, "hex");
    const bb = Buffer.from(b, "hex");
    if (ba.length !== bb.length || ba.length === 0) return false;
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(t)) return null;
  return t;
}

export function normalizeDeviceCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!/^mfdev_[a-f0-9]{64}$/i.test(t)) return null;
  return t;
}

type SessionRow = RowDataPacket & {
  id: number;
  code: string;
  status: string;
  usp: string | null;
  device_json: string | null;
  client: string;
  ip: string | null;
  user_id: number | null;
  device_id: number | null;
  device_code_hash: string | null;
  token_plain: string | null;
  created_at: string;
  expires_at: string;
  claimed_at: string | null;
  /** Computed in SELECT: 1 when expires_at < NOW(). */
  is_expired?: number;
};

type DeviceRow = RowDataPacket & {
  id: number;
  user_id: number;
  user_fingerprint: string | null;
  name: string | null;
  ip: string | null;
  client: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
};

// ---------------------------------------------------------------------------
// Auth sessions (device-code flow)
// ---------------------------------------------------------------------------

export async function createAuthSession(input: {
  usp?: string | null;
  device?: CepDeviceFingerprint | null;
  client?: string | null;
  ip?: string | null;
}): Promise<{
  code: string;
  deviceCode: string;
  expiresIn: number;
  interval: number;
}> {
  await ensureSchema();
  const pool = getPool();
  const client = (input.client ?? "spunkram-cep").slice(0, 64);
  const deviceJson = input.device ? JSON.stringify(input.device) : null;
  const { deviceCode, hash: deviceCodeHash } = generateDeviceCode();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateCode();
    try {
      await pool.execute<ResultSetHeader>(
        `INSERT INTO \`${SESSIONS_TABLE}\`
           (code, status, usp, device_json, client, ip, device_code_hash, expires_at)
         VALUES (?, 'pending', ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))`,
        [
          code,
          input.usp ?? null,
          deviceJson,
          client,
          input.ip ?? null,
          deviceCodeHash,
          DEVICE_CODE_TTL_SECONDS,
        ],
      );
      return {
        code,
        deviceCode,
        expiresIn: DEVICE_CODE_TTL_SECONDS,
        interval: DEVICE_CODE_POLL_INTERVAL_SECONDS,
      };
    } catch (err) {
      const dup =
        err instanceof Error && "code" in err && err.code === "ER_DUP_ENTRY";
      if (!dup) throw err;
    }
  }
  throw new Error("Could not allocate a unique device code");
}

export type AuthSessionInfo = {
  id: number;
  code: string;
  status: "pending" | "complete" | "denied" | "expired" | "device_limit";
  device: CepDeviceFingerprint | null;
  client: string;
  userId: number | null;
};

async function fetchSessionByCode(code: string, tx?: PoolConnection): Promise<SessionRow | null> {
  if (!tx) await ensureSchema();
  const [rows] = await (tx ?? getPool()).execute<SessionRow[]>(
    `SELECT *, (expires_at < NOW()) AS is_expired
     FROM \`${SESSIONS_TABLE}\` WHERE code = ? LIMIT 1${tx ? " FOR UPDATE" : ""}`,
    [code],
  );
  return rows[0] ?? null;
}

function effectiveStatus(row: SessionRow): AuthSessionInfo["status"] {
  if (
    (row.status === "pending" || row.status === "device_limit") &&
    Number(row.is_expired) === 1
  ) {
    return "expired";
  }
  if (
    row.status === "complete" ||
    row.status === "denied" ||
    row.status === "expired" ||
    row.status === "device_limit"
  ) {
    return row.status as AuthSessionInfo["status"];
  }
  return "pending";
}

function parseFingerprint(json: string | null): CepDeviceFingerprint | null {
  return parseDeviceFingerprint(json);
}

/** Session info for the /cep/login confirmation page. */
export async function getAuthSessionInfo(
  code: string,
): Promise<AuthSessionInfo | null> {
  const row = await fetchSessionByCode(code);
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    status: effectiveStatus(row),
    device: parseFingerprint(row.device_json),
    client: row.client,
    userId: row.user_id,
  };
}

export type ApproveResult =
  | { ok: true; status: "complete" | "device_limit" }
  | { ok: false; error: "INVALID_CODE" | "CODE_EXPIRED" };

type DeviceChange =
  | { kind: "rotated"; userId: number; deviceId: number; source: "login"; match: "mac" }
  | { kind: "revoked"; userId: number; deviceId: number; source: "admin" | "replace_device" }
  | { kind: "revoked"; userId: number; deviceId: number; source: "cep"; actorDeviceId: number; reason: PanelRevokeReason };

type Notify = (change: DeviceChange) => void;

/**
 * Lock the login code (if applicable), then the user, then mutate their seats.
 * The user row serializes distinct codes even when the account has no seats.
 * A failed final transition, including expiry, rolls back the entire change.
 */
async function mutateDevices<T extends { ok: boolean }>(
  work: (tx: PoolConnection, notify: Notify) => Promise<T>,
): Promise<T> {
  await ensureSchema();
  const tx = await getPool().getConnection();
  let change: DeviceChange | undefined;
  let result: T;
  try {
    await tx.beginTransaction();
    result = await work(tx, (event) => { change = event; });
    if (result.ok) await tx.commit();
    else await tx.rollback();
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.release();
  }

  // Never send an event for a rolled-back change, or hold a DB lock for Redis.
  if (result.ok && change) {
    console.log("[cep-auth] device change", change);
    if (change.kind === "rotated") void publishCepDeviceRotated(change);
    else void publishCepDeviceRevoked(change);
  }
  return result;
}

async function insertDevice(
  tx: PoolConnection,
  row: SessionRow,
  userId: number,
  hash: string,
): Promise<number> {
  const [res] = await tx.execute<ResultSetHeader>(
    `INSERT INTO \`${DEVICES_TABLE}\`
       (user_id, token_hash, user_fingerprint, name, ip, client, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW())`,
    [userId, hash, row.device_json, parseFingerprint(row.device_json)?.user?.slice(0, 191) ?? null,
      row.ip, row.client],
  );
  return res.insertId;
}

/** Approve once. Only an exact MAC match may reuse an occupied seat. */
export async function approveAuthSession(
  code: string,
  userId: number,
  approverIp?: string | null,
): Promise<ApproveResult> {
  return mutateDevices<ApproveResult>(async (tx, notify) => {
    const row = await fetchSessionByCode(code, tx);
    if (!row) return { ok: false, error: "INVALID_CODE" };
    const status = effectiveStatus(row);
    if (status === "expired") return { ok: false, error: "CODE_EXPIRED" };
    if (status !== "pending" || !(await loadUserBasic(userId, tx))) {
      return { ok: false, error: "INVALID_CODE" };
    }

    const fingerprint = parseFingerprint(row.device_json);
    const occupied = await listActiveDevicesForUserClient(tx, userId, row.client);
    const existing = findReusableOccupiedDevice(fingerprint, occupied);
    if (!existing && occupied.length >= cepDeviceLimit()) {
      const [upd] = await tx.execute<ResultSetHeader>(
        `UPDATE \`${SESSIONS_TABLE}\` SET status = 'device_limit', user_id = ?
         WHERE id = ? AND status = 'pending' AND expires_at >= NOW()`,
        [userId, row.id],
      );
      return upd.affectedRows === 1
        ? { ok: true, status: "device_limit" }
        : { ok: false, error: "CODE_EXPIRED" };
    }

    const { token, hash } = generateToken();
    let deviceId: number;
    if (existing) {
      deviceId = existing.id;
      const [update] = await tx.execute<ResultSetHeader>(
        `UPDATE \`${DEVICES_TABLE}\`
         SET token_hash = ?, user_fingerprint = ?, name = ?, ip = ?, last_seen_at = NOW()
         WHERE id = ? AND user_id = ? AND client = ? AND revoked_at IS NULL`,
        [hash, row.device_json, fingerprint?.user?.slice(0, 191) ?? existing.name,
          approverIp ?? row.ip, deviceId, userId, row.client],
      );
      if (update.affectedRows !== 1) return { ok: false, error: "INVALID_CODE" };
      notify({ kind: "rotated", userId, deviceId, source: "login", match: "mac" });
    } else {
      deviceId = await insertDevice(tx, row, userId, hash);
    }

    const [upd] = await tx.execute<ResultSetHeader>(
      `UPDATE \`${SESSIONS_TABLE}\`
       SET status = 'complete', user_id = ?, device_id = ?, token_plain = ?
       WHERE id = ? AND status = 'pending' AND expires_at >= NOW()`,
      [userId, deviceId, token, row.id],
    );
    return upd.affectedRows === 1
      ? { ok: true, status: "complete" }
      : { ok: false, error: "CODE_EXPIRED" };
  });
}

export async function denyAuthSession(code: string): Promise<boolean> {
  const pool = getPool();
  await ensureSchema();
  const [res] = await pool.execute<ResultSetHeader>(
    `UPDATE \`${SESSIONS_TABLE}\` SET status = 'denied'
     WHERE code = ? AND status IN ('pending', 'device_limit')`,
    [code],
  );
  return res.affectedRows > 0;
}

export type DeviceLimitListItem = {
  id: string;
  ip: string;
  user_fingerprint: string;
  name?: string;
  last_seen_at: string | null;
};

export type ClaimResult =
  | { status: "pending" }
  | { status: "expired" | "denied"; message: string }
  | {
      status: "device_limit";
      devices: DeviceLimitListItem[];
      device_limit: number;
      message: string;
    }
  | {
      status: "complete";
      token: string;
      user: { id: number; email: string; name: string };
    };

function toIsoDate(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/** Poll handler for POST /api/cep/auth/token. Requires the panel-only device_code. */
export async function claimAuthToken(
  code: string,
  deviceCode: string,
): Promise<ClaimResult> {
  const row = await fetchSessionByCode(code);
  if (!row) return { status: "expired", message: "Code expired" };

  if (!row.device_code_hash || !hashesEqual(row.device_code_hash, hashToken(deviceCode))) {
    return { status: "expired", message: "Invalid device code" };
  }

  const status = effectiveStatus(row);
  if (status === "pending") return { status: "pending" };
  if (status === "denied") return { status: "denied", message: "User denied" };
  if (status === "expired") return { status: "expired", message: "Code expired" };

  if (status === "device_limit") {
    if (!row.user_id) {
      return { status: "expired", message: "Code expired" };
    }
    const devices = await listDevicesForLimitPicker(row.user_id, row.client);
    return {
      status: "device_limit",
      devices,
      device_limit: cepDeviceLimit(),
      message:
        "Device limit reached. Revoke another device to continue signing in.",
    };
  }

  // A later approval may already have rotated this seat. Only a still-current
  // token can be consumed, and one atomic UPDATE chooses the winning poll.
  if (!row.token_plain || !row.user_id || !row.device_id) {
    return { status: "expired", message: "Code already used" };
  }
  const user = await loadUserBasic(row.user_id);
  if (!user) return { status: "expired", message: "User not found" };
  const [upd] = await getPool().execute<ResultSetHeader>(
    `UPDATE \`${SESSIONS_TABLE}\`
     SET token_plain = NULL, claimed_at = NOW()
     WHERE id = ? AND status = 'complete' AND token_plain IS NOT NULL AND claimed_at IS NULL
       AND EXISTS (
         SELECT 1 FROM \`${DEVICES_TABLE}\`
         WHERE id = ? AND user_id = ? AND client = ? AND token_hash = ? AND revoked_at IS NULL
       )`,
    [row.id, row.device_id, row.user_id, row.client, hashToken(row.token_plain)],
  );
  if (upd.affectedRows !== 1) return { status: "expired", message: "Code already used" };
  return { status: "complete", token: row.token_plain, user };
}

async function listDevicesForLimitPicker(
  userId: number,
  client: string,
): Promise<DeviceLimitListItem[]> {
  await ensureSchema();
  const clientId = client.trim();
  if (!clientId) return [];
  const pool = getPool();
  const [rows] = await pool.execute<DeviceRow[]>(
    `SELECT * FROM \`${DEVICES_TABLE}\`
     WHERE user_id = ? AND revoked_at IS NULL AND client = ?
     ORDER BY COALESCE(last_seen_at, created_at) DESC, id DESC`,
    [userId, clientId],
  );
  return rows.map((r) => ({
    id: `dev_${r.id}`,
    ip: r.ip ?? "",
    user_fingerprint: r.user_fingerprint ?? "",
    name: r.name ?? undefined,
    last_seen_at: toIsoDate(r.last_seen_at),
  }));
}

export type ReplaceDeviceResult =
  | {
      ok: true;
      token: string;
      user: { id: number; email: string; name: string };
    }
  | {
      ok: false;
      error:
        | "INVALID_CODE"
        | "CODE_EXPIRED"
        | "INVALID_DEVICE"
        | "NOT_DEVICE_LIMIT";
      message: string;
    };

/**
 * Complete a device_limit login by revoking one existing device and creating
 * a slot for the pending panel.
 */
export async function replaceDeviceForAuthSession(opts: {
  code: string;
  deviceCode: string;
  revokeDeviceId: number;
}): Promise<ReplaceDeviceResult> {
  return mutateDevices<ReplaceDeviceResult>(async (tx, notify) => {
    const row = await fetchSessionByCode(opts.code, tx);
    if (!row?.device_code_hash || !hashesEqual(row.device_code_hash, hashToken(opts.deviceCode))) {
      return { ok: false, error: "INVALID_CODE", message: "Invalid code" };
    }
    const status = effectiveStatus(row);
    if (status === "expired") {
      return { ok: false, error: "CODE_EXPIRED", message: "Code expired" };
    }
    if (status !== "device_limit" || !row.user_id) {
      return {
        ok: false,
        error: "NOT_DEVICE_LIMIT",
        message: "This sign-in is not waiting for a device revoke",
      };
    }

    const userId = Number(row.user_id);
    const user = await loadUserBasic(userId, tx);
    if (!user) return { ok: false, error: "CODE_EXPIRED", message: "User not found" };
    const occupied = await listActiveDevicesForUserClient(tx, userId, row.client);
    // The picker can be stale if a different panel made room meanwhile.
    // Do not revoke an extra device in that case.
    if (occupied.length !== cepDeviceLimit() ||
        findReusableOccupiedDevice(parseFingerprint(row.device_json), occupied)) {
      return { ok: false, error: "INVALID_DEVICE", message: "Device list changed. Restart sign-in." };
    }
    const revoked = await markDeviceRevoked(tx, userId, opts.revokeDeviceId, row.client);
    if (!revoked) {
      return { ok: false, error: "INVALID_DEVICE", message: "Device not found or already revoked" };
    }

    const { token, hash } = generateToken();
    const deviceId = await insertDevice(tx, row, userId, hash);
    // This request receives the token directly. No concurrent poll can claim it.
    const [upd] = await tx.execute<ResultSetHeader>(
      `UPDATE \`${SESSIONS_TABLE}\`
       SET status = 'complete', device_id = ?, token_plain = NULL, claimed_at = NOW()
       WHERE id = ? AND status = 'device_limit' AND expires_at >= NOW()`,
      [deviceId, row.id],
    );
    if (upd.affectedRows !== 1) {
      return { ok: false, error: "CODE_EXPIRED", message: "Code expired" };
    }
    notify({ kind: "revoked", source: "replace_device", userId, deviceId: opts.revokeDeviceId });
    return { ok: true, token, user };
  });
}

// ---------------------------------------------------------------------------
// Devices / Bearer tokens
// ---------------------------------------------------------------------------

type UserBasicRow = RowDataPacket & { id: number; email: string; name: string };

async function loadUserBasic(
  userId: number,
  tx?: PoolConnection,
): Promise<{ id: number; email: string; name: string } | null> {
  const [rows] = await (tx ?? getPool()).execute<UserBasicRow[]>(
    `SELECT id, email, name FROM users WHERE id = ? LIMIT 1${tx ? " FOR UPDATE" : ""}`,
    [userId],
  );
  const u = rows[0];
  if (!u) return null;
  return { id: Number(u.id), email: u.email, name: u.name ?? "" };
}

/** Read the seats only after locking the user; no earlier consistent read in this transaction. */
async function listActiveDevicesForUserClient(
  tx: PoolConnection,
  userId: number,
  client: string,
): Promise<DeviceRow[]> {
  const [rows] = await tx.execute<DeviceRow[]>(
    `SELECT id, name, user_fingerprint FROM \`${DEVICES_TABLE}\`
     WHERE user_id = ? AND revoked_at IS NULL AND client = ?
     ORDER BY COALESCE(last_seen_at, created_at) DESC, id DESC`,
    [userId, client],
  );
  return rows;
}

export type CepBearerUser = {
  id: number;
  email: string;
  name: string;
  deviceId: number;
  /** CEP client id from device registry (e.g. spunkram-cep). */
  client: string;
};

/**
 * Resolve `Authorization: Bearer mfcep_…` to a user + device.
 * Returns null for missing/invalid/revoked tokens.
 */
export async function resolveCepBearerUser(
  authorizationHeader: string | null | undefined,
): Promise<CepBearerUser | null> {
  const token = bearerTokenFromHeader(authorizationHeader);
  if (!token) return null;
  return resolveCepToken(token);
}

/**
 * Resolve a raw `mfcep_…` token (WS auth frame, etc.).
 */
export async function resolveCepToken(
  token: string | null | undefined,
): Promise<CepBearerUser | null> {
  if (!token || !token.startsWith("mfcep_")) return null;
  await ensureSchema();

  const pool = getPool();
  type JoinedRow = RowDataPacket & {
    device_id: number;
    user_id: number;
    email: string;
    name: string;
    client: string;
  };
  const hash = hashToken(token);
  const [rows] = await pool.execute<JoinedRow[]>(
    `SELECT d.id AS device_id, u.id AS user_id, u.email, u.name, d.client
     FROM \`${DEVICES_TABLE}\` d
     JOIN users u ON u.id = d.user_id
     WHERE d.token_hash = ? AND d.revoked_at IS NULL
     LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (!row) return null;

  void pool
    .execute(
      `UPDATE \`${DEVICES_TABLE}\` SET last_seen_at = NOW()
       WHERE id = ? AND token_hash = ? AND revoked_at IS NULL`,
      [row.device_id, hash],
    )
    .catch(() => {});

  return {
    id: Number(row.user_id),
    email: row.email,
    name: row.name ?? "",
    deviceId: Number(row.device_id),
    client: String(row.client || "spunkram-cep"),
  };
}

/** Extract the raw token from an Authorization header; only accepts CEP tokens. */
export function bearerTokenFromHeader(
  header: string | null | undefined,
): string | null {
  if (typeof header !== "string") return null;
  if (!/^Bearer\s/i.test(header)) return null;
  const value = header.slice(6).trimStart();
  if (/[\r\n\u2028\u2029]/.test(value)) return null;
  const token = value.trimEnd();
  if (!token || !token.startsWith("mfcep_")) return null;
  return token;
}

export type CepDeviceListItem = {
  id: string;
  ip: string;
  user_fingerprint: string;
  name?: string;
  current?: boolean;
};

export async function listDevicesForUser(
  userId: number,
  currentDeviceId?: number,
  /** When set, only this CEP client (so Gal does not list Spunkram sessions). */
  client?: string,
): Promise<CepDeviceListItem[]> {
  await ensureSchema();
  const pool = getPool();
  const clientId = client?.trim();
  const [rows] = clientId
    ? await pool.execute<DeviceRow[]>(
        `SELECT * FROM \`${DEVICES_TABLE}\`
         WHERE user_id = ? AND revoked_at IS NULL AND client = ?
         ORDER BY id ASC`,
        [userId, clientId],
      )
    : await pool.execute<DeviceRow[]>(
        `SELECT * FROM \`${DEVICES_TABLE}\`
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY id ASC`,
        [userId],
      );
  return rows.map((r) => ({
    id: `dev_${r.id}`,
    ip: r.ip ?? "",
    user_fingerprint: r.user_fingerprint ?? "",
    name: r.name ?? undefined,
    current: currentDeviceId != null ? r.id === currentDeviceId : undefined,
  }));
}

/** Accepts both `dev_123` (API shape) and bare numeric ids. */
export function parseDeviceId(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(?:dev_)?(\d+)$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function markDeviceRevoked(
  tx: PoolConnection,
  userId: number,
  deviceId: number,
  client?: string,
): Promise<boolean> {
  const [res] = await tx.execute<ResultSetHeader>(
    `UPDATE \`${DEVICES_TABLE}\` SET revoked_at = NOW()
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL${client ? " AND client = ?" : ""}`,
    client ? [deviceId, userId, client] : [deviceId, userId],
  );
  return res.affectedRows === 1;
}

/** Trusted administrative action after the caller has checked author access. */
export async function revokeDevice(
  userId: number,
  deviceId: number,
  client?: string,
): Promise<boolean> {
  const result = await mutateDevices(async (tx, notify) => {
    if (!(await loadUserBasic(userId, tx))) return { ok: false };
    const ok = await markDeviceRevoked(tx, userId, deviceId, client);
    if (ok) notify({ kind: "revoked", source: "admin", userId, deviceId });
    return { ok };
  });
  return result.ok;
}

type PanelRevokeReason = "logout" | "remove_account" | "device_list" | "unspecified";
type PanelRevokeResult = { ok: true } | { ok: false; error: "UNAUTHORIZED" | "INVALID_DEVICE" };

/** Recheck the actor under the same lock as rotation, including self-logout. */
export async function revokeDeviceForBearer(
  actor: CepBearerUser,
  authorization: string | null,
  deviceId: number,
  reportedReason: unknown,
): Promise<PanelRevokeResult> {
  const token = bearerTokenFromHeader(authorization);
  if (!token || !actor.client) return { ok: false, error: "UNAUTHORIZED" };
  const reason = reportedReason === "logout" || reportedReason === "remove_account" ||
    reportedReason === "device_list" ? reportedReason : "unspecified";
  return mutateDevices<PanelRevokeResult>(async (tx, notify) => {
    if (!(await loadUserBasic(actor.id, tx))) return { ok: false, error: "UNAUTHORIZED" };
    const [current] = await tx.execute<RowDataPacket[]>(
      `SELECT id FROM \`${DEVICES_TABLE}\`
       WHERE id = ? AND user_id = ? AND client = ? AND token_hash = ? AND revoked_at IS NULL
       FOR UPDATE`,
      [actor.deviceId, actor.id, actor.client, hashToken(token)],
    );
    if (!current.length) return { ok: false, error: "UNAUTHORIZED" };
    if (!(await markDeviceRevoked(tx, actor.id, deviceId, actor.client))) {
      return { ok: false, error: "INVALID_DEVICE" };
    }
    notify({ kind: "revoked", source: "cep", reason, userId: actor.id, actorDeviceId: actor.deviceId, deviceId });
    return { ok: true };
  });
}
