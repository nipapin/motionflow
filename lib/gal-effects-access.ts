import "server-only";

import { getActiveAuthorSubscription } from "@/lib/cep-entitlements";
import { PREMIERE_GAL_AUTHOR_ID } from "@/lib/premiere-gal-paddle-config";
import { userOwnsItem } from "@/lib/purchases";
import { normalizePackManifest } from "@/lib/packages-pack-diff";
import {
  loadGalEffectsAssetsManifest,
  loadGalEffectsCatalog,
  type GalEffectsAssetsManifest,
  type GalEffectsCatalog,
  type GalEffectsHost,
} from "@/lib/gal-toolkit-effects";

export type GalPlan = "free" | "toolkit" | "max";
type Fields = Record<string, unknown>;
type Rules = ReadonlyMap<string, ReadonlySet<GalPlan>>;
type Source = { fields: Fields; folder: string[]; anchorDepth: number };

const PLANS = ["free", "toolkit", "max"] as const;
const TOOLKIT_ITEMS = { PR: 1102, AE: 813 } as const;
const AUDIO_TYPES = ["wav", "mp3", "ogg", "m4a", "aac", "aif", "aiff", "flac"];
const DIRECT_TYPES = ["mogrt", "mp4", "mov", "m4v", "webm", "avi", "mxf", "png", "jpg", "jpeg",
  "webp", "gif", "tif", "tiff", "bmp", ...AUDIO_TYPES, "ffx"];
const SOURCE_TYPES = new Set([...DIRECT_TYPES, "prproj", "aep", "aepx"]);

