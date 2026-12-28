import test from 'node:test';
import assert from 'node:assert/strict';
import { readBrandRules, evaluateBrandVoucher, normalizeBrand, checkS3VoucherBrandLimits } from '../src/features/cart/services/voucherBrandRules.js';

const NOIBO50 = {
  code: 'NOIBO50',
  type: 'percent',
  discountValue: 50,
  maxDiscount: 0,
  brands: ['TWON', 'DVAH', 'RILASTIL'],
  brandMaxQuantity: { RILASTIL: 1 }
};
const rules = readBrandRules(NOIBO50);
const run = lines => evaluateBrandVoucher({ code: 'NOIBO50', rules, lines, percent: 50, maxDiscount: 0 });

test('chuẩn hóa tên thương hiệu', () => {
  assert.equal(normalizeBrand("D'VAH"), 'DVAH');
  assert.equal(normalizeBrand('D’VAH'), 'DVAH');
  assert.equal(normalizeBrand('Rilastil'), 'RILASTIL');
});

test('TWON/D\'VAH mua bao nhiêu cũng giảm 50%', () => {
  const result = run([
    { brand: 'TWON', price: 276000, quantity: 5 },
    { brand: "D'VAH", price: 350000, quantity: 10 }
  ]);
  assert.deepEqual(result, { ok: true, discount: (276000 * 5 + 350000 * 10) / 2, eligibleSubtotal: 276000 * 5 + 350000 * 10 });
});

test('1 sản phẩm Rilastil được giảm 50% cùng TWON', () => {
  const result = run([
    { brand: 'Rilastil', price: 600000, quantity: 1 },
    { brand: 'TWON', price: 200000, quantity: 3 }
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.discount, 600000);
});

test('từ 2 sản phẩm Rilastil trở lên thì chặn mã', () => {
  const twoUnits = run([{ brand: 'Rilastil', price: 600000, quantity: 2 }]);
  assert.equal(twoUnits.ok, false);
  assert.equal(twoUnits.code, 'coupon_brand_limit');
  const twoLines = run([
    { brand: 'RILASTIL', price: 600000, quantity: 1 },
    { brand: 'Rilastil', price: 400000, quantity: 1 },
    { brand: 'TWON', price: 200000, quantity: 1 }
  ]);
  assert.equal(twoLines.code, 'coupon_brand_limit');
});

test('giỏ không có sản phẩm thuộc thương hiệu thì báo không áp dụng', () => {
  assert.equal(run([{ brand: 'SkinID', price: 100000, quantity: 1 }]).code, 'coupon_not_applicable');
  assert.equal(run([]).code, 'coupon_not_applicable');
});

test('sản phẩm ngoài danh sách không được giảm', () => {
  const result = run([
    { brand: 'TWON', price: 200000, quantity: 1 },
    { brand: 'Khác', price: 900000, quantity: 1 }
  ]);
  assert.equal(result.discount, 100000);
});

test('voucher không có brands giữ hành vi cũ; giới hạn của thương hiệu đã bỏ chọn bị bỏ qua', () => {
  assert.equal(readBrandRules({ type: 'percent', discountValue: 10 }), null);
  assert.equal(readBrandRules({ brands: [] }), null);
  assert.deepEqual(readBrandRules({ brands: ['TWON'], brandMaxQuantity: { RILASTIL: 1, TWON: 0 } }), { brands: ['TWON'], maxQuantity: {} });
});

test('trần giảm tối đa vẫn áp dụng nếu có', () => {
  const result = evaluateBrandVoucher({ code: 'X', rules, lines: [{ brand: 'TWON', price: 1000000, quantity: 1 }], percent: 50, maxDiscount: 100000 });
  assert.equal(result.discount, 100000);
});

// --- Worker: giá thật khi đặt hàng với NOIBO50 ---
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const workerCode = fs.readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '')
  .replace('export default {', 'const worker = {').replace(/^export /gm, '');

