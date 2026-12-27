import { NextRequest, NextResponse } from "next/server";
import { resolveCepBearerUser } from "@/lib/cep-auth";
import { GAL_CEP_CLIENT } from "@/lib/cep-client-registry";
import { syncGalPreferences, validGalPreferencesRequest } from "@/lib/gal-effects-preferences";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBytes = 4 * 1024 * 1024;
function reply(data: unknown, status: number) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function parseRequest(req: NextRequest) {
  if (Number(req.headers.get("content-length")) > maxBytes) return reply({ error: "TOO_LARGE" }, 413);
  const reader = req.body?.getReader();
  if (!reader) return reply({ error: "BAD_REQUEST" }, 400);
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return reply({ error: "TOO_LARGE" }, 413);
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (validGalPreferencesRequest(body)) return body;
  } catch { /* Invalid or interrupted JSON request. */ }
  return reply({ error: "BAD_REQUEST" }, 400);
}

export async function POST(req: NextRequest) {
  try {
    const user = await resolveCepBearerUser(req.headers.get("authorization"));
    if (!user) return reply({ error: "UNAUTHORIZED" }, 401);
    if (user.client !== GAL_CEP_CLIENT) return reply({ error: "FORBIDDEN" }, 403);
    const input = await parseRequest(req);
    if (input instanceof NextResponse) return input;
    const result = await syncGalPreferences(user.id, input);
    return reply(result.data, result.status);
  } catch {
    // Driver errors may contain the user's preferences or parts of the SQL statement.
    console.error("[cep/gal/effects/preferences] Could not sync preferences");
    return reply({ error: "PREFERENCES_UNAVAILABLE" }, 503);
  }
}
