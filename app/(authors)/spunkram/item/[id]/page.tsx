import { SpunkramProjectPreview } from "@/components/spunkram-project-preview";
import { CalendarDays, FileArchive, Monitor, RefreshCw, Scaling } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getSessionUser } from "@/lib/auth/get-session-user";
import { getSpunkramStorefrontItems } from "@/lib/market-items";
import { productPreviewVideoUrl, productCardVideoSrc, productThumbnailUrl } from "@/lib/product-ui";
import { SPUNKRAM_RESOLVE_ITEM_ID } from "@/lib/spunkram-projects";
import { resolveItemShowcasePrefix } from "@/lib/item-showcase-source";
import {
  getItemShowcaseCategories,
  getItemShowcaseCategory,
  resolveShowcaseLocation,
  type ShowcaseCategorySummary,
  type SpunkramShowcaseNode,
} from "@/lib/spunkram-showcase-catalog";
import { ItemCheckoutCard } from "@/app/(authors)/spunkram/item/[id]/item-checkout-card";
import { ItemShowcase } from "@/app/(authors)/spunkram/item/[id]/item-showcase";

const SPUNKRAM_AUTHOR_ID = 1691;

function stripScripts(html: string): string {
  return html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "");
}

function toSafeHtml(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return stripScripts(trimmed);
}

function readAttribute(
  attributes: Record<string, string>,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const exact = attributes[key];
    if (exact != null && String(exact).trim()) return String(exact).trim();
  }

  const normalizedMap = new Map<string, string>();
  for (const [k, v] of Object.entries(attributes)) {
    if (!String(v).trim()) continue;
    normalizedMap.set(k.toLowerCase().replace(/[\s_-]+/g, ""), String(v).trim());
  }
  for (const key of keys) {
    const normalizedKey = key.toLowerCase().replace(/[\s_-]+/g, "");
    const hit = normalizedMap.get(normalizedKey);
    if (hit) return hit;
  }
  return null;
}

const projectDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "UTC",
});

function formatProjectDate(value: string): string | null {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? projectDateFormat.format(timestamp).replaceAll("/", ".") : null;
}

type Showcase = {
  categories: ShowcaseCategorySummary[];
  initialCategory: SpunkramShowcaseNode;
};

/**
 * Preview assets listed from the item's R2 folder. Only the first category is
 * rendered server-side; the rest load on demand.
 */
async function loadShowcase(
  itemId: number,
  showcasePrefix: string | null,
): Promise<Showcase | null> {
  const location = await resolveShowcaseLocation(showcasePrefix);
  if (!location) return null;
  try {
    const categories = await getItemShowcaseCategories(itemId, location);
    const first = categories[0];
    if (!first) return null;
    const initialCategory = await getItemShowcaseCategory(itemId, location, first.href);
    return initialCategory ? { categories, initialCategory } : null;
  } catch (err) {
    console.error("[spunkram-item] showcase listing failed", itemId, err);
    return null;
  }
}

