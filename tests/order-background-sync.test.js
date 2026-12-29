import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const workerCode = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '')
  .replace('export default {', 'const worker = {').replace(/^export /gm, '');

function harness() {
  const catalog = [{ id: 'twon-1', brand: 'TWON', name: 'Kem body', price: 276000 }];
  const byId = new Map(catalog.map(product => [`products/${product.id}`, product]));
  const writes = [];
  let releaseSync;
  const syncGate = new Promise(resolve => { releaseSync = resolve; });
  const context = {
    SERVER_CATALOG: catalog, crypto: webcrypto, TextEncoder, console,
    ApiError: class extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } },
    isValidFirebasePrivateKey: () => true,
    getDocument: async (_, file) => byId.get(file) || null,
    commitWrites: async (_, w) => { writes.push(...w); },
    documentName: (_, file) => file, encodeFields: value => value,
    json: (_, __, body, status = 200) => ({ body, status }),
    getS3Config: () => ({ enabled: false, branchId: 9099 }),
    getS3StorefrontProducts: async () => ({ status: 503, body: { success: false, products: [] } }),
    resolveS3Voucher: async () => null,
    fetchS3Inventory: async () => null, findStockShortages: () => [], buildRestockLines: () => [],
    s3LinkFields: () => ({}),
    syncOrderToS3: async () => { await syncGate; return { s3SyncStatus: 'synced', s3OrderId: 'S3-1' }; },
    sendTelegramOrderNotification: async () => undefined
  };
  vm.createContext(context); vm.runInContext(workerCode, context);
  const request = { headers: new Headers(), json: async () => ({
    items: [{ productId: 'twon-1', quantity: 1 }],
    customer: { name: 'Khách test', phone: '0900000000', shippingAddress: { line1: 'Địa chỉ test', provinceCode: 79, provinceName: 'Hồ Chí Minh', wardCode: 1, wardName: 'Phường test' } }
  }) };
  const env = { FIREBASE_PROJECT_ID: 'test', FIREBASE_CLIENT_EMAIL: 'test', FIREBASE_PRIVATE_KEY: 'test' };
  return { context, request, env, writes, releaseSync };
}

test('đặt hàng trả lời ngay, không chờ đồng bộ S3', async () => {
  const { context, request, env, writes, releaseSync } = harness();
  const background = [];
  const response = await context.createOrder(request, env, { sub: 'u1' }, { waitUntil: p => background.push(p) });
  assert.equal(response.status, 201);
  assert.equal(response.body.s3SyncStatus, 'pending');
  assert.ok(background.length >= 1, 'đồng bộ S3 phải chạy qua waitUntil');
  assert.equal(writes.some(w => w.update?.fields?.s3OrderId), false, 'chưa ghi kết quả S3 khi vừa trả lời');
  releaseSync();
  await Promise.all(background);
  const s3Write = writes.find(w => w.update?.fields?.s3OrderId);
  assert.equal(s3Write.update.fields.s3SyncStatus, 'synced');
  assert.equal(s3Write.update.fields.s3OrderId, 'S3-1');
});
