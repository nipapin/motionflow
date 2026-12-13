import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { isPackagesAdmin } from "@/lib/packages-admin";
import { getCepClientByAuthorId } from "@/lib/cep-client-registry";
import { parseDeviceId } from "@/lib/cep-auth";
import { deviceStats } from "@/lib/cep-stats-store";
import { validHost } from "@/lib/cep-stats";
import { ODIN_PACKAGES_AUTHOR_ID } from "@/lib/odin-packages";
import { odinManagementRequest } from "@/lib/odin-management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

async function handle(req: NextRequest) {
  const admin = await getSessionUser();
  if (!admin || !isPackagesAdmin(admin.email)) return json({ error: "FORBIDDEN" }, 403);
  const params = req.nextUrl.searchParams;
  const authorId = Number(params.get("author_id"));
  const user = params.get("user_id"), device = params.get("device_id");
  if (!user || !device || user.length > 128 || device.length > 64) return json({ error: "INVALID_INPUT" }, 400);
  let host: "any" | "PPRO" | "AEFT" | undefined;
  let cancel: string | undefined;
  let captions = false;
  if (req.method === "POST") {
    const protocol = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.nextUrl.protocol.slice(0, -1);
    const origin = protocol + "://" + (req.headers.get("host") || req.nextUrl.host);
    if (!["http", "https"].includes(protocol) || req.headers.get("origin") !== origin) return json({ error: "INVALID_ORIGIN" }, 403);
    const body = await req.json().catch(() => null);
    if (typeof body?.cancel === "string" && /^[a-f0-9-]{36}$/.test(body.cancel)) {
      cancel = body.cancel;
    } else {
      if (!validHost(body?.host) || body.cancel !== undefined ||
          (body.captions !== undefined && (body.captions !== true || body.host !== "PPRO"))) {
        return json({ error: "INVALID_HOST" }, 400);
      }
      host = body.host;
      captions = body.captions === true;
    }
  }
  try {
    let result;
    const options = { operatorId: admin.id, ...(captions ? { captions: true as const } : {}) };
    if (authorId === ODIN_PACKAGES_AUTHOR_ID) {
      // Only the signed server integration can read or queue requests for Odin.
      result = await odinManagementRequest(new URLSearchParams({ user_id: user, device_id: device }),
        cancel ? { cancel, operatorId: admin.id } : host ? { host, ...options } : undefined, "cep-stats");
    } else {
      const client = getCepClientByAuthorId(authorId)?.client;
      const id = Number(user), deviceId = parseDeviceId(device);
      if (!client || !deviceId || !Number.isSafeInteger(deviceId) || !Number.isSafeInteger(id) || id < 1) {
        return json({ error: "INVALID_INPUT" }, 400);
      }
      result = await deviceStats({ id, client, deviceId },
        cancel ? { cancel } : host ? { issue: host, ...options } : undefined);
    }
    if (!result) return json({ error: "NOT_FOUND" }, 404);
    if (![200, 409, 429].includes(result.status) || !result.state) return json({ error: "UNAVAILABLE" }, 503);
    return json(result.state, result.status);
  } catch (error) {
    if (error instanceof Error && error.message === "NOT_FOUND") return json({ error: "NOT_FOUND" }, 404);
    return json({ error: "UNAVAILABLE" }, 503);
  }
}
export const GET = handle;
export const POST = handle;
