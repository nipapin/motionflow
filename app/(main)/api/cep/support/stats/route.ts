import { NextResponse } from "next/server";
import { resolveCepBearerUser } from "@/lib/cep-auth";
import { deviceStats } from "@/lib/cep-stats-store";
import { pending, readReport } from "@/lib/cep-stats";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

export function OPTIONS() { return new NextResponse(null, { status: 204, headers }); }

async function handle(req: Request) {
  try {
    const identity = await resolveCepBearerUser(req.headers.get("authorization"));
    if (!identity) return json({ error: "UNAUTHORIZED" }, 401);
    const report = req.method === "POST" ? await readReport(req) : null;
    if (req.method === "POST" && !report) return json({ error: "INVALID_REPORT" }, 400);
    const result = await deviceStats(identity, report ? { submit: report } : undefined);
    if (!result) return json({ error: "FORBIDDEN" }, 403);
    if (!report) return json(pending(result.state, new URL(req.url).searchParams.get("captions") === "1"));
    if (result.status !== 200) return json({ ok: false }, result.status);
    return json({ ok: true }, 202);
  } catch { return json({ error: "UNAVAILABLE" }, 503); }
}
export const GET = handle;
export const POST = handle;
