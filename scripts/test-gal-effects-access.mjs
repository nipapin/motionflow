import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function fixture(content, files = []) {
  const filename = new URL("../lib/gal-effects-access.ts", import.meta.url);
  const source = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const imports = {
    "@/lib/gal-toolkit-effects": {
      loadGalEffectsCatalog: async () => ({ ok: true, data: {
        host: "PR", catalog_key: "test.gal", etag: "catalog", content, settings: {},
      } }),
      loadGalEffectsAssetsManifest: async () => ({ ok: true, data: { etag: "manifest", manifest: [] } }),
    },
    "@/lib/packages-pack-diff": { normalizePackManifest: () => new Map(files.map(path => [path, "hash"])) },
  };
  const api = {};
  new Function("require", "exports", source)(name => imports[name] ?? {}, api);
  return (freeProjectCleanup = false) => api.loadGalSourceRules("PR", { freeProjectCleanup });
}

test("Gal allows the catalog's explicit paths on exactly the configured plans", async () => {
  const load = fixture([{
    name: "Backgrounds",
    sources: [{ type: "MOGRT", source_folder: "MOGRT" }],
    items: [{
      name: "Gold",
      available: ["max", "toolkit"],
      sources: [{ type: "MOGRT", source_file_segments: ["Library", "gold.mogrt"] }],
    }, {
      name: "Silver",
      available: ["max"],
    }],
  }]);

  const rules = await load();
  assert.deepEqual([...rules.get("Library/gold.mogrt")], ["toolkit", "max"]);
  assert.deepEqual([...rules.get("Backgrounds/MOGRT/Silver.mogrt")], ["max"]);
  assert.equal(rules.has("Backgrounds/MOGRT/Gold.mogrt"), false);
});

test("Gal validates explicit paths and intersects plans for a shared project", async () => {
  const project = ["Transitions", "Shared", "Project.prproj"];
  const load = fixture([{
    name: "Transitions",
    sources: [{ type: "PRPROJ", source_file_segments: project }],
    items: [
      { name: "First", available: ["free", "toolkit", "max"] },
      { name: "Second", available: ["max"] },
      { name: "Traversal", available: ["free"], sources: [
        { type: "MOGRT", source_file_segments: ["..", "unsafe.mogrt"] },
      ] },
      { name: "Mismatched type", available: ["free"], sources: [
        { type: "MOGRT", source_file_segments: project },
      ] },
      { name: "Disabled", enabled: false, available: ["free"], sources: [
        { type: "MOGRT", source_file_segments: ["Transitions", "disabled.mogrt"] },
      ] },
    ],
  }]);

  const rules = await load();
  assert.deepEqual([...rules.get(project.join("/"))], ["max"]);
  const cleanup = await load(true);
  assert.deepEqual([...cleanup.get(project.join("/"))].sort(), ["free", "max"]);
  assert.equal((await load()).get(project.join("/")).has("free"), false);
  assert.equal(rules.has("unsafe.mogrt"), false);
  assert.equal(rules.get("Transitions/disabled.mogrt").size, 0);
});

test("Free cleanup only adds a real free PRPROJ source, never a paid-only file or a sibling of a free MOGRT", async () => {
  const paid = { name: "Premium", available: ["max"] };
  const free = { name: "Basic", available: ["free", "max"] };
  const load = fixture([
    { name: "Shared", items: [paid, free] },
    { name: "Mixed", items: [paid, free] },
    { name: "Only paid", items: [paid, { ...free, enabled: false }] },
    { name: "Direct", items: [paid, free], sources: [{ type: "MOGRT", source_file_segments: ["Same.mogrt"] }] },
  ], ["Assets/Shared/Shared.prproj", "Assets/Mixed/Mixed.prproj", "Assets/Mixed/Basic.mogrt",
    "Assets/Only paid/Only paid.prproj"]);
  const wrapped = await load(true);
  assert.deepEqual([...wrapped.get("Shared/Shared.prproj")].sort(), ["free", "max"]);
  for (const file of ["Mixed/Mixed.prproj", "Only paid/Only paid.prproj", "Same.mogrt"]) {
    assert.equal(wrapped.get(file).has("free"), false, file);
  }
  assert.equal((await load()).get("Shared/Shared.prproj").has("free"), false);
});
