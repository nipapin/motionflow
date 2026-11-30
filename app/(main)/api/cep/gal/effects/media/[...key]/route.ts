import { NextRequest, NextResponse } from "next/server";
import { galSourcePath, isGalAudioPath, loadGalSourceRules } from "@/lib/gal-effects-access";
import {
  getGalEffectsAssetStream,
  parseGalEffectsHost,
  resolveGalEffectsAssetKey,
} from "@/lib/gal-toolkit-effects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Public proxy for visual previews and catalog SFX available on the Free tier.
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Range, Accept-Ranges, Content-Length",
} as const;

type RouteContext = { params: Promise<{ key: string[] }> };

async function serve(req: NextRequest, context: RouteContext) {
  const { key: segments } = await context.params;
  const host = parseGalEffectsHost(req.nextUrl.searchParams.get("host"));
  const objectKey = resolveGalEffectsAssetKey(segments ?? [], host);
  if (!objectKey) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404, headers: CORS_HEADERS },
    );
  }

  try {
    const range = req.headers.get("range");
    const audio = isGalAudioPath(objectKey);
    const rules = audio ? await loadGalSourceRules(host, { fresh: true }) : null;
    const obj = await getGalEffectsAssetStream(objectKey, range, host, path => {
      const source = galSourcePath(path);
      return source !== null && rules?.get(source)?.has("free") === true;
    });
    if (!obj) {
      return NextResponse.json(
        { error: "Not found" },
        { status: 404, headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }

    const headers: Record<string, string> = {
      ...CORS_HEADERS,
      "Content-Type": obj.contentType,
      "Accept-Ranges": obj.acceptRanges,
      "Cache-Control": audio ? "no-store" : "public, max-age=86400, immutable",
    };
    if (typeof obj.contentLength === "number") {
      headers["Content-Length"] = String(obj.contentLength);
    }
    if (obj.contentRange) headers["Content-Range"] = obj.contentRange;

    if (req.method === "HEAD") await obj.body.cancel().catch(() => {});
    return new NextResponse(req.method === "HEAD" ? null : obj.body, { status: obj.status, headers });
  } catch (err) {
    console.error("[cep/gal/effects/media]", err);
    return NextResponse.json(
      { error: "Failed to load media" },
      { status: 500, headers: CORS_HEADERS },
    );
  }
}

export async function GET(req: NextRequest, context: RouteContext) {
  return serve(req, context);
}

export async function HEAD(req: NextRequest, context: RouteContext) {
  return serve(req, context);
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
