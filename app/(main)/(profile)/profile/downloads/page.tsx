import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { DownloadsList, type DownloadListItem } from "@/components/downloads-list";
import { getDownloadsForUser } from "@/lib/downloads";
import { getPurchasesForUser } from "@/lib/purchases";
import { getProductExtension } from "@/lib/product-extensions";

export const metadata: Metadata = {
  title: "My downloads",
};

export const dynamic = "force-dynamic";

export default async function ProfileDownloadsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/");

  const [{ items: history, queryFailed }, purchases] = await Promise.all([
    getDownloadsForUser(user.id),
    getPurchasesForUser(user.id),
  ]);

  if (queryFailed) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">My downloads</h1>
        <div className="rounded-2xl border border-destructive/30 bg-card/40 px-6 py-10 text-center">
          <p className="text-sm text-muted-foreground">
            Downloads could not be loaded. Check that the database table{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 text-foreground">subscription_downloads</code>{" "}
            exists and that MySQL env vars match your Laravel app. Server logs include the underlying error.
          </p>
        </div>
      </div>
    );
  }

  const items = new Map<number, DownloadListItem>(history.map((row) => [
    row.itemId, { ...row, source: "download", titleFallback: `Item #${row.itemId}` },
  ]));
  for (const purchase of purchases) {
    if (!items.has(purchase.itemId) && getProductExtension(purchase.product?.extension_slug)) {
      items.set(purchase.itemId, {
        itemId: purchase.itemId,
        product: purchase.product,
        createdAt: purchase.createdAt,
        source: "purchase",
        titleFallback: `Item #${purchase.itemId}`,
      });
    }
  }

  if (items.size === 0) {
    return (
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">My downloads</h1>
        <div className="flex flex-col items-center rounded-2xl border border-blue-500/30 bg-card/40 px-6 py-14 text-center glow">
          <h2 className="mb-2 text-lg font-medium">No downloads yet.</h2>
          <p className="mb-6 text-muted-foreground">
            Your subscription downloads and purchases available in Spunkram Library will appear here.
          </p>
          <Link
            href="/"
            className="inline-flex items-center rounded-xl bg-linear-to-r from-blue-600 to-blue-500 px-6 py-2.5 text-sm font-medium text-white shadow-lg shadow-blue-500/25 smooth hover:from-blue-500 hover:to-blue-400"
          >
            Browse catalog
          </Link>
        </div>
      </div>
    );
  }

  return <DownloadsList items={[...items.values()]} />;
}
