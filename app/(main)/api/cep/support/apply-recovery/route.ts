import { NextRequest, NextResponse } from "next/server";
import { resolveCepBearerUser } from "@/lib/cep-auth";
import { recordCepApplyRecovery } from "@/lib/cep-error-reports";

export const runtime = "nodejs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers });
}

// A successful retry only updates matching errors. It never enters the alert pipeline.
export async function POST(req: NextRequest) {
  const user = await resolveCepBearerUser(req.headers.get("authorization"));
  if (!user || (user.client !== "gal-cep" && user.client !== "spunkram-cep")) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401, headers });
  }
  const body = await req.json().catch(() => null);
  const { retry_id, elapsed_ms, failures, extension_version } = body ?? {};
  if (typeof retry_id !== "string" || !/^[a-f0-9]{32}$/.test(retry_id) ||
      !Number.isSafeInteger(elapsed_ms) || elapsed_ms < 0 || elapsed_ms > 86_400_000 ||
      !Number.isSafeInteger(failures) || failures < 1 || failures > 100_000 ||
      typeof extension_version !== "string" || !/^[0-9][0-9a-zA-Z.+-]{0,63}$/.test(extension_version)) {
    return NextResponse.json({ error: "INVALID_BODY" }, { status: 400, headers });
  }
  const recorded = await recordCepApplyRecovery(user, retry_id, elapsed_ms, failures, extension_version);
  return NextResponse.json({ ok: true, recorded }, { headers });
}
