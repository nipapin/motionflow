import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function fixture(content) {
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
    "@/lib/packages-pack-diff": { normalizePackManifest: () => new Map() },
  };
  const api = {};
  new Function("require", "exports", source)(name => imports[name] ?? {}, api);
  return api.loadGalSourceRules("PR");
}

test("Gal allows the catalog's explicit paths on exactly the configured plans", async () => {
  const rules = await fixture([{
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

  assert.deepEqual([...rules.get("Library/gold.mogrt")], ["toolkit", "max"]);
  assert.deepEqual([...rules.get("Backgrounds/MOGRT/Silver.mogrt")], ["max"]);
  assert.equal(rules.has("Backgrounds/MOGRT/Gold.mogrt"), false);
});

test("Gal validates explicit paths and intersects plans for a shared project", async () => {
  const project = ["Transitions", "Shared", "Project.prproj"];
  const rules = await fixture([{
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

  assert.deepEqual([...rules.get(project.join("/"))], ["max"]);
  assert.equal(rules.has("unsafe.mogrt"), false);
  assert.equal(rules.get("Transitions/disabled.mogrt").size, 0);
});
