import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { isAffiliateAdmin } from "@/lib/affiliate/admin";
import {
  AdminPurchaseTransferError,
  previewAdminPurchaseTransfer,
  transferAdminPurchases,
} from "@/lib/admin-purchase-transfer";
import { adminPurchaseTransferSchema } from "@/lib/validations/admin-users";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSessionUser();
  if (!session || !isAffiliateAdmin(session)) {
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
  }

  const { id } = await params;
  const sourceUserId = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(sourceUserId) || sourceUserId <= 0) {
    return NextResponse.json({ error: "INVALID_SOURCE" }, { status: 400 });
  }
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 415 });
  }
  const parsed = adminPurchaseTransferSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400 });
  }

  const { targetUserId, purchaseId } = parsed.data;
  const selection = { sourceUserId, targetUserId, purchaseId };
  try {
    if (parsed.data.action === "preview") {
      return NextResponse.json({ preview: await previewAdminPurchaseTransfer(selection) });
    }
    const transferred = await transferAdminPurchases(selection, parsed.data.snapshot, session.id);
    return NextResponse.json({ transferred });
  } catch (error) {
    if (error instanceof AdminPurchaseTransferError) {
      const status = error.code.endsWith("_NOT_FOUND") ? 404 : error.code === "SAME_ACCOUNT" ? 400 : 409;
      return NextResponse.json({ error: error.code }, { status });
    }
    const code = (error as { code?: string } | null)?.code;
    if (code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT") {
      return NextResponse.json({ error: "SELECTION_CHANGED" }, { status: 409 });
    }
    console.error("[admin purchase transfer]", error);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
