#!/usr/bin/env node
// Sinh dist/<đường-dẫn>.html cho từng trang của SPA, chạy sau `vite build`.
//
// GitHub Pages chỉ phục vụ file có thật. Không có file thì mọi đường dẫn như /products
// rơi vào 404.html (bản sao index.html): người xem vẫn thấy trang, nhưng Google/Facebook
// nhận mã 404. Mỗi file ở đây là index.html với title/description/canonical/OG riêng,
// nên Pages trả 200 và trình thu thập đọc đúng nội dung trang. Cùng lúc ghi sitemap.xml
// và robots.txt (trên Pages không có Worker để sinh động).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_FIXTURE } from '../src/features/catalog/data/catalogFixture.generated.js';
import { SERVER_ARTICLES } from '../worker/articles.generated.js';
import { POLICY_META_MAP } from '../worker/policies.generated.js';

const ORIGIN = 'https://skinid.vn';
const SITE = 'SkinID.vn';
const DEFAULT_IMAGE = `${ORIGIN}/og-image.jpg`;

const escapeAttr = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeText = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (value, max = 160) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

// Static pages (path → meta). Account/admin pages load but are kept out of search.
const STATIC_PAGES = {
  '/products': { title: 'Tất cả sản phẩm — SkinID.vn', desc: 'Dược mỹ phẩm Rilastil, chăm sóc cơ thể TWON và nước hoa D\'VAH chính hãng. Lọc theo bước chăm sóc, nhu cầu làn da và thương hiệu.', priority: '0.9' },
  '/khuyen-mai': { title: 'Khuyến mãi & Voucher — SkinID.vn', desc: 'Ưu đãi, voucher và combo quà tặng đang áp dụng tại SkinID.vn.', priority: '0.8' },
  '/blog': { title: 'Góc chăm da & Routine — SkinID.vn', desc: 'Cẩm nang chăm sóc da khoa học: routine, hoạt chất và cách chọn dược mỹ phẩm phù hợp.', priority: '0.8' },
  '/goc-cham-da': { title: 'Góc chăm da & Routine — SkinID.vn', desc: 'Cẩm nang chăm sóc da khoa học: routine, hoạt chất và cách chọn dược mỹ phẩm phù hợp.', canonical: '/blog' },
  '/skin-analysis': { title: 'Soi da AI — SkinID.vn', desc: 'Phân tích da AI 3 góc và gợi ý routine dược mỹ phẩm tham khảo dành riêng cho bạn.', priority: '0.8' },
  '/acie': { title: 'ACIE — SkinID.vn', desc: 'ACIE — thiết bị chăm sóc da thông minh từ SkinID, sắp ra mắt.', priority: '0.7' },
  '/tra-cuu-cong-bo': { title: 'Tra cứu phiếu công bố — SkinID.vn', desc: 'Tra cứu phiếu công bố mỹ phẩm và thông tin sản phẩm minh bạch tại SkinID.vn.', priority: '0.7' },
  '/profile': { title: 'Tài khoản — SkinID.vn', desc: 'Quản lý tài khoản, đơn hàng và kết quả soi da tại SkinID.vn.', noindex: true },
  '/admin': { title: 'Quản trị — SkinID.vn', desc: 'Khu vực quản trị SkinID.vn.', noindex: true }
};

// Client-side redirects (React <Navigate>): keep them 200 and point canonical at the target.
// /profile.html, /skin-analysis.html, /acie.html need no entry: they are the very files
// written for /profile, /skin-analysis and /acie.
const REDIRECTS = {
  '/tin-tuc': '/blog', '/acie-vision': '/acie', '/privacy': '/chinh-sach-bao-mat',
  '/shipping': '/chinh-sach-van-chuyen', '/returns': '/chinh-sach-doi-tra',
  '/terms': '/dieu-khoan-giao-dich', '/compliance': '/tra-cuu-cong-bo', '/kiem-chung': '/tra-cuu-cong-bo'
};

function imageUrl(distDir, image, brandSlug) {
  if (!image) return DEFAULT_IMAGE;
  if (/^https?:/.test(image)) return image;
  const candidates = [image];
  // assetUrl() resolves /images/products/<file> into the brand folder at runtime.
  if (image.startsWith('/images/products/') && brandSlug) {
    const file = posix.basename(image);
    candidates.push(`/images/products/${brandSlug}/${file}`, `/images/products/${brandSlug}/${file.replace(new RegExp(`^${brandSlug}-`), '')}`);
  }
  const found = candidates.find(candidate => existsSync(join(distDir, candidate)));
  return found ? `${ORIGIN}${encodeURI(found)}` : DEFAULT_IMAGE;
}

