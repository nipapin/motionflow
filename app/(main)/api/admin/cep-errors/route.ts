import { NextRequest, NextResponse } from "next/server";
import { isAffiliateAdmin } from "@/lib/affiliate/admin";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { readBatch, saveReview } from "@/lib/cep-error-reviews";
import { reviewLabels } from "@/lib/cep-errors-shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });

export async function GET(req: NextRequest) {
  if (!isAffiliateAdmin(await getSessionUser())) return json({ error: "Forbidden" }, 403);
  const params = req.nextUrl.searchParams;
  const from = params.get("from") ?? "2026-12-11";
  const before = params.has("before") ? Number(params.get("before")) : undefined;
  const date = new Date(from + "T00:00:00Z");
  if (
    !/^20\d\d-\d\d-\d\d$/.test(from) ||
    !Number.isFinite(date.getTime()) ||
    !date.toISOString().startsWith(from) ||
    (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))
  )
    return json({ error: "Invalid filter" }, 400);
  // Calendar days in Kaliningrad (UTC+2). The reporting API stores UTC DATETIME.
  const since = new Date(date.getTime() - 7200000).toISOString().slice(0, 19).replace("T", " ");
  try {
    return json(await readBatch(since, before));
  } catch {
    return json({ error: "Could not load CEP errors" }, 503);
  }
}

export async function POST(req: NextRequest) {
  if (!isAffiliateAdmin(await getSessionUser())) return json({ error: "Forbidden" }, 403);
  const protocol = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.nextUrl.protocol.slice(0, -1);
  const origin = protocol + "://" + (req.headers.get("host") || req.nextUrl.host);
  if (!["http", "https"].includes(protocol) || req.headers.get("origin") !== origin)
    return json({ error: "Forbidden" }, 403);
  const body = await req.json().catch(() => null);
  if (
    typeof body?.code !== "string" ||
    body.code.length > 128 ||
    typeof body.status !== "string" ||
    !Object.hasOwn(reviewLabels, body.status) ||
    typeof body.note !== "string" ||
    body.note.length > 1000 ||
    !Number.isSafeInteger(body.throughId) ||
    body.throughId <= 0 ||
    !Number.isSafeInteger(body.revision) ||
    body.revision < 0
  )
    return json({ error: "Invalid review" }, 400);
  try {
    if (!(await saveReview(body))) return json({ error: "The group changed. Refresh before saving." }, 409);
    return json({ ok: true });
  } catch {
    return json({ error: "Could not save this review" }, 503);
  }
}