export default async function SpunkramItemPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const itemId = Number(id);
  if (!Number.isInteger(itemId) || itemId <= 0) notFound();

  const [item] = await getSpunkramStorefrontItems(itemId);
  if (!item || item.author_id !== SPUNKRAM_AUTHOR_ID || item.access !== 1) notFound();

  const showcase = await loadShowcase(itemId, await resolveItemShowcasePrefix(itemId));
  const html = showcase ? "" : toSafeHtml(item.description_html || item.description);
  const tags = item.tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 12);
  const previewImage = productThumbnailUrl(item) || "/project-cover.png";
  const version = readAttribute(item.attributes, "current_version") ?? item.version;
  const publishDates = [formatProjectDate(item.created_at), formatProjectDate(item.updated_at)];
  const technicalDetails = item.id === SPUNKRAM_RESOLVE_ITEM_ID ? [
    { label: "DaVinci Resolve version", value: readAttribute(item.attributes, "davinci_version"), icon: Monitor },
    { label: "Resolution", value: readAttribute(item.attributes, "resolution"), icon: Scaling },
    { label: "File size", value: readAttribute(item.attributes, "file_size"), icon: FileArchive },
    { label: "Updated version", value: version, icon: RefreshCw },
    {
      label: "Published / Updated",
      value: publishDates.some(Boolean) ? publishDates.map((date) => date ?? "—").join(" / ") : null,
      icon: CalendarDays,
    },
  ].filter(({ value }) => value) : [];

  const indexCategory = (item.index_category_slug ?? "").toLowerCase();
  const showSubscriptionPromo =
    indexCategory === "premiere-pro" || indexCategory === "after-effects";

  return (
    <main className="relative z-1 mx-auto max-w-7xl px-5 pb-20 pt-4 sm:px-8">
      <div className="mb-6">
        <Link
          href="/spunkram#projects"
          className="inline-flex items-center gap-2 text-sm text-muted hover:text-foreground transition-colors"
        >
          <span aria-hidden="true">←</span>
          Back to projects
        </Link>
      </div>

      <article className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px] xl:items-start">
        <div className="space-y-4">
          <section className="card flex items-center justify-between gap-4 rounded-2xl px-5 py-3 sm:px-6 sm:py-3">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-foreground">
              {item.name}
            </h1>
            {version && (
              <span className="shrink-0 text-sm font-medium text-muted">
                v {version}
              </span>
            )}
          </section>

          <section className="card overflow-hidden rounded-2xl">
            <div className="p-3 sm:p-4">
              <SpunkramProjectPreview
                image={previewImage}
                video={productPreviewVideoUrl(item) || productCardVideoSrc(item, { allowLegacyFileFallback: false })}
                name={item.name}
              />
            </div>
          </section>
        </div>

        <div className="space-y-4">
          {showSubscriptionPromo && (
            <Link
              href="/spunkram"
              className="group flex items-center gap-3 rounded-2xl border border-brand-500/30 bg-brand-500/10 p-4 transition-colors hover:border-brand-500/60 hover:bg-brand-500/15"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/assets/spunkram-nav.svg" alt="" className="h-11 w-11 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-foreground">Works with Spunkram Library</p>
                <p className="mt-1 text-xs leading-relaxed text-muted">Use this project inside the Spunkram Library extension.</p>
              </div>
              <span aria-hidden="true" className="shrink-0 text-brand-400 transition-transform group-hover:translate-x-1">→</span>
            </Link>
          )}
          {item.price === 0 ? (
            <aside className="card rounded-2xl px-5 py-5 sm:px-6">
              <h2 className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-lg font-semibold text-foreground">
                This project is{" "}
                <strong className="rounded-md border border-brand-500/40 bg-brand-500/15 px-2 py-0.5 text-xl font-extrabold uppercase text-brand-300">
                  free
                </strong>
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                Install the Spunkram Library extension to start using this project.
              </p>
              <Link
                href="/spunkram#download"
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-brand-violet px-4 py-2.5 text-sm font-semibold text-white shadow-[0_14px_28px_-16px_rgb(110_60_255/0.92)] transition-all hover:bg-brand-violet-hover"
              >
                Download Spunkram Library
                <span aria-hidden="true">→</span>
              </Link>
            </aside>
          ) : (
            <aside className="card rounded-2xl p-4 sm:p-5">
              <ItemCheckoutCard
                itemId={item.id}
                basePrice={item.price}
                withoutProjectFile={item.files.no_file === true}
              />

              {item.id !== SPUNKRAM_RESOLVE_ITEM_ID && !showSubscriptionPromo && tags.length > 0 ? (
                <div className="mt-5 border-t border-white/10 pt-4">
                  <div className="text-xs uppercase tracking-wide text-muted">Tags</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs text-foreground"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </aside>
          )}

          {technicalDetails.length > 0 && (
            <section className="card rounded-2xl p-4 sm:p-5" aria-labelledby="technical-details">
              <h2 id="technical-details" className="text-base font-semibold text-foreground">
                Technical details
              </h2>
              <dl className="mt-2 divide-y divide-line/60 text-sm">
                {technicalDetails.map(({ label, value, icon: Icon }) => (
                  <div key={label} className="flex items-start justify-between gap-3 py-2.5 last:pb-0">
                    <dt className="flex items-start gap-2 text-muted">
                      <Icon className="mt-0.5 size-4 shrink-0 text-brand-400" aria-hidden="true" />
                      {label}
                    </dt>
                    <dd className="min-w-0 max-w-[53%] text-right font-medium tabular-nums text-foreground">
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}

          {showSubscriptionPromo ? (
            <section className="card rounded-2xl border border-brand-500/30 bg-[linear-gradient(180deg,rgba(110,60,255,0.16),rgba(110,60,255,0.06))] px-4 py-4 shadow-[inset_0_1px_0_0_rgb(255_255_255/0.12)]">
              <h3 className="text-base font-semibold leading-snug text-white sm:text-lg">
                All projects in one subscription from $9.90/month.
              </h3>

              <div className="mt-4 border-t border-white/12 pt-4">
                <Link
                  href="/spunkram#pricing"
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-brand-violet px-4 py-3 text-sm font-semibold text-white shadow-[0_14px_28px_-16px_rgb(110_60_255/0.92)] transition-all hover:bg-brand-violet-hover"
                >
                  Unlock all projects
                  <span aria-hidden="true">→</span>
                </Link>
              </div>
            </section>
          ) : null}
        </div>
      </article>

      {showcase ? (
        <ItemShowcase
          itemId={item.id}
          categories={showcase.categories}
          initialCategory={showcase.initialCategory}
        />
      ) : null}

      {html ? (
        <section className="card mt-6 rounded-2xl p-6 sm:p-8">
          <h2 className="text-xl font-semibold text-foreground">Description</h2>
          <div
            className="mx-auto mt-6 w-full max-w-4xl text-[15px] leading-7 text-foreground/90
              [&>*+*]:mt-5
              [&_h1]:mt-8 [&_h1]:text-3xl [&_h1]:font-semibold [&_h1]:leading-tight [&_h1]:text-foreground
              [&_h2]:mt-7 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:leading-tight [&_h2]:text-foreground
              [&_h3]:mt-6 [&_h3]:text-xl [&_h3]:font-semibold [&_h3]:text-foreground
              [&_p]:text-[15px] [&_p]:leading-7
              [&_a]:text-brand-300 [&_a]:underline [&_a]:underline-offset-4
              [&_strong]:font-semibold [&_strong]:text-foreground
              [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-6
              [&_ol]:list-decimal [&_ol]:space-y-2 [&_ol]:pl-6
              [&_img]:mx-auto [&_img]:my-6 [&_img]:h-auto [&_img]:max-w-full [&_img]:rounded-xl
              [&_blockquote]:border-l-2 [&_blockquote]:border-brand-500/50 [&_blockquote]:pl-4 [&_blockquote]:italic [&_blockquote]:text-muted
              [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-white/10 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-semibold
              [&_td]:border [&_td]:border-white/10 [&_td]:px-3 [&_td]:py-2"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </section>
      ) : null}
    </main>
  );
}