export function renderPage(template, { title, desc, canonical, image = DEFAULT_IMAGE, type = 'website', noindex = false, jsonLd = null }) {
  const url = `${ORIGIN}${canonical}`;
  const setMeta = (html, attr, key, value) => {
    const pattern = new RegExp(`(<meta\\s+${attr}="${key}"\\s+content=")[^"]*(")`);
    return pattern.test(html) ? html.replace(pattern, `$1${escapeAttr(value)}$2`) : html;
  };
  let html = template.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeText(title)}</title>`);
  html = setMeta(html, 'name', 'description', desc);
  html = html.replace(/(<link\s+rel="canonical"\s+href=")[^"]*(")/, `$1${escapeAttr(url)}$2`);
  html = setMeta(html, 'property', 'og:type', type);
  html = setMeta(html, 'property', 'og:url', url);
  html = setMeta(html, 'property', 'og:title', title);
  html = setMeta(html, 'property', 'og:description', desc);
  html = setMeta(html, 'property', 'og:image', image);
  html = setMeta(html, 'name', 'twitter:title', title);
  html = setMeta(html, 'name', 'twitter:description', desc);
  html = setMeta(html, 'name', 'twitter:image', image);
  const extra = [];
  if (noindex) extra.push('<meta name="robots" content="noindex, follow">');
  // "<" escaped so text inside JSON-LD can never close the script element.
  if (jsonLd) extra.push(`<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`);
  return extra.length ? html.replace('</head>', `  ${extra.join('\n  ')}\n</head>`) : html;
}

export function buildPages(distDir) {
  const pages = [];
  for (const [path, meta] of Object.entries(STATIC_PAGES)) {
    pages.push({ path, title: meta.title, desc: meta.desc, canonical: meta.canonical || path, noindex: meta.noindex, sitemap: !meta.noindex && !meta.canonical, priority: meta.priority });
  }
  for (const [path, meta] of Object.entries(POLICY_META_MAP)) {
    pages.push({ path, title: meta.title, desc: meta.desc, canonical: path, sitemap: true, priority: '0.6' });
  }
  for (const product of CATALOG_FIXTURE) {
    const slug = product.slug || product.id;
    const title = `${product.name} - ${product.brand || 'Chính hãng'} | SkinID Dược Mỹ Phẩm`;
    const desc = clip(product.uses || `Dược mỹ phẩm chính hãng ${product.name} của ${product.brand}. Tư vấn chăm sóc da tại SkinID.vn.`);
    const image = imageUrl(distDir, product.image, product.brandSlug);
    const canonical = `/products/${slug}`;
    const jsonLd = {
      '@context': 'https://schema.org/', '@type': 'Product', name: product.name, image: [image], description: desc,
      // No offers/price: the selling price lives in S3 POS and changes without a build,
      // so a price frozen into static HTML would advertise a wrong amount to search engines.
      brand: { '@type': 'Brand', name: product.brand || 'SkinID' }
    };
    const page = { title, desc, canonical, image, type: 'product', jsonLd };
    pages.push({ ...page, path: canonical, sitemap: true, priority: '0.85' });
    // Product links may use the catalog id instead of the slug; both must answer 200.
    if (product.slug && product.id !== product.slug) pages.push({ ...page, path: `/products/${product.id}` });
  }
  for (const article of SERVER_ARTICLES) {
    if (article.status && article.status !== 'published') continue;
    const title = `${article.title} | Cẩm nang Skincare Khoa học SkinID`;
    const desc = clip(article.excerpt || article.title);
    const image = imageUrl(distDir, article.image);
    const canonical = `/blog/${article.id}`;
    const jsonLd = {
      '@context': 'https://schema.org', '@type': 'Article', headline: article.title, description: desc, image: [image],
      datePublished: article.date || undefined, author: { '@type': 'Person', name: article.author || 'Chuyên gia Da liễu SkinID' },
      publisher: { '@type': 'Organization', name: SITE, logo: { '@type': 'ImageObject', url: `${ORIGIN}/images/logo.png` } }
    };
    const page = { title, desc, canonical, image, type: 'article', jsonLd, lastmod: article.updatedAt || article.date };
    pages.push({ ...page, path: canonical, sitemap: true, priority: '0.8' });
    pages.push({ ...page, path: `/goc-cham-da/${article.id}` });
  }
  for (const [path, target] of Object.entries(REDIRECTS)) {
    const meta = STATIC_PAGES[target] || POLICY_META_MAP[target] || { title: SITE, desc: '' };
    pages.push({ path, title: meta.title, desc: meta.desc, canonical: target, noindex: true });
  }
  return pages;
}

function sitemapXml(pages) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [{ path: '/', priority: '1.0' }, ...pages.filter(page => page.sitemap)].map(page => {
    const lastmod = /^\d{4}-\d{2}-\d{2}/.test(page.lastmod || '') ? page.lastmod.slice(0, 10) : today;
    return `  <url>\n    <loc>${escapeText(`${ORIGIN}${page.path === '/' ? '/' : encodeURI(page.path)}`)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <priority>${page.priority || '0.7'}</priority>\n  </url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

export function prerender(distDir) {
  const template = readFileSync(join(distDir, 'index.html'), 'utf8');
  const pages = buildPages(distDir);
  const seen = new Set();
  for (const page of pages) {
    if (seen.has(page.path)) continue;
    seen.add(page.path);
    // "<path>.html", not "<path>/index.html": Pages serves /products from products.html
    // with 200, while a folder answers /products with a 301 to /products/ first.
    const file = `${join(distDir, ...page.path.split('/').filter(Boolean))}.html`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, renderPage(template, page));
  }
  writeFileSync(join(distDir, 'sitemap.xml'), sitemapXml(pages));
  writeFileSync(join(distDir, 'robots.txt'), `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /profile\nDisallow: /__preview\nDisallow: /api/\nSitemap: ${ORIGIN}/sitemap.xml\n`);
  return seen.size;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const distDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  console.log(`[prerender] ${prerender(distDir)} trang tĩnh + sitemap.xml + robots.txt`);
}
