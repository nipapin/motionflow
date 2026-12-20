import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { isAffiliateAdmin } from "@/lib/affiliate/admin";
import {
  AdminUserGrantError,
  grantAdminUserPurchase,
} from "@/lib/admin-user-grants";
import { adminUserGrantPurchaseSchema } from "@/lib/validations/admin-users";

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

  const userId = Number((await params).id);
  if (!Number.isInteger(userId) || userId <= 0) {
    return NextResponse.json({ error: "MISSING_PARAMS" }, { status: 400 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 });
  }

  const parsed = adminUserGrantPurchaseSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "VALIDATION_FAILED", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const result = await grantAdminUserPurchase({
      ...parsed.data,
      userId,
      adminUserId: session.id,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof AdminUserGrantError) {
      if (err.code === "NOT_FOUND" || err.code === "ITEM_NOT_FOUND") {
        return NextResponse.json({ error: err.code }, { status: 404 });
      }
      if (err.code === "LICENSE_UNAVAILABLE") {
        return NextResponse.json({ error: err.code }, { status: 400 });
      }
    }
    console.error("[admin/users purchases POST]", err);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
