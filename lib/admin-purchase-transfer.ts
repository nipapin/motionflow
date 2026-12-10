import "server-only";

import { createHash } from "node:crypto";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db";
import type { AdminPurchaseTransferPreview } from "@/lib/admin-users-shared";

type Selection = {
  sourceUserId: number;
  targetUserId: number;
  purchaseId: number | null;
};

type TransferErrorCode =
  | "SAME_ACCOUNT"
  | "SOURCE_NOT_FOUND"
  | "TARGET_NOT_FOUND"
  | "PURCHASE_NOT_FOUND"
  | "NO_PURCHASES"
  | "SELECTION_CHANGED";

export class AdminPurchaseTransferError extends Error {
  constructor(readonly code: TransferErrorCode) {
    super(code);
  }
}

async function readSelection(db: Pool | PoolConnection, selection: Selection, lock: boolean) {
  const { sourceUserId, targetUserId, purchaseId } = selection;
  if (sourceUserId === targetUserId) throw new AdminPurchaseTransferError("SAME_ACCOUNT");

  const forUpdate = lock ? " FOR UPDATE" : "";
  type UserRow = RowDataPacket & AdminPurchaseTransferPreview["source"];
  const [accounts] = await db.execute<UserRow[]>(
    `SELECT id, name, email FROM users WHERE id IN (?, ?) ORDER BY id${forUpdate}`,
    [sourceUserId, targetUserId],
  );
  const source = accounts.find((account) => Number(account.id) === sourceUserId);
  const target = accounts.find((account) => Number(account.id) === targetUserId);
  if (!source) throw new AdminPurchaseTransferError("SOURCE_NOT_FOUND");
  if (!target) throw new AdminPurchaseTransferError("TARGET_NOT_FOUND");

  type PurchaseRow = RowDataPacket & { id: string };
  const [purchases] = await db.execute<PurchaseRow[]>(
    `SELECT CAST(id AS CHAR) AS id FROM sold_items
     WHERE buyer_id = ?${purchaseId === null ? "" : " AND id = CAST(? AS UNSIGNED)"}
     ORDER BY sold_items.id`,
    purchaseId === null ? [sourceUserId] : [sourceUserId, String(purchaseId)],
  );
  if (purchases.length === 0) {
    throw new AdminPurchaseTransferError(purchaseId === null ? "NO_PURCHASES" : "PURCHASE_NOT_FOUND");
  }

  const preview: AdminPurchaseTransferPreview = {
    source: { id: sourceUserId, name: source.name, email: source.email },
    target: { id: targetUserId, name: target.name, email: target.email },
    purchaseId,
    purchaseCount: purchases.length,
    snapshot: createHash("sha256")
      .update(JSON.stringify([source, target, purchaseId, purchases]))
      .digest("hex"),
  };
  return { preview, purchaseIds: purchases.map(({ id }) => id) };
}

export async function previewAdminPurchaseTransfer(selection: Selection) {
  return (await readSelection(getPool(), selection, false)).preview;
}

export async function transferAdminPurchases(
  selection: Selection,
  snapshot: string,
  adminUserId: number,
): Promise<number> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const { preview, purchaseIds } = await readSelection(conn, selection, true);
    if (preview.snapshot !== snapshot) throw new AdminPurchaseTransferError("SELECTION_CHANGED");

    for (let offset = 0; offset < purchaseIds.length; offset += 500) {
      const batch = purchaseIds.slice(offset, offset + 500);
      const [result] = await conn.execute<ResultSetHeader>(
        `UPDATE sold_items SET buyer_id = ?
         WHERE buyer_id = ? AND id IN (${batch.map(() => "CAST(? AS UNSIGNED)").join(",")})`,
        [selection.targetUserId, selection.sourceUserId, ...batch],
      );
      if (result.affectedRows !== batch.length) {
        throw new AdminPurchaseTransferError("SELECTION_CHANGED");
      }
    }

    const from = selection.sourceUserId;
    const to = selection.targetUserId;
    const audit = (before: string | null, after: string | null) => JSON.stringify({
      purchase_buyer_id: { before: from, after: to },
      purchases_transferred: { before, after },
    });
    const ids = purchaseIds.join(", ");
    await conn.execute(
      `INSERT INTO user_account_audit (user_id, actor_user_id, source, action, changes, created_at)
       VALUES (?, ?, 'admin.users', 'updated', ?, UTC_TIMESTAMP(3)),
              (?, ?, 'admin.users', 'updated', ?, UTC_TIMESTAMP(3))`,
      [from, adminUserId, audit(ids, null), to, adminUserId, audit(null, ids)],
    );
    await conn.commit();
    return purchaseIds.length;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}
