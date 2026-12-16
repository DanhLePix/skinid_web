// SePay webhook → tự xác nhận đơn chuyển khoản (docs.sepay.vn/lap-trinh-webhooks.html).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleSepayWebhook, orderShortCode, parseTransferCode } from '../worker/services/sepayWebhook.js';

const ORDER_ID = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
const env = { SEPAY_API_KEY: 'test-key-123', SEPAY_ACCOUNT_NUMBER: '1063583549' };

// Firestore giả: lưu document theo path, áp điều kiện currentDocument như Firestore thật.
function memoryDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  const conflict = () => Object.assign(new Error('conflict'), { code: 'write_conflict' });
  return {
    docs,
    deps: {
      documentName: (_, path) => path,
      encodeFields: (value) => value,
      getDocument: async (_, path) => (docs.has(path) ? { id: path.split('/').pop(), ...docs.get(path) } : null),
      runQuery: async (_, q) => {
        const want = q.where.fieldFilter.value.stringValue;
        return [...docs.entries()].filter(([p, v]) => p.startsWith('orders/') && v.paymentStatus === want).map(([p, v]) => ({ id: p.split('/').pop(), ...v }));
      },
      commitWrites: async (_, writes) => {
        for (const w of writes) if (w.currentDocument?.exists === false && docs.has(w.update.name)) throw conflict();
        for (const w of writes) docs.set(w.update.name, { ...(docs.get(w.update.name) || {}), ...w.update.fields });
      }
    }
  };
}

const sepay = (body, key = 'test-key-123') => new Request('https://skinid.vn/api/webhooks/sepay', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(key ? { authorization: `Apikey ${key}` } : {}) },
  body: JSON.stringify(body)
});
const tx = (extra = {}) => ({
  id: 92704, gateway: 'Vietcombank', transactionDate: '2026-12-06 11:08:33', accountNumber: '1063583549', subAccount: '',
  code: null, content: 'MBVCB.123 SKINID 1A2B3C4D chuyen tien', transferType: 'in', description: 'NGUYEN VAN A',
  transferAmount: 630000, accumulated: 1000000, referenceCode: 'FT26340123', ...extra
});
const pendingOrder = () => ({ [`orders/${ORDER_ID}`]: { userId: 'u1', total: 630000, paymentStatus: 'pending_transfer', paymentHistory: [] } });

test('transfer code is read from bank content however the bank mangles spacing', () => {
  assert.equal(parseTransferCode('SKINID 1A2B3C4D chuyen tien'), '1A2B3C4D');
  assert.equal(parseTransferCode('MBVCB.1234.skinid1a2b3c4d.CT tu 0123'), '1A2B3C4D');
  assert.equal(parseTransferCode('SKINID-1A2B-3C4D'), '1A2B3C4D');
  assert.equal(parseTransferCode('chuyen tien mua hang'), '');
  assert.equal(orderShortCode(ORDER_ID), '1A2B3C4D', 'matches getOrderShortCode() of the VietQR content');
});

test('a full incoming transfer marks the order paid exactly once, even when SePay resends it', async () => {
  const db = memoryDb(pendingOrder());
  const first = await handleSepayWebhook(sepay(tx()), env, db.deps);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { success: true, result: 'paid', orderId: ORDER_ID, duplicate: false });
  const order = db.docs.get(`orders/${ORDER_ID}`);
  assert.equal(order.paymentStatus, 'paid');
  assert.equal(order.paidAmount, 630000);
  assert.equal(order.sepayTransactionId, 92704);
  assert.equal(order.paymentHistory.at(-1).changedBy, 'sepay');

  // SePay retry / manual resend of the same id: still {"success": true}, no second payment entry.
  const again = await handleSepayWebhook(sepay(tx()), env, db.deps);
  const body = await again.json();
  assert.equal(again.status, 200);
  assert.equal(body.success, true);
  assert.equal(db.docs.get(`orders/${ORDER_ID}`).paymentHistory.length, 1);
});

test('an underpaid transfer is recorded for review and does not confirm the order', async () => {
  const db = memoryDb(pendingOrder());
  const res = await handleSepayWebhook(sepay(tx({ transferAmount: 500000 })), env, db.deps);
  assert.equal((await res.json()).result, 'underpaid');
  const order = db.docs.get(`orders/${ORDER_ID}`);
  assert.equal(order.paymentStatus, 'pending_transfer');
  assert.equal(order.sepayUnderpaid, true);
  assert.equal(order.sepayReceivedAmount, 500000);
});

test('money out, another account, or no order code is logged and ignored', async () => {
  for (const [extra, reason] of [[{ transferType: 'out' }, 'not_incoming'], [{ accountNumber: '999' }, 'other_account'], [{ content: 'chuyen tien' }, 'no_order_code']]) {
    const db = memoryDb(pendingOrder());
    const body = await (await handleSepayWebhook(sepay(tx({ id: 1000 + reason.length, ...extra })), env, db.deps)).json();
    assert.equal(body.result, 'ignored');
    assert.equal(body.reason, reason);
    assert.equal(db.docs.get(`orders/${ORDER_ID}`).paymentStatus, 'pending_transfer');
  }
  const none = memoryDb({});
  assert.equal((await (await handleSepayWebhook(sepay(tx()), env, none.deps)).json()).reason, 'order_not_found');
});

test('wrong or missing API key is rejected, and without a configured key nothing is accepted', async () => {
  const db = memoryDb(pendingOrder());
  assert.equal((await handleSepayWebhook(sepay(tx(), 'wrong'), env, db.deps)).status, 401);
  assert.equal((await handleSepayWebhook(sepay(tx(), ''), env, db.deps)).status, 401);
  assert.equal((await handleSepayWebhook(sepay(tx()), {}, db.deps)).status, 503);
  assert.equal(db.docs.get(`orders/${ORDER_ID}`).paymentStatus, 'pending_transfer');
});

test('the webhook route is public (before login) and the status route is owner-only', () => {
  const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const hook = worker.indexOf("url.pathname === '/api/webhooks/sepay'");
  const auth = worker.indexOf('const user = await authenticate(request, env);');
  assert(hook > 0 && hook < auth);
  assert.match(worker, /if \(!order \|\| order\.userId !== user\.sub\) throw new ApiError\(404/);
  const modal = readFileSync(new URL('../src/features/cart/components/VietQrPaymentModal.jsx', import.meta.url), 'utf8');
  assert.match(modal, /\/payment-status/);
  assert.match(modal, /result\?\.paymentStatus === 'paid'/);
});
