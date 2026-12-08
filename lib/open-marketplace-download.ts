"use client";

import { toast } from "sonner";
import type { ProductExtension } from "@/lib/product-extensions";

export function notifyExtensionDownload(extension: ProductExtension): void {
  toast.info(`Available only in ${extension.name}`, {
    description: "Open the extension to install this pack.",
    action: {
      label: "Get the extension",
      onClick: () => window.location.assign("/spunkram#download"),
    },
  });
}

/**
 * Full navigation to the download route so the server can **303** to a presigned R2 URL
 * (or stream via the motionflow fallback). Avoids `fetch` + blob memory for large zips.
 * Auth / subscription redirects (`/?signin=1`, `/pricing`) happen in the browser as normal navigations.
 */
export function startMarketplaceDownload(itemId: number): void {
  window.setTimeout(() => {
    window.location.assign(`/api/download/${itemId}`);
  }, 350);
}

export const openMarketplaceDownload = startMarketplaceDownload;
