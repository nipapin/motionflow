"use client";

import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Product } from "@/lib/product-types";
import { getProductExtension } from "@/lib/product-extensions";
import { productSoftwareLabel, productThumbnailUrl } from "@/lib/product-ui";
import { notifyExtensionDownload, startMarketplaceDownload } from "@/lib/open-marketplace-download";

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

interface OwnedItemCardProps {
  product: Product | null;
  titleFallback: string;
  metaLine?: string;
  dateLabel: string;
  itemId: number;
}

export function OwnedItemCard({
  product,
  titleFallback,
  metaLine,
  dateLabel,
  itemId,
}: OwnedItemCardProps) {
  const name = product?.name ?? titleFallback;
  const thumb = product ? productThumbnailUrl(product) : "";
  const category = product ? productSoftwareLabel(product) : "";
  const extension = getProductExtension(product?.extension_slug);

  return (
    <article className="flex flex-col gap-4 rounded-2xl border border-blue-500/30 bg-card/40 p-4 glow sm:flex-row sm:items-center">
      <div className="relative h-28 w-full shrink-0 overflow-hidden rounded-xl bg-muted sm:h-24 sm:w-40">
        {thumb ? (
          <img src={thumb} alt={name} className="absolute inset-0 size-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">No preview</div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <h2 className="font-semibold leading-snug text-foreground">{name}</h2>
        {category ? (
          <p className="mt-1 text-xs text-muted-foreground">{category}</p>
        ) : null}
        {metaLine ? <p className="mt-1 text-sm text-muted-foreground">{metaLine}</p> : null}
        <p className="mt-1 text-xs text-muted-foreground/80">{dateLabel}</p>
      </div>
      <div className="flex shrink-0 flex-col gap-2 sm:items-end">
        {extension ? (
          <Button type="button" variant="outline" onClick={() => notifyExtensionDownload(extension)}>
            Available in {extension.name}
          </Button>
        ) : product?.files.no_file ? (
          <div className="text-sm text-muted-foreground text-right">
            <p>No project file download</p>
            <a href={`/item/${itemId}`} className="mt-1 inline-block text-primary underline">View product</a>
          </div>
        ) : (
        <Button
          type="button"
          onClick={() => void startMarketplaceDownload(itemId)}
          className="w-full bg-linear-to-r from-blue-600 to-blue-500 text-white hover:from-blue-500 hover:to-blue-400 sm:w-auto"
        >
          <Download className="mr-2 h-4 w-4" />
          Download
        </Button>
        )}
      </div>
    </article>
  );
}

export { formatDate };
