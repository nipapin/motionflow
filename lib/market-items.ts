import type { RowDataPacket } from "mysql2/promise";
import type { Product, ProductFiles } from "@/lib/product-types";
import { canViewMarketplaceItem, type MarketplaceViewer } from "@/lib/market-item-visibility";
import { getMysqlPool } from "@/lib/db";
import { soldItemAccessCondition } from "@/lib/campaigns/core.mjs";
import { softwareLabelToSlug } from "@/lib/product-ui";

const DEFAULT_TABLE = "marketplace_items";
const DEFAULT_LIMIT = 200;

function sanitizedTableName(): string {
  const raw = process.env.DB_MARKET_ITEMS_TABLE ?? DEFAULT_TABLE;
  return /^[a-zA-Z0-9_]+$/.test(raw) ? raw : DEFAULT_TABLE;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (value == null || value === "") return new Date().toISOString();
  return String(value);
}

function toNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toStr(value: unknown): string {
  return value == null ? "" : String(value);
}

function toStrNull(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value);
  return s === "" ? null : s;
}

function parseJsonRecord(raw: unknown): Record<string, string> {
  if (raw == null || Array.isArray(raw)) return {};
  if (typeof raw === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      out[k] = v == null ? "" : String(v);
    }
    return out;
  }
  if (typeof raw !== "string" || raw === "") return {};
  try {
    return parseJsonRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

function parseProductFilesRow(raw: unknown): ProductFiles {
  if (raw == null) return {};
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (raw === "") return {};
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return {};
  const o = obj as Record<string, unknown>;
  return {
    no_file: o.no_file === true,
    no_video: o.no_video === true,
    main: typeof o.main === "string" ? o.main : undefined,
    image: typeof o.image === "string" ? o.image : undefined,
    video: typeof o.video === "string" ? o.video : undefined,
  };
}

function rowToProduct(row: RowDataPacket, viewer?: MarketplaceViewer | null, viewerOwnsItem = false): Product | null {
  if (!viewerOwnsItem && !canViewMarketplaceItem({ admin_only: row.admin_only, author_id: row.author_id }, viewer)) return null;
  if (row.deleted_at != null) return null;

  const id = toNum(row.id, Number.NaN);
  if (!Number.isFinite(id)) return null;

  return {
    id,
    author_id: toNum(row.author_id),
    admin_only: Number(row.admin_only) === 1,
    access: toNum(row.access, 1),
    price: toNum(row.price),
    team: toStrNull(row.team),
    exclusive: toNum(row.exclusive),
    subscription: toNum(row.subscription),
    index_category_slug: toStr(row.index_category_slug),
    sub_category_slug: toStr(row.sub_category_slug),
    name: toStr(row.name),
    version: toStrNull(row.version),
    extension_slug: toStrNull(row.extension_slug),
    description: toStr(row.description),
    description_html: toStrNull(row.description_html),
    description_json: parseJsonRecord(row.description_json),
    tags: toStr(row.tags),
    has_qty: toNum(row.has_qty),
    attributes: parseJsonRecord(row.attributes),
    extra: toStrNull(row.extra),
    json_args: toStrNull(row.json_args),
    showcase_prefix: toStrNull(row.showcase_prefix),
    files: parseProductFilesRow(row.files),
    has_demo: row.has_demo == null ? null : toNum(row.has_demo),
    demo_url: toStrNull(row.demo_url),
    has_external: row.has_external == null ? null : toNum(row.has_external),
    external_domain: toStrNull(row.external_domain),
    external_url: toStrNull(row.external_url),
    youtube_preview: toStrNull(row.youtube_preview),
    discount_price: row.discount_price == null ? null : toNum(row.discount_price),
    discount_start: toStrNull(row.discount_start),
    discount_end: toStrNull(row.discount_end),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

/**
 * Loads marketplace rows from MySQL using `DB_*` env vars (same as Laravel).
 * Table defaults to `marketplace_items`; override with `DB_MARKET_ITEMS_TABLE`.
 */
export async function getMarketItems(): Promise<Product[]> {
  return getMarketItemsByAuthorId(6);
}

/** Public published items for a specific author (`access = 1`). */
export async function getMarketItemsByAuthorId(authorId: number, limit?: number, viewer?: MarketplaceViewer | null): Promise<Product[]> {
  const normalizedAuthorId = Number(authorId);
  if (!Number.isFinite(normalizedAuthorId)) return [];

  const pool = getMysqlPool();
  if (!pool) return [];

  const connection = process.env.DB_CONNECTION?.toLowerCase();
  if (connection && connection !== "mysql" && connection !== "mariadb") return [];

  const table = sanitizedTableName();
  const envLimit = Number(process.env.DB_MARKET_ITEMS_LIMIT ?? DEFAULT_LIMIT) || DEFAULT_LIMIT;
  const cappedLimit = Math.min(
    Math.max(Number(limit ?? envLimit) || DEFAULT_LIMIT, 1),
    500
  );

  const canViewPrivate = Number(viewer?.access) === 100 || Number(viewer?.id) === normalizedAuthorId;
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM \`${table}\` WHERE author_id = ? AND access = 1${canViewPrivate ? "" : " AND admin_only = 0"} ORDER BY id DESC LIMIT ?`,
      [normalizedAuthorId, cappedLimit]
    );
    return rows.map((row) => rowToProduct(row, viewer)).filter((p): p is Product => p != null);
  } catch (err) {
    console.error("[getMarketItemsByAuthorId] MySQL query failed:", err);
    return [];
  }
}

function assertSafeSlug(slug: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(slug);
}

/** Items where `index_category_slug` matches (e.g. `after-effects`, `sound-fx`). */
export async function getMarketItemsByIndexCategorySlug(
  indexCategorySlug: string,
  limit = 500
): Promise<Product[]> {
  const pool = getMysqlPool();
  if (!pool || !assertSafeSlug(indexCategorySlug)) return [];

  const connection = process.env.DB_CONNECTION?.toLowerCase();
  if (connection && connection !== "mysql" && connection !== "mariadb") return [];

  const table = sanitizedTableName();
  const capped = Math.min(Math.max(limit, 1), 1000);

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM \`${table}\` WHERE LOWER(index_category_slug) = LOWER(?) AND author_id = 6 AND access = 1 AND admin_only = 0 ORDER BY id DESC LIMIT ?`,
      [indexCategorySlug, capped]
    );
    return rows.map((row) => rowToProduct(row)).filter((p): p is Product => p != null);
  } catch (err) {
    console.error("[getMarketItemsByIndexCategorySlug] MySQL query failed:", err);
    return [];
  }
}

