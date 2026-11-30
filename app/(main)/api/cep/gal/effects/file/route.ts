import { NextRequest, NextResponse } from "next/server";
import { resolveCepBearerUser } from "@/lib/cep-auth";
import { galSourcePath, loadGalSourceRules, resolveGalPlan } from "@/lib/gal-effects-access";
import { withDownloadActivity } from "@/lib/user-activity";
import {
  getGalEffectsFilePresign,
  parseGalEffectsHost,
} from "@/lib/gal-toolkit-effects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/cep/gal/effects/file?host=PR|AE&path={rel under hostPrefix}
 * Returns a short-lived R2 presigned URL for a catalog source allowed for the account.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await resolveCepBearerUser(req.headers.get("authorization"));
    if (!user) {
      return NextResponse.json(
        { error: "UNAUTHORIZED", message: "Invalid or revoked token" },
        { status: 401 },
      );
    }

    const host = parseGalEffectsHost(req.nextUrl.searchParams.get("host"));
    const pathParam = req.nextUrl.searchParams.get("path") || "";
    if (!pathParam.trim()) {
      return NextResponse.json(
        { error: "MISSING_PARAMS", message: "path required" },
        { status: 400 },
      );
    }

    return await withDownloadActivity({
      userId: user.id, action: "effect_file_download", resourceType: "effect_file",
      resourceId: `${host}:${pathParam}`, resourceName: pathParam,
      source: "extension", deviceId: user.deviceId, details: { client: user.client, host },
    }, async (activity) => {
      const [rules, plan] = await Promise.all([
        loadGalSourceRules(host, { fresh: true }), resolveGalPlan(user.id, host),
      ]);
      if (!rules) {
        return NextResponse.json({ error: "CATALOG_UNAVAILABLE" }, {
          status: 503, headers: { "Cache-Control": "private, no-store" },
        });
      }
      const result = await getGalEffectsFilePresign(pathParam, host, path => {
        const source = galSourcePath(path);
        return source !== null && rules.get(source)?.has(plan) ? source : null;
      });
      if (!result.ok) {
        const [status, message] = {
          BAD_PATH: [400, "Invalid path"],
          FORBIDDEN: [403, "This file is not available on your plan"],
          PRESIGN_FAILED: [500, "Could not create download URL"],
          NOT_FOUND: [404, "File not found on R2"],
        }[result.error] as [number, string];
        return NextResponse.json(
          { error: result.error, message },
          { status, headers: { "Cache-Control": "private, no-store" } },
        );
      }

      activity.setResourceName(result.data.path);
      activity.issued("json");
      return NextResponse.json(
        {
          url: result.data.url,
          key: result.data.key,
          path: result.data.path,
          etag: result.data.etag,
          size: result.data.size,
          expires_in: result.data.expires_in,
        },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
          },
        },
      );
    });
  } catch (err) {
    console.error("[cep/gal/effects/file]", err);
    return NextResponse.json(
      { error: "SERVER_ERROR", message: "Could not resolve Gal file download" },
      { status: 500 },
    );
  }
}
