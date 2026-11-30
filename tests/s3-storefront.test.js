import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resetS3TokenCache, toStorefrontS3Product } from '../worker/services/s3Service.js';
import { CACHE_TTL_MS, getS3StorefrontProducts, resetS3StorefrontCache } from '../worker/services/s3Storefront.js';
import { mergeS3Products } from '../src/features/catalog/services/s3Merge.js';

const env = { S3_USERNAME: 'u', S3_PASSWORD: 'p', S3_BRANCH_ID: '9099', S3_BASE_URL: 'https://s3.test' };

// AllPageV2 row exactly as documented in "Tài liệu API tích hợp S3POS Retail v1.5.2", 5.4.
const row = (id, extra = {}) => ({
  id, name: `SP ${id}`, code: `893${id}`, sku: `SKU${id}`, category_id: 7, description: 'Mô tả',
  price: 946000, wholesale_price: 700000, status: 'active', unit_name: 'Chai',
  quantity_on_hand: 5, inventory: true, vat: 10, image: `https://img.test/${id}.jpg`,
  attributes: '{"secret":1}', time_stamp: '2026-11-20T08:00:00Z', ...extra
});

function s3Fetch(pages, calls = []) {
  return async (url) => {
    calls.push(url);
    if (url.includes('/Vision/Accounts/Login/v3')) {
      return { ok: true, status: 200, json: async () => ({ AuthenticationData: { AccessToken: 'tok' } }) };
    }
    const page = Number(/AllPageV2\/(\d+)/.exec(url)?.[1]);
    if (page) {
      const data = pages[page - 1] || [];
      return { ok: true, status: 200, json: async () => ({ Data: data, Total: pages.flat().length }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

test('storefront shape exposes display fields only, never wholesale price or attributes', () => {
  const product = toStorefrontS3Product(row(101));
  assert.equal(product.s3ProductId, 101);
  assert.equal(product.price, 946000);
  assert.equal(product.quantityOnHand, 5);
  assert.equal(product.inStock, true);
  assert.equal(product.vat, 10);
  assert.equal(product.barcode, '893101');
  assert.equal('wholesale_price' in product || 'wholesalePrice' in product, false);
  assert.equal('attributes' in product, false);

  const soldOut = toStorefrontS3Product(row(102, { quantity_on_hand: 0, inventory: false }));
  assert.equal(soldOut.inStock, false);
  assert.equal(soldOut.quantityOnHand, 0);
  // Live S3 returns inventory=true for sold-out products too: quantity 0 = hết hàng.
  const zero = toStorefrontS3Product(row(103, { quantity_on_hand: 0, inventory: true }));
  assert.equal(zero.inStock, false);
  assert.equal(zero.quantityOnHand, 0);
});

test('feed pages through AllPageV2 at the configured branch and caches for 5 minutes', async () => {
  resetS3TokenCache();
  resetS3StorefrontCache();
  const calls = [];
  // A full first page (100 rows = pageSize) forces a second page request.
  const firstPage = Array.from({ length: 100 }, (_, index) => row(index + 1));
  const fetchFn = s3Fetch([firstPage, [row(101)]], calls);
  const first = await getS3StorefrontProducts({ env, fetchFn, now: 1000 });
  assert.equal(first.status, 200);
  assert.equal(first.body.products.length, 101);
  assert.equal(first.body.products.at(-1).s3ProductId, 101);
  const listCalls = calls.filter(url => url.includes('AllPageV2'));
  assert.equal(listCalls.length, 2);
  assert(listCalls.every(url => /[?&]branchId=9099\b/.test(url)));

  const before = calls.length;
  const cached = await getS3StorefrontProducts({ env, fetchFn, now: 1000 + CACHE_TTL_MS - 1 });
  assert.equal(cached.body, first.body);
  assert.equal(calls.length, before, 'within TTL the feed must not call S3');
});

test('feed serves the last good copy when S3 fails, and 503 when it never worked', async () => {
  resetS3TokenCache();
  resetS3StorefrontCache();
  await getS3StorefrontProducts({ env, fetchFn: s3Fetch([[row(1)]]), now: 0 });
  const down = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const stale = await getS3StorefrontProducts({ env, fetchFn: down, now: CACHE_TTL_MS + 1 });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.products.length, 1);

  resetS3TokenCache();
  resetS3StorefrontCache();
  // S3 answers errors as {"Data":[],"Total":0} with HTTP 200: that is "unknown", not "no products".
  const empty = await getS3StorefrontProducts({ env, fetchFn: s3Fetch([[]]), now: 0 });
  assert.equal(empty.status, 503);

  const notConfigured = await getS3StorefrontProducts({ env: {}, fetchFn: down });
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.body.code, 's3_not_configured');
});

test('merge takes price, stock and availability from S3, keeps web content, lists S3-only products', () => {
  const web = [
    { id: 'rilastil-1', s3ProductId: 1, name: 'Web name', price: 851400, originalPrice: 946000, uses: 'Nội dung web' },
    { id: 'rilastil-2', s3ProductId: 2, name: 'Hết hàng', price: 100 },
    { id: 'local-only', name: 'Chưa map', price: 50 }
  ];
  const feed = [
    toStorefrontS3Product(row(1, { price: 999999 })),
    toStorefrontS3Product(row(2, { quantity_on_hand: 0, inventory: false })),
    toStorefrontS3Product(row(9))
  ];
  const merged = mergeS3Products(web, feed);
  const byId = new Map(merged.map(p => [p.id, p]));
  assert.equal(byId.get('rilastil-1').price, 999999, 'S3 decides the selling price');
  assert.equal(byId.get('rilastil-1').originalPrice, 0, 'a list price below the S3 price is no longer a discount');
  assert.equal(byId.get('rilastil-1').uses, 'Nội dung web');
  assert.equal(byId.get('rilastil-1').inStock, true);
  assert.equal(byId.get('rilastil-1').stockQuantity, 5);
  assert.equal(byId.get('rilastil-2').inStock, false);
  assert.equal(byId.get('rilastil-2').price, 946000);
  assert.equal(byId.get('local-only').inStock, false, 'a product S3 does not list is not sold');
  assert.equal(byId.get('local-only').stockLabel, 'Ngừng bán');

  // Firestore flash-sale override (Rakta 89.500đ) loses to the S3 price; a real list price stays.
  const [rakta] = mergeS3Products([{ id: 'dvah-rakta', s3ProductId: 1, price: 89500, originalPrice: 1200000 }], feed);
  assert.equal(rakta.price, 999999);
  assert.equal(rakta.originalPrice, 1200000);
  assert.equal(byId.get('s3-9').price, 946000, 'S3-only products are priced from S3');
  assert.equal(byId.get('s3-9').source, 's3');
  assert.equal(merged.length, 4);
  assert.deepEqual(mergeS3Products(web, []), web, 'an empty feed changes nothing');
});

test('worker exposes the feed publicly and prices s3- products on the server', () => {
  const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const route = worker.indexOf("url.pathname === '/api/products/s3'");
  const auth = worker.indexOf('const user = await authenticate(request, env);');
  assert(route > 0 && route < auth, 'the S3 feed must be served before authentication');
  assert.match(worker, /\/\^s3-\(\\d\+\)\$\//);
  assert.match(worker, /price: row\.price, s3ProductId: row\.s3ProductId/);
  // Every cart line with an S3 id is charged the S3 price, and refused when S3 no longer sells it.
  assert.match(worker, /products\[index\] = \{ \.\.\.product, price: row\.price \}/);
  assert.match(worker, /'product_unavailable', `\$\{product\.name \|\| productIds\[index\]\} hiện đã ngừng bán\.`/);
});