/** Resolve sidebar label (e.g. "After Effects") to DB slug and load items. */
export async function getMarketItemsForSoftwareLabel(softwareLabel: string): Promise<Product[]> {
  const slug = softwareLabelToSlug(softwareLabel);
  return getMarketItemsByIndexCategorySlug(slug);
}

export interface MarketItemsPage {
  items: Product[];
  hasMore: boolean;
}

/** Keyset-paginated query: `ORDER BY id DESC`, cursor via `beforeId`. */
export async function getMarketItemsPage(
  indexCategorySlug: string,
  { limit = 20, beforeId }: { limit?: number; beforeId?: number } = {},
): Promise<MarketItemsPage> {
  const pool = getMysqlPool();
  if (!pool || !assertSafeSlug(indexCategorySlug)) return { items: [], hasMore: false };

  const connection = process.env.DB_CONNECTION?.toLowerCase();
  if (connection && connection !== "mysql" && connection !== "mariadb") return { items: [], hasMore: false };

  const table = sanitizedTableName();
  const capped = Math.min(Math.max(limit, 1), 50);

  try {
    const params: unknown[] = [indexCategorySlug];
    let sql = `SELECT * FROM \`${table}\` WHERE LOWER(index_category_slug) = LOWER(?) AND author_id = 6 AND access = 1 AND admin_only = 0`;
    if (beforeId != null) {
      sql += " AND id < ?";
      params.push(beforeId);
    }
    sql += ` ORDER BY id DESC LIMIT ?`;
    params.push(capped + 1);

    const [rows] = await pool.query<RowDataPacket[]>(sql, params);
    const products = rows.map((row) => rowToProduct(row)).filter((p): p is Product => p != null);
    const hasMore = products.length > capped;
    return { items: hasMore ? products.slice(0, capped) : products, hasMore };
  } catch (err) {
    console.error("[getMarketItemsPage] MySQL query failed:", err);
    return { items: [], hasMore: false };
  }
}

