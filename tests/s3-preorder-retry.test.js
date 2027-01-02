import test from 'node:test';
import assert from 'node:assert/strict';
import { syncOrderToS3, resetS3TokenCache } from '../worker/services/s3Service.js';
import { dispatchS3 } from '../worker/services/s3Dispatch.js';

const env = { S3_SYNC_ENABLED: 'true', S3_USERNAME: 'u', S3_PASSWORD: 'p', S3_BASE_URL: 'https://s3.test', S3_BRANCH_ID: '9099' };
const order = { items: [{ s3ProductId: 1808970, price: 435600, quantity: 1, lineTotal: 435600, name: 'Rilastil' }], customer: { name: 'A', phone: '0912345678' }, subtotal: 435600, total: 435600 };

// Fake S3: login, customer, catalog, AddNewPreOrder (per RequestId), Order/Check.
function fakeS3({ preorder, check }) {
  const sent = [];
  const fetchFn = async (url, init = {}) => {
    const reply = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.includes('/Login')) return reply({ AuthenticationData: { AccessToken: 't' } });
    if (url.includes('/Customers')) return reply([{ Id: 7 }]);
    if (url.includes('AddNewPreOrder')) { const rid = JSON.parse(init.body).RequestId; sent.push(rid); return reply(preorder(rid)); }
    if (url.includes('/Order/Check/')) return reply({ Status: check(decodeURIComponent(url.split('/Order/Check/')[1])) });
    return reply({});
  };
  return { fetchFn, sent };
}

test('S3 báo lỗi và xác nhận không tạo đơn → chờ gửi lại (không khoá), lần sau dùng mã mới', async () => {
  resetS3TokenCache();
  const s3 = fakeS3({ preorder: () => ({ success: false, message: 'Có lỗi xảy ra, vui lòng thử lại', code: 400 }), check: () => 'Error' });
  const result = await syncOrderToS3({ orderId: '1d13c4836626e1eb98c7', order, env, timeoutMs: 5000, fetchFn: s3.fetchFn });
  assert.equal(result.success, false);
  assert.equal(result.needsReview, false);
  assert.equal(result.s3SyncStatus, 'pending');
  assert.equal(result.s3RequestAttempt, 1);
  assert.deepEqual(s3.sent, ['SKINID-1d13c4836626e1eb']);
});

test('mã cũ bị "trùng" nhưng S3 ghi Error → tự gửi lại bằng mã -r1 và thành công', async () => {
  resetS3TokenCache();
  const s3 = fakeS3({
    preorder: rid => (rid.endsWith('-r1') ? { success: true, code: '00', PreOrderID: 555 } : { success: false, message: 'Lỗi trùng requestId', code: '01' }),
    check: rid => (rid.endsWith('-r1') ? 'Success' : 'Error')
  });
  const result = await syncOrderToS3({ orderId: '1d13c4836626e1eb98c7', order, env, timeoutMs: 5000, fetchFn: s3.fetchFn });
  assert.equal(result.success, true);
  assert.equal(result.s3OrderId, '555');
  assert.equal(result.s3RequestAttempt, 1);
  assert.deepEqual(s3.sent, ['SKINID-1d13c4836626e1eb', 'SKINID-1d13c4836626e1eb-r1']);
});

test('"trùng" mà S3 đã tạo đơn thật → vẫn coi là đã đồng bộ, không gửi thêm', async () => {
  resetS3TokenCache();
  const s3 = fakeS3({ preorder: () => ({ success: false, message: 'Lỗi trùng requestId', code: '01' }), check: () => 'Success' });
  const result = await syncOrderToS3({ orderId: 'abc', order, env, timeoutMs: 5000, fetchFn: s3.fetchFn });
  assert.equal(result.success, true);
  assert.equal(result.alreadySynced, true);
  assert.equal(s3.sent.length, 1);
});

test('đơn đã ghi số lần thử thì bắt đầu từ mã tiếp theo', async () => {
  resetS3TokenCache();
  const s3 = fakeS3({ preorder: () => ({ success: true, code: '00' }), check: () => 'Success' });
  await syncOrderToS3({ orderId: 'abc', order: { ...order, s3RequestAttempt: 2 }, env, timeoutMs: 5000, fetchFn: s3.fetchFn });
  assert.deepEqual(s3.sent, ['SKINID-abc-r2']);
});

test('admin "Đồng bộ lại" (force) được gửi lại đơn đang cần đối soát', async () => {
  let value = { state: 'needs_review', attempts: 1 };
  const store = { get: async () => value, put: async v => { value = v; }, finish: async v => { value = v; } };
  let sends = 0;
  const send = async () => { sends++; return { success: true, s3SyncStatus: 'synced' }; };
  const blocked = await dispatchS3({ orderId: 'o', order: {}, env, store, send });
  assert.equal(blocked.s3SyncStatus, 'needs_review');
  assert.equal(sends, 0);
  const forced = await dispatchS3({ orderId: 'o', order: {}, env, store, send, force: true });
  assert.equal(forced.success, true);
  assert.equal(sends, 1);
});
