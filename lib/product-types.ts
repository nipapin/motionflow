/** Row shape for `marketplace_items` (MySQL) — matches API/DB JSON. */
export interface ProductFiles {
  no_file?: boolean;
  no_video?: boolean;
  main?: string;
  image?: string;
  video?: string;
}

export interface Product {
  id: number;
  author_id: number;
  admin_only?: boolean;
  access: number;
  price: number;
  team: string | null;
  exclusive: number;
  subscription: number;
  index_category_slug: string;
  sub_category_slug: string;
  name: string;
  /** Pack version for Packages / CEP (nullable until set). */
  version: string | null;
  /** Extension used to access this package, or null for ordinary file delivery. */
  extension_slug?: string | null;
  description: string;
  description_html: string | null;
  description_json: Record<string, string>;
  tags: string;
  has_qty: number;
  attributes: Record<string, string>;
  extra: string | null;
  json_args: string | null;
  /** R2 folder with preview assets rendered as the on-page showcase. */
  showcase_prefix: string | null;
  files: ProductFiles;
  has_demo: number | null;
  demo_url: string | null;
  has_external: number | null;
  external_domain: string | null;
  external_url: string | null;
  youtube_preview: string | null;
  discount_price: number | null;
  discount_start: string | null;
  discount_end: string | null;
  created_at: string;
  updated_at: string;
}