/** Load products by an array of IDs (preserves input order). */
export async function getMarketItemsByIds(ids: number[], viewer?: MarketplaceViewer | null): Promise<Product[]> {
  if (ids.length === 0) return [];
  const pool = getMysqlPool();
  if (!pool) return [];

  const table = sanitizedTableName();
  const placeholders = ids.map(() => "?").join(",");

  const viewerId = Number(viewer?.id);
  const checkOwnership = Number.isSafeInteger(viewerId) && viewerId > 0 && Number(viewer?.access) !== 100;
  const ownershipSql = checkOwnership
    ? `, EXISTS (SELECT 1 FROM sold_items s WHERE s.buyer_id = ? AND s.item_id = m.id AND ${soldItemAccessCondition("s")}) AS viewer_owns_item`
    : "";
  const guestFilter = !checkOwnership && Number(viewer?.access) !== 100 ? " AND m.admin_only = 0" : "";
  const params = checkOwnership ? [viewerId, ...ids] : ids;
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT m.*${ownershipSql} FROM \`${table}\` m WHERE m.id IN (${placeholders}) AND m.deleted_at IS NULL${guestFilter}`,
      params,
    );
    const map = new Map<number, Product>();
    for (const row of rows) {
      const p = rowToProduct(row, viewer, checkOwnership && Number(row.viewer_owns_item) === 1);
      if (p) map.set(p.id, p);
    }
    return ids.map((id) => map.get(id)).filter((p): p is Product => p != null);
  } catch (err) {
    console.error("[getMarketItemsByIds] MySQL query failed:", err);
    return [];
  }
}

export interface HomeSection {
  title: string;
  items: Product[];
  /** "Browse all" link shown next to the section title on the home page. */
  browseAllHref?: string;
}

const HOME_SECTION_ITEM_LIMIT = 9;

type HomeSectionConfig = {
  title: string;
  slugs: string[];
  /** Rows fetched before optional dedupe (defaults to {@link HOME_SECTION_ITEM_LIMIT}). */
  fetchLimit?: number;
  /** Keep one item per underlying audio file / track name. */
  dedupeAudio?: boolean;
  /** "Browse all" link shown next to the section title on the home page. */
  browseAllHref?: string;
};

const HOME_SECTIONS: HomeSectionConfig[] = [
  {
    title: "Most Popular Templates",
    slugs: ["after-effects", "premiere-pro", "davinci-resolve"],
    browseAllHref: "/after-effects",
  },
  // { title: "Most Popular Graphics", slugs: ["illustrator"] },
  {
    title: "Most Popular Stock Audio",
    slugs: ["stock-audio"],
    fetchLimit: 36,
    dedupeAudio: true,
    browseAllHref: "/stock-audio",
  },
  { title: "Most Popular Sound FX", slugs: ["sound-fx"], browseAllHref: "/sound-fx" },
];

const ITEM_POPULARITIES_TABLE = "item_popularities";
/** Official marketplace rankings in `item_popularities.valuer_id`. */
const HOME_POPULARITY_VALUER_ID = 6;
const HOME_SECTION_MIN_ITEMS = 1;

/** Same track may exist as multiple marketplace rows — key by file, demo, then title. */
function homeSectionProductKey(product: Product): string {
  const main = product.files?.main?.trim();
  if (main) return `file:${main.toLowerCase()}`;
  const demo = product.demo_url?.trim();
  if (demo) return `demo:${demo.toLowerCase()}`;
  const name = product.name.trim().toLowerCase().replace(/\s+/g, " ");
  return `name:${name}`;
}

