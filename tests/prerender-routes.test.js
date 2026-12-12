import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPages, prerender, renderPage } from '../scripts/prerender-routes.mjs';

const TEMPLATE = `<!doctype html><html><head>
  <title>SkinID.vn — Trang chủ</title>
  <meta name="description" content="Mô tả trang chủ">
  <link rel="canonical" href="https://skinid.vn/">
  <meta property="og:type" content="website">
  <meta property="og:url" content="https://skinid.vn/">
  <meta property="og:title" content="Trang chủ">
  <meta property="og:description" content="Mô tả">
  <meta property="og:image" content="https://skinid.vn/og-image.jpg">
  <meta name="twitter:title" content="Trang chủ">
<script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>`;

test('GitHub Pages gets a real file for every SPA route, so it answers 200 instead of 404', () => {
  const dist = mkdtempSync(join(tmpdir(), 'skinid-prerender-'));
  try {
    writeFileSync(join(dist, 'index.html'), TEMPLATE);
    const count = prerender(dist);
    assert(count > 50);
    for (const route of ['products', 'blog', 'khuyen-mai' /* chuyển hướng sang /products */, 'chinh-sach-bao-mat', 'huong-dan-mua-hang', 'tra-cuu-cong-bo', 'privacy']) {
      assert(existsSync(join(dist, `${route}.html`)), route);
    }
    const products = readFileSync(join(dist, 'products.html'), 'utf8');
    assert.match(products, /<title>Tất cả sản phẩm — SkinID\.vn<\/title>/);
    assert.match(products, /rel="canonical" href="https:\/\/skinid\.vn\/products"/);
    assert.match(products, /src="\/assets\/app\.js"/, 'the page still boots the SPA from absolute asset paths');
    assert.match(readFileSync(join(dist, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/skinid\.vn\/products<\/loc>/);
    assert.match(readFileSync(join(dist, 'robots.txt'), 'utf8'), /Sitemap: https:\/\/skinid\.vn\/sitemap\.xml/);
    assert.match(readFileSync(join(dist, 'profile.html'), 'utf8'), /noindex/);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('every catalog product and published article gets its own page with its own meta', () => {
  const pages = buildPages('/nonexistent');
  const product = pages.find(page => page.type === 'product' && page.path === page.canonical);
  assert(product, 'product pages exist');
  const html = renderPage(TEMPLATE, product);
  assert.match(html, /<meta property="og:type" content="product">/);
  assert.match(html, /application\/ld\+json/);
  assert(pages.some(page => page.type === 'article' && page.path.startsWith('/blog/')));
  assert.equal(new Set(pages.map(page => page.path)).size, pages.length, 'no route is generated twice');
});

test('meta values are escaped so product text cannot break the HTML', () => {
  const html = renderPage(TEMPLATE, { title: 'A "quoted" <b>', desc: 'x</script><script>alert(1)</script>', canonical: '/x', jsonLd: { name: '</script>' } });
  assert.match(html, /<title>A "quoted" &lt;b&gt;<\/title>/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /"name":"<\/script>"/);
});
