import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { normalizeHeroSlide } from '../src/data/heroSlides.js';

test('slide giữ link ảnh https hoặc nội bộ, bỏ link lạ', () => {
  const slide = normalizeHeroSlide({ title: 'A', desktopImage: 'https://x.workers.dev/api/media/banners/a.webp', mobileImage: '/images/banners/m.png' });
  assert.equal(slide.desktopImage, 'https://x.workers.dev/api/media/banners/a.webp');
  assert.equal(slide.mobileImage, '/images/banners/m.png');
  for (const bad of ['javascript:alert(1)', 'http://x/a.png', '//evil.com/a.png', 'data:image/png;base64,AAA']) {
    assert.equal(normalizeHeroSlide({ desktopImage: bad }).desktopImage, '');
  }
  assert.equal(normalizeHeroSlide({}).desktopImage, '');
});

const workerCode = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '')
  .replace('export default {', 'const worker = {').replace(/^export /gm, '');

function harness(role = 'admin') {
  const store = new Map();
  const MEDIA = {
    put: async (key, value, { metadata }) => { store.set(key, { value, metadata }); },
    getWithMetadata: async (key) => store.get(key) || { value: null, metadata: null }
  };
  const ApiError = class extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } };
  const context = {
    SERVER_CATALOG: [], crypto: webcrypto, TextEncoder, console, URL, Response, Uint8Array,
    ApiError, json: (_, __, body, status = 200) => ({ body, status }),
    corsHeaders: () => ({}), authenticate: async () => ({ sub: 'u1', role }),
    getUserRole: (user) => user.role, logAuditEvent: async () => undefined
  };
  vm.createContext(context); vm.runInContext(workerCode, context);
  return { context, store, env: { MEDIA } };
}

const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2, 3]);
const upload = (context, env, body, type, role) => context.uploadMedia(
  new Request('https://w.dev/api/admin/media', { method: 'POST', body, headers: { 'content-type': type } }),
  env, { sub: 'u1', role }
);

test('admin upload ảnh WebP, server trả link và trả lại đúng ảnh', async () => {
  const { context, env, store } = harness();
  const result = await upload(context, env, webp, 'image/webp', 'admin');
  assert.match(result.body.url, /^https:\/\/w\.dev\/api\/media\/banners\/[a-z0-9]+-[a-f0-9]{8}\.webp$/);
  assert.equal(store.size, 1);
  const response = await context.serveMedia(new Request(result.body.url), env, result.body.key);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), webp);
});

test('chặn người không phải admin, file giả ảnh và loại file lạ', async () => {
  const { context, env } = harness();
  await assert.rejects(upload(context, env, webp, 'image/webp', 'sales'), (e) => e.code === 'permission_denied');
  await assert.rejects(upload(context, env, new TextEncoder().encode('<svg onload=alert(1)>'), 'image/png', 'admin'), (e) => e.code === 'unsupported_media_type');
  await assert.rejects(upload(context, env, webp, 'image/svg+xml', 'admin'), (e) => e.code === 'unsupported_media_type');
});

test('đường dẫn ảnh không đúng mẫu trả 404', async () => {
  const { context, env } = harness();
  for (const key of ['../secret', 'banners/x.webp', 'other/abc-12345678.webp']) {
    const response = await context.serveMedia(new Request('https://w.dev/api/media/' + key), env, key);
    assert.equal(response.status, 404);
  }
});