function dedupeHomeSectionProducts(products: Product[], limit: number): Product[] {
  const seen = new Set<string>();
  const out: Product[] = [];
  for (const product of products) {
    const key = homeSectionProductKey(product);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(product);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * One UNION ALL round-trip per home section: top 9 by `item_popularities.ranking`
 * (valuer_id = 6). Sections with fewer than 9 ranked items are omitted.
 */
export async function getHomeSections(): Promise<HomeSection[]> {
  const pool = getMysqlPool();
  if (!pool) return [];

  const table = sanitizedTableName();

  const unions = HOME_SECTIONS.map(({ slugs, fetchLimit }) => {
    const placeholders = slugs.map(() => "?").join(",");
    const limit = fetchLimit ?? HOME_SECTION_ITEM_LIMIT;
    return `(SELECT m.* FROM \`${table}\` m
      INNER JOIN \`${ITEM_POPULARITIES_TABLE}\` ip ON ip.item_id = m.id AND ip.valuer_id = ?
      WHERE LOWER(m.index_category_slug) IN (${placeholders}) AND m.author_id = 6 AND m.access = 1 AND m.admin_only = 0
      ORDER BY ip.ranking DESC, m.id DESC
      LIMIT ${limit})`;
  });

  const sql = unions.join(" UNION ALL ");
  const params = HOME_SECTIONS.flatMap((s) => [HOME_POPULARITY_VALUER_ID, ...s.slugs]);

  try {
    const [rows] = await pool.query<RowDataPacket[]>(sql, params);
    const slugToSection = new Map<string, number>();
    HOME_SECTIONS.forEach((section, i) => {
      for (const slug of section.slugs) {
        slugToSection.set(slug.toLowerCase(), i);
      }
    });

    const buckets: Product[][] = HOME_SECTIONS.map(() => []);

    for (const row of rows) {
      const p = rowToProduct(row);
      if (!p) continue;
      const slug = p.index_category_slug?.toLowerCase() ?? "";
      const idx = slugToSection.get(slug);
      if (idx != null) buckets[idx].push(p);
    }

    return HOME_SECTIONS.map((section, i) => {
      let items = buckets[i];
      if (section.dedupeAudio) {
        items = dedupeHomeSectionProducts(items, HOME_SECTION_ITEM_LIMIT);
      }
      return { title: section.title, items, browseAllHref: section.browseAllHref };
    }).filter((s) => s.items.length >= HOME_SECTION_MIN_ITEMS);
  } catch (err) {
    console.error("[getHomeSections]", err);
    return [];
  }
}

/** Distinct `sub_category_slug` values for a given `index_category_slug`. */
export async function getSubCategorySlugs(indexCategorySlug: string): Promise<string[]> {
  const pool = getMysqlPool();
  if (!pool || !assertSafeSlug(indexCategorySlug)) return [];

  const connection = process.env.DB_CONNECTION?.toLowerCase();
  if (connection && connection !== "mysql" && connection !== "mariadb") return [];

  const table = sanitizedTableName();

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT sub_category_slug FROM \`${table}\` WHERE LOWER(index_category_slug) = LOWER(?) AND author_id = 6 AND access = 1 AND admin_only = 0 AND sub_category_slug IS NOT NULL AND sub_category_slug != ''`,
      [indexCategorySlug],
    );
    const set = new Set<string>();
    for (const row of rows) {
      const raw = String(row.sub_category_slug ?? "").trim();
      if (!raw) continue;
      for (const part of raw.split(",")) {
        const slug = part.trim();
        if (slug) set.add(slug);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    console.error("[getSubCategorySlugs] MySQL query failed:", err);
    return [];
  }
}

/** Public Next.js Spunkram storefront; does not change Laravel's private flags. */
export async function getSpunkramStorefrontItems(itemId?: number): Promise<Product[]> {
  const pool = getMysqlPool();
  if (!pool) return [];
  const table = sanitizedTableName();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM \`${table}\` WHERE author_id = 1691 AND access = 1${itemId == null ? "" : " AND id = ?"} ORDER BY id DESC LIMIT 500`,
    itemId == null ? [] : [itemId],
  );
  return rows.map((row) => rowToProduct({ ...row, admin_only: 0 } as RowDataPacket))
    .filter((product): product is Product => product != null);
}
