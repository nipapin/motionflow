import { NextRequest, NextResponse } from "next/server";
import { resolveCepBearerUser } from "@/lib/cep-auth";
import { getCepClientConfig } from "@/lib/cep-client-registry";
import { resolveCepPackDownload } from "@/lib/cep-entitlements";
import { packHistory } from "@/lib/spunkram-pack-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const user = await resolveCepBearerUser(req.headers.get("authorization"));
    if (!user) return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    const cfg = getCepClientConfig(user.client);
    const packId = Number(req.nextUrl.searchParams.get("pack_id"));
    if (cfg?.client !== "spunkram-cep" || !Number.isSafeInteger(packId) || packId <= 0) {
      return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
    }
    const pack = await resolveCepPackDownload({
      userId: user.id, viewerEmail: user.email, cfg, packId,
    });
    if (!pack) return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });

    return NextResponse.json({
      version: pack.project.version,
      entries: await packHistory(packId),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[cep/market/history]", error);
    return NextResponse.json({ error: "SERVER_ERROR" }, { status: 500 });
  }
}
