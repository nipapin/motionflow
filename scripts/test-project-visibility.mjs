import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { compileTestFixture } from "./lib/test-fixture-runtime.mjs";
import ts from 'typescript';
import { soldItemAccessCondition } from '../lib/campaigns/core.mjs';
const require = createRequire(import.meta.url);
function loader(mocks = {}) {
  const cache = new Map();
  function load(name) {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name === 'server-only') return {};
    if (name === '@/lib/campaigns/core.mjs') return { soldItemAccessCondition };
    if (!name.startsWith('@/')) return require(name);
    if (cache.has(name)) return cache.get(name);
    const compiledFixture = compileTestFixture(new URL(`../${name.slice(2)}.ts`, import.meta.url), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
    const exports = {}; cache.set(name, exports);
    compiledFixture.runIsolated({ exports, require: load, process: { env: {} }, console, URL, URLSearchParams, Buffer });
    return exports;
  }
  return load;
}
const publicItem = { id: 1, author_id: 42, admin_only: 0, access: 1, files: '{}' };
const privateItem = { ...publicItem, id: 2, admin_only: 1 };
test('private projects allow only their uploader and administrators', () => {
  const { canViewMarketplaceItem: allowed } = loader()('@/lib/market-item-visibility');
  for (const viewer of [null, { id: 43, access: 2 }, { id: 43, access: 50 }]) {
    assert.equal(allowed(publicItem, viewer), true);
    assert.equal(allowed(privateItem, viewer), false);
  }
  assert.equal(allowed(privateItem, { id: '42', access: 2 }), true);
  assert.equal(allowed(privateItem, { id: 43, access: '100' }), true);
});
test('private items remain hidden unless the signed-in viewer owns them or has author access', async () => {
  const calls = [];
  const { getMarketItemsByIds } = loader({ '@/lib/db': { getMysqlPool: () => ({ query: async (sql, args) => {
    calls.push({ sql, args });
    return [[publicItem, { ...privateItem, viewer_owns_item: args[0] === 44 ? 1 : 0 }]];
  } }) }, '@/lib/product-ui': { softwareLabelToSlug: (s) => s } })('@/lib/market-items');
  assert.deepEqual(Array.from(await getMarketItemsByIds([2, 1]), p => p.id), [1]);
  assert.match(calls.at(-1).sql, /AND m\.admin_only = 0/);
  assert.deepEqual(Array.from(await getMarketItemsByIds([2, 1], { id: 42, access: 2 }), p => p.id), [2, 1]);
  assert.match(calls.at(-1).sql, /s\.buyer_id = \? AND s\.item_id = m\.id AND s\.status = 1/);
  assert.deepEqual(Array.from(calls.at(-1).args), [42, 2, 1]);
  const [granted] = await getMarketItemsByIds([2], { id: 44, access: 0 });
  assert.equal(granted.id, 2);
  assert.equal(granted.admin_only, true);
  assert.deepEqual(Array.from(await getMarketItemsByIds([2, 1], { id: 43, access: 50 }), p => p.id), [1]);
  assert.deepEqual(Array.from(await getMarketItemsByIds([2, 1], { id: 43, access: 100 }), p => p.id), [2, 1]);
});
test('fileless metadata survives parsing and preserves Paddle checkout configuration', async () => {
  const fileless = { ...publicItem, files: '{"no_file":true,"image":"cover"}', json_args: 'pri_test' };
  const { getMarketItemsByIds } = loader({ '@/lib/db': { getMysqlPool: () => ({ query: async () => [[fileless]] }) }, '@/lib/product-ui': {} })('@/lib/market-items');
  const [product] = await getMarketItemsByIds([1]);
  assert.equal(product.files.no_file, true);
  assert.equal(product.files.main, undefined);
  assert.equal(product.json_args, 'pri_test');
  const { normalizeProductFiles } = loader()('@/lib/product-ui');
  assert.equal(normalizeProductFiles(fileless.files).no_file, true);
});
test('Spunkram previews honor no_video and never infer a video from an image-only item', async () => {
  const coverOnly = { ...publicItem, files: '{"image":"cover"}' };
  const disabled = { ...coverOnly, id: 2, files: '{"image":"cover","video":"trailer","no_video":true}', youtube_preview: 'dQw4w9WgXcQ' };
  const withPreview = { ...coverOnly, id: 3, files: '{"image":"cover","video":"trailer"}' };
  const load = loader({ '@/lib/db': { getMysqlPool: () => ({
    query: async () => [[coverOnly, disabled, withPreview]],
  }) } });
  const { getSpunkramStorefrontItems } = load('@/lib/market-items');
  const { productCardVideoSrc, productPreviewVideoUrl } = load('@/lib/product-ui');
  const [still, hidden, playable] = await getSpunkramStorefrontItems();
  const onlyExplicit = { allowLegacyFileFallback: false };

  assert.equal(productCardVideoSrc(still, onlyExplicit), undefined);
  assert.match(productCardVideoSrc(still), /cover\.mp4$/);
  assert.equal(hidden.files.no_video, true);
  assert.equal(productCardVideoSrc(hidden), undefined);
  assert.equal(productPreviewVideoUrl(hidden), undefined);
  assert.match(productCardVideoSrc(playable, onlyExplicit), /trailer\.mp4$/);
});

