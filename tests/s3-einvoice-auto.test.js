import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getEInvoiceMode,
  buildEInvoicePayload,
  readEInvoiceResponse,
  issueEInvoiceForOrder,
  eInvoiceOrderFields
} from '../worker/services/s3EInvoice.js';

const s3Env = { S3_USERNAME: 'u', S3_PASSWORD: 'p', S3_BASE_URL: 'https://s3.test' };
const order = {
  customer: { name: 'Nguyễn Văn A', phone: '0912345678', email: 'a@example.com', address: '1 Lê Lợi, Quận 1, TP.HCM' }
};

function memoryStore(initial = null) {
  let value = initial;
  return {
    get: async () => value,
    put: async next => { value = next; },
    finish: async next => { value = next; },
    peek: () => value
  };
}

function s3Fetch(reply) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { status: reply.status || 200, json: async () => reply.body };
  };
  return { fetchFn, calls };
}

const deps = { getToken: async () => 'tok', findInvoiceId: async () => 0 };

test('công tắc: mặc định tắt, chỉ nhận draft/issue', () => {
  assert.equal(getEInvoiceMode({}), 'off');
  assert.equal(getEInvoiceMode({ S3_EINVOICE_MODE: 'DRAFT' }), 'draft');
  assert.equal(getEInvoiceMode({ S3_EINVOICE_MODE: 'issue' }), 'issue');
  assert.equal(getEInvoiceMode({ S3_EINVOICE_MODE: 'yes' }), 'off');
});

test('payload: nháp/chính thức và thông tin người mua lấy từ đơn', () => {
  const draft = buildEInvoicePayload({ invoiceId: 45512, order, mode: 'draft' });
  assert.equal(draft.InvoiceID, 45512);
  assert.equal(draft.ConfirmIssueInvoice, false);
  assert.deepEqual(draft.EInvoice, { NguoiMuaTen: 'Nguyễn Văn A', NguoiMuaDienThoai: '0912345678', NguoiMuaDiaChi: '1 Lê Lợi, Quận 1, TP.HCM', NguoiMuaEmail: 'a@example.com' });
  const issue = buildEInvoicePayload({ invoiceId: 1, order: {}, mode: 'issue', env: { S3_EINVOICE_KHMSHDON: '2', S3_EINVOICE_KHHDON: 'C26TKO' } });
  assert.equal(issue.ConfirmIssueInvoice, true);
  assert.equal(issue.KHMSHDon, '2');
  assert.equal(issue.KHHDon, 'C26TKO');
  assert.deepEqual(issue.EInvoice, { NguoiMuaTen: 'Khách lẻ' });
});

test('đọc phản hồi: thành công, đã có sẵn, lỗi', () => {
  const ok = readEInvoiceResponse(200, { IsSuccess: true, YS_ID: 9, SoHoaDon: 123, MaTraCuu: 'ABC' }, 'issue');
  assert.equal(ok.success, true);
  assert.equal(ok.s3EInvoiceStatus, 'issued');
  assert.equal(ok.s3EInvoiceNumber, '123');
  assert.equal(readEInvoiceResponse(200, { IsSuccess: false, Message: 'Hóa đơn đã được xuất hóa đơn điện tử' }, 'draft').alreadyIssued, true);
  const bad = readEInvoiceResponse(200, { IsSuccess: false, Message: 'Chưa đăng nhập nhà cung cấp' }, 'issue');
  assert.equal(bad.success, false);
  assert.equal(bad.error, 'Chưa đăng nhập nhà cung cấp');
});

test('tắt thì không gọi S3', async () => {
  const { fetchFn, calls } = s3Fetch({ body: { IsSuccess: true } });
  const result = await issueEInvoiceForOrder({ orderId: 'o1', order, invoiceResult: { success: true, s3InvoiceId: 5 }, env: s3Env, fetchFn, store: memoryStore(), ...deps });
  assert.equal(result.skipped, true);
  assert.equal(calls.length, 0);
});

