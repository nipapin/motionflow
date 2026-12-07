import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";

test("Stock can request a smaller hover MP4 while downloads and existing clients keep the HD source", async () => {
  const ts = createRequire(import.meta.url)("typescript");
  const fixture = compileTestFixture(new URL("../lib/pexels-videos.ts", import.meta.url), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const video = { id: 12, width: 1080, height: 1920, video_files: [
    { file_type: "video/mp4", width: 720, height: 1280, quality: "hd", link: "medium" },
    { file_type: "video/mp4", width: 1080, height: 1920, quality: "hd", link: "original" },
    { file_type: "video/webm", width: 120, height: 160, link: "webm" },
    { file_type: "video/mp4", width: 0, link: "unknown-size" },
    { file_type: "video/mp4", width: 270, height: 480, quality: "sd", link: "preview" },
  ] };
  const api = {};
  fixture.runModule({
    exports: api,
    process: { env: { PEXELS_API_KEY: "test-key" } },
    fetch: async () => Response.json({ videos: [video, { ...video, id: 13, video_files: [video.video_files[1]] }] }),
  });
  const { fetchPexelsVideos } = api;
  const { results } = await fetchPexelsVideos({ includePreview: true });
  assert.equal(results[0].previewUrl, "preview");
  assert.equal(results[0].videoUrl, "original");
  assert.equal(results[1].previewUrl, "original");
  const legacy = await fetchPexelsVideos();
  assert.equal(legacy.results[0].videoUrl, "original");
  assert.ok(!("previewUrl" in legacy.results[0]));
});