function record(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function validSegment(value: string): boolean {
  return Boolean(value.trim() && value !== "." && value !== ".." && !/[\\/:\0]/.test(value));
}

function folder(value: string): string[] {
  return value.split(/[\\/]/);
}

export function isGalAudioPath(path: string): boolean {
  return AUDIO_TYPES.some(type => path.toLowerCase().endsWith(`.${type}`));
}

/** Assets, legacy Projects, and the historical SFX location share a source path. */
export function galSourcePath(path: string): string | null {
  const parts = folder(path);
  if (!parts.every(validSegment)) return null;
  const type = parts.at(-1)?.split(".").at(-1)?.toLowerCase();
  if (!type || !SOURCE_TYPES.has(type)) return null;
  if (parts[0] === "Assets" || parts[0] === "Projects" || (parts[0] === "Previews" && isGalAudioPath(path))) {
    parts.shift();
  } else if (["Previews", "Startup", "Fonts"].includes(parts[0])) {
    return null;
  }
  return parts.length ? parts.join("/") : null;
}

function itemPlans(item: Fields): Set<GalPlan> {
  if (item.enabled === false) return new Set();
  const explicit = Object.hasOwn(item, "available");
  const list = explicit ? item.available : item.plan;
  const values = (Array.isArray(list) ? list : explicit ? [] : [list])
    .map(value => text(value).trim().toLowerCase());
  if (!explicit) {
    values.push("max");
    if (values.includes("demo")) values.push("free");
  }
  return new Set(PLANS.filter(plan => values.includes(plan)));
}

function bindSources(inherited: Source[] | undefined, values: unknown, depth: number): Source[] | undefined {
  if (values === undefined) return inherited;
  if (!Array.isArray(values)) return [];
  return values.map(raw => {
    const fields = record(raw);
    const identity = (source: Fields) => [text(source.type).toLowerCase(), text(source.orientation)].join(":");
    const previous = inherited?.find(source => identity(source.fields) === identity(fields));
    const sourceFolder = text(fields.source_folder);
    return {
      fields: { ...previous?.fields, ...fields },
      folder: Object.hasOwn(fields, "source_folder") ? (sourceFolder ? folder(sourceFolder) : []) : previous?.folder ?? [],
      anchorDepth: Object.hasOwn(fields, "source_folder") ? depth : previous?.anchorDepth ?? depth,
    };
  });
}

function buildRules(catalog: GalEffectsCatalog, manifest: unknown, freeProjectCleanup = false): Rules {
  const rules = new Map<string, Set<GalPlan>>();
  const sharedProjects = new Map<string, Set<GalPlan>>();
  const freeProjects = new Set<string>();
  const manifestPaths = new Map<string, Set<string>>();
  for (const path of normalizePackManifest(manifest).keys()) {
    if (path.startsWith("Previews/")) continue;
    const canonical = galSourcePath(path);
    if (!canonical) continue;
    const key = canonical.toLowerCase();
    const matches = manifestPaths.get(key) ?? new Set();
    matches.add(canonical);
    manifestPaths.set(key, matches);
  }

  const projectTypes = catalog.host === "PR" ? ["prproj"] : ["aep", "aepx"];
  const directTypes = DIRECT_TYPES.filter(type => catalog.host === "PR" ? type !== "ffx" : type !== "mogrt");
  const settings = record(catalog.settings.inside_option_sets);

  function restrict(target: Map<string, Set<GalPlan>>, key: string, plans: Set<GalPlan>) {
    const previous = target.get(key);
    target.set(key, previous ? new Set([...previous].filter(plan => plans.has(plan))) : new Set(plans));
  }

  function add(path: string[], plans: Set<GalPlan>, args: Fields = {}, target = rules) {
    const customFolder = text(args.custom_files_folder);
    const parts = customFolder ? ["_Files", ...folder(customFolder), path.at(-1)!] : path;
    if (!parts.every(validSegment)) return;
    const key = galSourcePath(`Assets/${parts.join("/")}`);
    if (!key) return;
    restrict(target, key, plans);
    // Only a Free card actually resolved to this project qualifies. A free
    // MOGRT in a folder with a paid group project must not open that project.
    if (freeProjectCleanup && catalog.host === "PR" && target === rules &&
        plans.has("free") && /\.prproj$/i.test(key)) freeProjects.add(key);
  }

  function addNamed(path: string[], item: Fields, args: Fields, sources: Source[] | undefined) {
    const name = text(item.name);
    if (!validSegment(name)) return;
    const plans = itemPlans(item);
    if (sources) {
      for (const source of sources) {
        const type = text(source.fields.type).toLowerCase();
        if (!directTypes.includes(type) && !projectTypes.includes(type)) continue;
        const sourceArgs = { ...args, ...record(source.fields.custom_args), filetype: type };
        const segments = source.fields.source_file_segments;
        if (Array.isArray(segments)) {
          const parts = segments.map(text);
          if (parts.every(validSegment) && parts.at(-1)?.toLowerCase().endsWith(`.${type}`)) add(parts, plans, sourceArgs);
          continue;
        }
        const { anchorDepth } = source;
        const dir = [...path.slice(0, anchorDepth), ...source.folder, ...path.slice(anchorDepth)];
        const stem = type === "prproj" ? dir.at(-1)! : text(source.fields.name) || name;
        if (validSegment(stem)) add([...dir, `${stem}.${type}`], plans, sourceArgs);
      }
      return;
    }

    const group = path.at(-1)!;
    const direct = directTypes.map(type => [...path, `${name}.${type}`]);
    const projects = projectTypes.flatMap(type => [
      [...path, `${name}.${type}`], [...path, `${group}.${type}`], [...path.slice(0, -1), `${group}.${type}`],
    ]);
    const matches = (parts: string[]) => manifestPaths.get(parts.join("/").toLowerCase());

    // Index every real shared project against all cards in its group. The whole
    // file is delivered, including sequences besides the one selected by CEP.
    for (const type of projectTypes) {
      for (const parts of [[...path, `${group}.${type}`], [...path.slice(0, -1), `${group}.${type}`]]) {
        for (const match of matches(parts) ?? []) add(match.split("/"), plans, args, sharedProjects);
      }
    }
    const foundDirect = direct.flatMap(parts => [...(matches(parts) ?? [])]);
    const foundProject = projects.find(parts => matches(parts)?.size);
    for (const match of foundDirect.length ? foundDirect : foundProject ? matches(foundProject)! : []) {
      add(match.split("/"), plans, args);
    }
  }

  function addLegacy(path: string[], key: string, item: Fields, group: Fields, variant: Fields = {}) {
    const entry = record(record(variant.preview)[key]);
    const args = { ...record(item.custom_args), ...record(entry.custom_args) };
    const sourceDir = text(variant.source_folder);
    const dir = sourceDir ? folder(sourceDir) : path;
    const variantGroup = { ...group, ...variant };
    const name = text(entry.name ?? item.name) || key;
    const stem = variantGroup.preview_name_instead_id ? name : key;
    const plans = itemPlans(item);
    const type = text(variant.source_type).toLowerCase();
    if (group.name_based && group.auto_source && !type) {
      addNamed(dir, { ...item, name }, args, undefined);
      return;
    }
    if (group.name_based && type) {
      const sourceName = type === "prproj" ? dir.at(-1)! : text(variant.source_name) || text(args.multiuse_ref_mogrt) || name;
      const segments = variant.source_file_segments;
      if (validSegment(sourceName)) add(Array.isArray(segments) ? segments.map(text) : [...dir, `${sourceName}.${type}`], plans, args);
      return;
    }
    const filetype = text(args.filetype).toLowerCase().replace(/^\./, "");
    if (variant.custom_source_type == null && variantGroup.is_presets) {
      if (catalog.host === "AE") add([...dir, `${stem}.${filetype || "ffx"}`], plans);
    } else if ((variant.custom_source_type == null && variantGroup.is_audio) || AUDIO_TYPES.includes(filetype)) {
      const previewFolder = text(variantGroup.custom_folder);
      const previewDir = previewFolder ? [...path.slice(0, -1), previewFolder] : path;
      for (const source of [dir, previewDir]) {
        for (const base of [stem, key, name]) {
          for (const ext of AUDIO_TYPES) add([...source, `${base}.${ext}`], plans);
        }
      }
    } else if (variant.custom_source_type == null && variantGroup.is_footage) {
      add([...dir, `${stem}.${filetype || text(variantGroup.is_footage).toLowerCase() || "mp4"}`], plans);
    } else if (catalog.host === "AE") {
      const project = [...dir.slice(0, -1), text(variantGroup.aep_file_name ?? entry.aep_file_name ?? item.aep_file_name ?? args.aep_file_name) || dir.at(-1)!];
      const individual = variantGroup.individual_comp ?? entry.individual_comp ?? item.individual_comp ?? args.individual_comp;
      add(individual ? [...project, `${name}.aep`] : [...project.slice(0, -1), `${project.at(-1)}.aep`], plans);
    } else if ((args.custom_source_type || variantGroup.custom_source_type || settings.source_type) === "MOGRT") {
      add([...dir, `${text(args.multiuse_ref_mogrt) || stem}.mogrt`], plans, args);
    } else {
      add([...dir, `${dir.at(-1)}.prproj`], plans, args);
    }
  }

  function visit(value: unknown, path: string[] = [], inheritedArgs: Fields = {}, inheritedSources?: Source[], inheritedAudio = false) {
    const groups = Array.isArray(value) ? value.map(raw => [text(record(raw).name), raw] as const) : Object.entries(record(value));
    for (const [name, raw] of groups) {
      if (!validSegment(name)) continue;
      const group = record(raw);
      const dir = [...path, name];
      const audio = inheritedAudio || Boolean(group.is_audio);
      if (Object.hasOwn(group, "preview")) {
        const variants = Object.values(record(group.variants)).map(record);
        for (const [key, entry] of Object.entries(record(group.preview))) {
          if (!validSegment(key) || !entry || typeof entry !== "object") continue;
          for (const variant of variants.length ? variants : [{}]) addLegacy(dir, key, record(entry), { ...group, is_audio: audio }, variant);
        }
      } else if (Array.isArray(value)) {
        const args = { ...inheritedArgs, ...record(group.custom_args) };
        const sources = bindSources(inheritedSources, group.sources, dir.length);
        if (Array.isArray(group.items)) {
          for (const rawItem of group.items) {
            const item = record(rawItem);
            addNamed(dir, item, { ...args, ...record(item.custom_args) }, bindSources(sources, item.sources, dir.length));
          }
        } else visit(group.children, dir, args, sources, audio);
      } else if (name !== "options") visit(group, dir, {}, undefined, audio);
    }
  }

  visit(catalog.content);
  for (const [path, plans] of sharedProjects) {
    if (rules.has(path)) restrict(rules, path, plans);
  }
  // Gal Free imports the complete file and removes paid sequences in Premiere.
  // The download itself includes those sequences, even after panel cleanup.
  for (const path of freeProjects) rules.get(path)?.add("free");
  return rules;
}

const cachedRules = new Map<string, { catalogEtag: string; manifestEtag: string; rules: Rules }>();

export async function loadGalSourceRules(
  host: GalEffectsHost,
  opts: { fresh?: boolean; manifest?: GalEffectsAssetsManifest; freeProjectCleanup?: boolean } = {},
): Promise<Rules | null> {
  const [catalog, manifest] = await Promise.all([
    loadGalEffectsCatalog(host, opts),
    opts.manifest ? { ok: true as const, data: opts.manifest } : loadGalEffectsAssetsManifest(host, opts),
  ]);
  if (!catalog.ok || !catalog.data.catalog_key.toLowerCase().endsWith(".gal") || !manifest.ok) return null;
  const cacheKey = host === "PR" && opts.freeProjectCleanup ? "PR:free-cleanup" : host;
  const cached = cachedRules.get(cacheKey);
  if (cached?.catalogEtag === catalog.data.etag && cached.manifestEtag === manifest.data.etag) return cached.rules;
  const rules = buildRules(catalog.data, manifest.data.manifest, opts.freeProjectCleanup);
  cachedRules.set(cacheKey, { catalogEtag: catalog.data.etag, manifestEtag: manifest.data.etag, rules });
  return rules;
}

export async function resolveGalPlan(userId: number, host: GalEffectsHost): Promise<GalPlan> {
  const [subscription, ownsToolkit] = await Promise.all([
    getActiveAuthorSubscription(userId, PREMIERE_GAL_AUTHOR_ID), userOwnsItem(userId, TOOLKIT_ITEMS[host]),
  ]);
  if (subscription.active) return "max";
  return ownsToolkit ? "toolkit" : "free";
}