test('issue: phát hành chính thức đúng hoá đơn bán vừa tạo', async () => {
  const { fetchFn, calls } = s3Fetch({ body: { IsSuccess: true, YS_ID: 77, SoHoaDon: 15, MaTraCuu: 'TRACUU1' } });
  const store = memoryStore();
  const result = await issueEInvoiceForOrder({ orderId: 'o2', order, invoiceResult: { success: true, s3InvoiceId: 45512 }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn, store, ...deps });
  assert.equal(result.success, true);
  assert.equal(calls[0].url, 'https://s3.test/Vision/EInvoice/IssueEInvoice');
  assert.equal(calls[0].body.InvoiceID, 45512);
  assert.equal(calls[0].body.ConfirmIssueInvoice, true);
  assert.equal(store.peek().state, 'completed');
  const fields = eInvoiceOrderFields(result);
  assert.equal(fields.s3EInvoiceStatus, 'issued');
  assert.equal(fields.s3EInvoiceLookupCode, 'TRACUU1');
});

test('không có mã hoá đơn thì tra theo RequestId', async () => {
  const { fetchFn, calls } = s3Fetch({ body: { IsSuccess: true } });
  const result = await issueEInvoiceForOrder({
    orderId: 'o3', order, invoiceResult: { success: true, s3InvoiceRequestId: 'REQ-1' },
    env: { ...s3Env, S3_EINVOICE_MODE: 'draft' }, fetchFn, store: memoryStore(),
    getToken: async () => 'tok', findInvoiceId: async ({ requestId }) => (requestId === 'REQ-1' ? 888 : 0)
  });
  assert.equal(result.success, true);
  assert.equal(result.s3EInvoiceStatus, 'draft');
  assert.equal(calls[0].body.InvoiceID, 888);
  assert.equal(calls[0].body.ConfirmIssueInvoice, false);
});

test('không tìm được mã hoá đơn → cần xuất tay, không gọi 5.17', async () => {
  const { fetchFn, calls } = s3Fetch({ body: { IsSuccess: true } });
  const result = await issueEInvoiceForOrder({ orderId: 'o4', order, invoiceResult: { success: true }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn, store: memoryStore(), ...deps });
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
  assert.equal(eInvoiceOrderFields(result).s3EInvoiceStatus, 'needs_review');
});

test('S3 báo lỗi → cần xuất tay, lần sau được thử lại', async () => {
  const { fetchFn } = s3Fetch({ body: { IsSuccess: false, Message: 'Chưa đăng nhập nhà cung cấp' } });
  const store = memoryStore();
  const result = await issueEInvoiceForOrder({ orderId: 'o5', order, invoiceResult: { success: true, s3InvoiceId: 1 }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn, store, ...deps });
  assert.equal(result.success, false);
  assert.equal(store.peek().state, 'retryable');
});

test('không phát hành hai lần; bản nháp cũ được nâng lên chính thức', async () => {
  const issued = memoryStore({ state: 'completed', mode: 'issue' });
  const a = s3Fetch({ body: { IsSuccess: true } });
  const again = await issueEInvoiceForOrder({ orderId: 'o6', order, invoiceResult: { success: true, s3InvoiceId: 1 }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn: a.fetchFn, store: issued, ...deps });
  assert.equal(again.alreadyIssued, true);
  assert.equal(a.calls.length, 0);

  const drafted = memoryStore({ state: 'completed', mode: 'draft' });
  const b = s3Fetch({ body: { IsSuccess: true } });
  const upgraded = await issueEInvoiceForOrder({ orderId: 'o7', order, invoiceResult: { success: true, s3InvoiceId: 2 }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn: b.fetchFn, store: drafted, ...deps });
  assert.equal(upgraded.success, true);
  assert.equal(b.calls[0].body.ConfirmIssueInvoice, true);

  const busy = memoryStore({ state: 'processing', mode: 'issue' });
  const c = s3Fetch({ body: { IsSuccess: true } });
  const blocked = await issueEInvoiceForOrder({ orderId: 'o8', order, invoiceResult: { success: true, s3InvoiceId: 3 }, env: { ...s3Env, S3_EINVOICE_MODE: 'issue' }, fetchFn: c.fetchFn, store: busy, ...deps });
  assert.equal(blocked.success, false);
  assert.equal(c.calls.length, 0);
});