function workerContext({ s3Voucher = null, feedRows = [] } = {}) {
  const catalog = [
    { id: 'twon-1', brand: 'TWON', name: 'Kem body', price: 276000 },
    { id: 'dvah-1', brand: 'DVAH', name: 'Kamal', price: 350000 },
    { id: 'rila-1', brand: 'Rilastil', name: 'Rilastil A', price: 600000 },
    { id: 'rila-2', brand: 'Rilastil', name: 'Rilastil B', price: 400000, s3ProductId: 502 }
  ];
  const byId = new Map(catalog.map(product => [`products/${product.id}`, product]));
  const writes = [];
  const context = {
    SERVER_CATALOG: catalog, crypto: webcrypto, TextEncoder, console,
    ApiError: class extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } },
    isValidFirebasePrivateKey: () => true,
    getDocument: async (_, file) => byId.get(file) || (file === 'promotions/NOIBO50' ? { ...NOIBO50, active: true } : null),
    commitWrites: async (_, w) => { writes.push(...w); }, documentName: (_, file) => file, encodeFields: value => value,
    json: (_, __, body, status = 200) => ({ body, status }),
    getS3Config: () => ({ enabled: false, branchId: 9099 }),
    getS3StorefrontProducts: async () => (feedRows.length ? { status: 200, body: { success: true, products: feedRows } } : { status: 503, body: { success: false, products: [] } }),
    resolveS3Voucher: async ({ cart }) => (s3Voucher ? s3Voucher(cart) : null),
    readBrandRules, evaluateBrandVoucher, checkS3VoucherBrandLimits,
    fetchS3Inventory: async () => null, findStockShortages: () => [], buildRestockLines: () => []
  };
  vm.createContext(context); vm.runInContext(workerCode, context);
  return context;
}

function workerOrder(lines, options) {
  const context = workerContext(options);
  return context.createOrder({ headers: new Headers(), json: async () => ({
    items: lines, couponCode: 'noibo50',
    customer: { name: 'Nhân viên test', phone: '0900000000', shippingAddress: { line1: 'Địa chỉ test', provinceCode: 79, provinceName: 'Hồ Chí Minh', wardCode: 1, wardName: 'Phường test' } }
  }) }, { FIREBASE_PROJECT_ID: 'test', FIREBASE_CLIENT_EMAIL: 'test', FIREBASE_PRIVATE_KEY: 'test' }, { sub: 'test' });
}

test('worker: NOIBO50 giảm 50% TWON, D\'VAH và 1 Rilastil', async () => {
  const response = await workerOrder([
    { productId: 'twon-1', quantity: 4 },
    { productId: 'dvah-1', quantity: 6 },
    { productId: 'rila-1', quantity: 1 }
  ]);
  const subtotal = 276000 * 4 + 350000 * 6 + 600000;
  assert.equal(response.body.subtotal, subtotal);
  assert.equal(response.body.discount, subtotal / 2);
  assert.equal(response.body.total, subtotal / 2);
});

test('worker: NOIBO50 từ chối đơn có 2 sản phẩm Rilastil', async () => {
  await assert.rejects(
    workerOrder([{ productId: 'rila-1', quantity: 1 }, { productId: 'rila-2', quantity: 1 }]),
    error => error.code === 'coupon_brand_limit'
  );
});

// NOIBO50 thật nằm trên S3 (CTKM "Giảm giá tổng hoá đơn" 50%, nhập mã). S3 không có ô giới
// hạn số lượng mỗi đơn, nên worker tự chặn Rilastil > 1 khi mã là CTKM S3.
const s3Half = cart => ({ ok: true, level: "order", discount: cart.subtotal / 2, promotion: { name: "NOIBO50 - Giảm 50% nội bộ" } });

test("worker: CTKM S3 NOIBO50 giảm 50% khi có 1 Rilastil", async () => {
  const response = await workerOrder([{ productId: "twon-1", quantity: 3 }, { productId: "rila-1", quantity: 1 }], { s3Voucher: s3Half });
  const subtotal = 276000 * 3 + 600000;
  assert.equal(response.body.discount, subtotal / 2);
});

test("worker: CTKM S3 NOIBO50 chặn đơn có 2 Rilastil", async () => {
  await assert.rejects(
    workerOrder([{ productId: "rila-1", quantity: 2 }], { s3Voucher: s3Half }),
    error => error.code === "coupon_brand_limit" && /tối đa 1 sản phẩm Rilastil/.test(error.message)
  );
});

test("nút Áp dụng: CTKM S3 NOIBO50 báo lỗi khi có 2 Rilastil, kể cả sản phẩm chỉ có trên S3", async () => {
  const feedRows = [
    { s3ProductId: 502, categoryId: 77, price: 400000, active: true },
    { s3ProductId: 999, categoryId: 77, price: 300000, active: true }
  ];
  const context = workerContext({ s3Voucher: s3Half, feedRows });
  const check = items => context.checkS3Coupon({}, new URL("https://x/api/coupons/s3?code=noibo50&items=" + items));
  const ok = await check("rila-2:1");
  assert.equal(ok.valid, true);
  const blocked = await check("rila-2:1,s3-999:1");
  assert.equal(blocked.valid, false);
  assert.match(blocked.message, /tối đa 1 sản phẩm Rilastil/);
});

test("mã CTKM S3 khác không bị giới hạn thương hiệu", () => {
  assert.deepEqual(checkS3VoucherBrandLimits({ code: "WEBT12SKINID", lines: [{ brand: "Rilastil", quantity: 5 }] }), { ok: true });
});