function guardedRoutes(product) {
  let mutations = 0;
  const user = { id: 42, access: 2 };
  const forbidden = () => { mutations++; throw new Error('Must reject before any entitlement, rate, log, or download write'); };
  const load = loader({
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/resolve-request-user': { requestHasCepBearer: () => true, resolveRequestUser: async () => user },
    '@/lib/market-items': { getMarketItemsByIds: async (ids, viewer) => { assert.equal(viewer, user); return product ? [product] : []; } },
    '@/lib/db': { getPool: forbidden }, '@/lib/purchases': { userOwnsItem: forbidden },
    '@/lib/motionflow-urls': {}, '@/lib/motionflow-upstream-download': {}, '@/lib/marketplace-r2-presign': {},
    '@/lib/marketplace-download-rate-limit': { checkMarketplaceDownloadRateLimit: forbidden },
    '@/lib/product-ui': { productKind: forbidden }, '@/lib/subscriptions': { hasActiveMotionflowSubscription: forbidden },
    '@/lib/cep-entitlements': { getActiveAuthorSubscription: forbidden }, '@/lib/user-activity': { withDownloadActivity: forbidden },
  });
  return { load, mutations: () => mutations };
}
test('fileless products cannot download even when a user is signed in; no counters are charged', async () => {
  const { load, mutations } = guardedRoutes({ ...publicItem, files: { no_file: true } });
  const response = await load('@/app/(main)/api/download/[itemId]/route').GET({}, { params: Promise.resolve({ itemId: '1' }) });
  assert.equal(response.status, 404);
  assert.equal(response.body.error, 'NO_PROJECT_FILE');
  const access = await load('@/app/(main)/api/me/can-download/route').GET({ nextUrl: new URL('http://localhost/?itemId=1') });
  assert.equal(access.body.canDownload, false);
  assert.equal(mutations(), 0);
});
test('hidden or missing item never inherits download permission from a subscription', async () => {
  const { load, mutations } = guardedRoutes(null);
  const response = await load('@/app/(main)/api/me/can-download/route').GET({ nextUrl: new URL('http://localhost/?itemId=2') });
  assert.equal(response.body.canDownload, false);
  assert.equal(mutations(), 0);
});

test('private CEP packs require the linked marketplace purchase for non-admins', async () => {
  const project = { id: 9, author_id: 1691, visible: true, admin_only: true, marketplace_item_id: 7414 };
  const author = { id: 1691 };
  let owned = true;
  const { userCanDownloadCepPack, resolveCepPackDownload } = loader({
    '@/lib/db': {},
    '@/lib/paddle-accounting/catalog.mjs': {},
    '@/lib/motionflow-urls': {},
    '@/lib/purchases': { userOwnsItem: async (buyerId, itemId) => {
      assert.equal(buyerId, 17);
      assert.equal(itemId, 7414);
      return owned;
    } },
    '@/lib/packages-admin': { isPackagesAdmin: () => false, getPackagesAuthorById: async () => author },
    '@/lib/packages-projects': { getPackagesProjectById: async () => project },
    '@/lib/packages-marketplace-id': {},
  })('@/lib/cep-entitlements');
  const request = { userId: 17, packId: 9, cfg: { authorId: 1691 } };

  assert.equal((await userCanDownloadCepPack(request)).ok, true);
  assert.equal((await resolveCepPackDownload(request)).project, project);
  owned = false;
  assert.equal((await userCanDownloadCepPack(request)).error, 'NOT_FOUND');
  assert.equal(await resolveCepPackDownload(request), null);
});

test('extension-only marketplace items never stream a project archive through the generic download API', async () => {
  const { load, mutations } = guardedRoutes({
    ...publicItem, extension_slug: 'spunkram', files: { main: 'old.zip' },
  });
  const result = await load('@/app/(main)/api/download/[itemId]/route').GET({}, { params: Promise.resolve({ itemId: '1' }) });
  assert.equal(result.status, 409);
  assert.equal(result.body.message, 'Available only in Spunkram Library');
  assert.equal(mutations(), 0);
});

test('extension notification gives an install action without starting a download', () => {
  const messages = [];
  const { notifyExtensionDownload } = loader({
    sonner: { toast: { info: (title, options) => messages.push({ title, options }) } },
  })('@/lib/open-marketplace-download');
  notifyExtensionDownload({ name: 'Spunkram Library' });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].title, 'Available only in Spunkram Library');
  assert.equal(messages[0].options.action.label, 'Get the extension');
});

test('the standalone DaVinci Resolve pack requires individual ownership for downloads', async () => {
  const itemId = 3114;
  const item = { ...publicItem, id: itemId, author_id: 1691, files: {}, price: 49 };
  let owns = false;
  const irrelevant = () => assert.fail('Subscriptions must not grant the separately sold pack');
  const load = loader({
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/resolve-request-user': { requestHasCepBearer: () => true, resolveRequestUser: async () => ({ id: 42 }) },
    '@/lib/market-items': { getMarketItemsByIds: async () => [item] },
    '@/lib/purchases': { userOwnsItem: async () => owns },
    '@/lib/db': {}, '@/lib/motionflow-urls': {}, '@/lib/motionflow-upstream-download': {},
    '@/lib/marketplace-r2-presign': {}, '@/lib/marketplace-download-rate-limit': {},
    '@/lib/product-ui': { productKind: () => 'template' },
    '@/lib/subscriptions': { hasActiveMotionflowSubscription: irrelevant },
    '@/lib/cep-entitlements': { getActiveAuthorSubscription: irrelevant },
    '@/lib/user-activity': { withDownloadActivity: (_params, download) => download({}) },
  });
  const canDownload = load('@/app/(main)/api/me/can-download/route').GET;
  const request = { nextUrl: new URL(`http://localhost/?itemId=${itemId}`) };
  assert.equal((await canDownload(request)).body.canDownload, false);

  const download = await load('@/app/(main)/api/download/[itemId]/route').GET(
    {}, { params: Promise.resolve({ itemId: String(itemId) }) },
  );
  assert.equal(download.status, 403);
  assert.equal(download.body.error, 'NOT_OWNED');

  owns = true;
  assert.equal((await canDownload(request)).body.canDownload, true);
});
