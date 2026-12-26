import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { sendGhlEvent } from "@/lib/ghl-forwarder";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const macInstaller = "https://cdn.motionflow.pro/public/downloads/galtoolkit/galtoolkit-mac-installer.dmg";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ platform: string }> }) {
  const { platform } = await params;
  if (platform !== "windows" && platform !== "mac") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [firstName, ...rest] = user.name.split(" ");
  await sendGhlEvent("free_download", {
    tier: null,
    first_name: firstName || null,
    last_name: rest.join(" ") || null,
    email: user.email,
    phone: null,
    amount: null,
    currency: null,
  });

  if (platform === "mac") return NextResponse.redirect(macInstaller);

  const content = await readFile(path.join(process.cwd(), "private-assets", "gal", "GalToolkitMAXInstaller.exe"));
  return new Response(content, { headers: {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": 'attachment; filename="galtoolkit-windows-installer.exe"',
    "Content-Length": String(content.length),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}
