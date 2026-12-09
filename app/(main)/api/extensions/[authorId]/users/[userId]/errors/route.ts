import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { getCepClientByAuthorId } from "@/lib/cep-client-registry";
import { listExtensionUserErrors } from "@/lib/cep-error-reports";
import { getPackagesAuthorById, isPackagesAdmin } from "@/lib/packages-admin";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ authorId: string; userId: string }> },
) {
  const session = await getSessionUser();
  if (!session || !isPackagesAdmin(session.email)) {
    return NextResponse.json({ error: "FORBIDDEN" }, { status: 403 });
  }

  const { authorId: rawAuthorId, userId: rawUserId } = await params;
  const authorId = Number(rawAuthorId);
  const userId = Number(rawUserId);
  const client = getCepClientByAuthorId(authorId)?.client;
  if (!client || !Number.isSafeInteger(userId) || userId < 1) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  const occurredAt = req.nextUrl.searchParams.get("before");
  const rawId = req.nextUrl.searchParams.get("beforeId");
  const id = Number(rawId);
  const before = occurredAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(occurredAt)
    && Number.isSafeInteger(id) && id > 0
    && new Date(occurredAt).toJSON() === occurredAt
    ? { occurred_at: occurredAt, id }
    : null;
  if ((occurredAt !== null || rawId !== null) && !before) {
    return NextResponse.json({ error: "INVALID_CURSOR" }, { status: 400 });
  }

  try {
    if (!(await getPackagesAuthorById(authorId))) {
      return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
    }
    return NextResponse.json(await listExtensionUserErrors(userId, client, before), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[extensions/users/errors GET]", error);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
