// Voucher → S3 CTKM on the preorder, and the sales invoice made as delivery of that
// preorder (InvoiceConfirmationCode), so S3 carries the promotion onto the e-invoice.
// Shapes follow "Tài liệu API tích hợp S3POS Retail v1.5.2" (5.6, 5.9, 5.10, 5.12, 5.13)
// and were checked against the S3 sandbox on 2026-11-30.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchS3InvoiceId,
  fetchS3PreOrderId,
  findS3Promotion,
  issueInvoiceToS3,
  mapOrderToS3InvoicePayload,
  mapOrderToS3Payload,
  preOrderRequestId,
  resetS3TokenCache,
  syncOrderToS3
} from '../worker/services/s3Service.js';

const config = { baseUrl: 'https://s3.test', branchId: 9147, cashierId: 16668, paymentOptionCash: 49149, paymentOptionTransfer: 49150 };
const env = { S3_BASE_URL: 'https://s3.test', S3_USERNAME: 'u', S3_PASSWORD: 'p', S3_BRANCH_ID: '9147', S3_CASHIER_ID: '16668', S3_SYNC_ENABLED: 'true' };
const ok = body => ({ ok: true, status: 200, json: async () => body });

const order = {
  id: 'ord_voucher_0001',
  paymentMethod: 'cod',
  paymentStatus: 'unpaid',
  customer: { name: 'Khách', phone: '0912345678', address: 'HCM' },
  items: [
    { s3ProductId: 101, name: 'Serum', quantity: 2, price: 100000 },
    { s3ProductId: 102, name: 'Kem', quantity: 1, price: 50000 }
  ],
  subtotal: 250000,
  discountAmount: 20000,
  couponCode: 'skinid10',
  shippingFee: 0,
  total: 230000
};

const promotionList = ok({ success: true, data: [
  { ID: 60, Code: 'OTHER', Name: 'Khác', PromotionType: 1 },
  { ID: 120, Code: 'SKINID10', Name: 'Giảm 20.000đ SkinID', PromotionType: 1, ApplyType: 2, MinimumCanApplyDiscount: 200000 }
] });

test('a web voucher is matched to the S3 CTKM with the same Code (case-insensitive)', async () => {
  const calls = [];
  const fetchFn = async url => { calls.push(url); return promotionList; };
  const promotion = await findS3Promotion({ token: 't', config, customerId: 919539, code: 'skinid10', fetchFn });
  const { raw, ...summary } = promotion;
  assert.deepEqual(summary, { id: 120, code: 'SKINID10', name: 'Giảm 20.000đ SkinID', minimum: 200000 });
  assert.equal(raw.ID, 120, 'the raw CTKM row is kept for discount evaluation');
  assert.match(calls[0], /GetPromotionCanApplyToday\?branchId=9147&customerId=919539$/);
  assert.equal(await findS3Promotion({ token: 't', config, code: 'NOPE', fetchFn }), null);
  assert.equal(await findS3Promotion({ token: 't', config, code: '', fetchFn }), null);
  assert.equal(await findS3Promotion({ token: 't', config, code: 'SKINID10', fetchFn: async () => ({ ok: false, status: 500 }) }), null);
});

test('the preorder names the CTKM by ID so S3 applies and counts it', () => {
  const payload = mapOrderToS3Payload(order, config, 919539, null, { id: 120, name: 'Giảm 20.000đ SkinID', minimum: 200000 });
  assert.deepEqual(payload.PromotionIDs, [120]);
  assert.equal(payload.PreOrder.PromotionName, 'Giảm 20.000đ SkinID');
  assert.equal(payload.PreOrder.PromotionAmount, 200000);
  assert.equal(payload.PreOrder.PromotionDiscountAmount, 20000);
  assert.equal(payload.PreOrder.InvoiceAmount, 230000);
  assert.equal(payload.RequestId, preOrderRequestId(order.id));

  // No matching CTKM: the amount is still deducted, only the ID is missing.
  const bare = mapOrderToS3Payload(order, config, 919539);
  assert.deepEqual(bare.PromotionIDs, []);
  assert.equal(bare.PreOrder.PromotionName, 'Voucher skinid10');
  assert.deepEqual(mapOrderToS3Payload({ ...order, discountAmount: 0, couponCode: '' }, config, 919539).PromotionIDs, []);
});

test('an invoice from the preorder carries InvoiceConfirmationCode and the same promotion, never line discounts too', () => {
  const linked = mapOrderToS3InvoicePayload({ ...order, s3PromotionId: 120, s3PromotionName: 'Giảm 20.000đ SkinID' }, config, 919539, new Map([[101, '10'], [102, '10']]), 20896);
  assert.equal(linked.InvoiceConfirmationCode, '20896');
  assert.deepEqual(linked.PromotionIDs, [120]);
  assert.equal(linked.PromotionName, 'Giảm 20.000đ SkinID');
  assert.equal(linked.PromotionDiscountAmount, 20000);
  assert.equal(linked.InvoiceAmount, 230000);
  assert.equal(linked.TotalAmount, 250000);
  assert(linked.Items.every(item => item.Discount === '0'), 'voucher must not also be a line discount');
  // VAT is still extracted after the voucher (Phụ lục B): 230.000 incl. 10% VAT ≈ 20.909.
  const vat = linked.Items.reduce((sum, item) => sum + item.ProductVATTaxAmount, 0);
  assert(Math.abs(vat - 230000 * 10 / 110) <= 1, `VAT ${vat}`);

  // Standalone invoice keeps the previous behaviour: voucher on the lines, empty Promotion*.
  const standalone = mapOrderToS3InvoicePayload(order, config, 919539);
  assert.equal(standalone.InvoiceConfirmationCode, '');
  assert.equal(standalone.PromotionDiscountAmount, 0);
  assert.deepEqual(standalone.PromotionIDs, []);
  assert.equal(standalone.Items.reduce((sum, item) => sum + Number(item.Discount), 0), 20000);
});

test('preorder and invoice ids are read from API 5.13 and 5.10, retrying while S3 still queues', async () => {
  let calls = 0;
  const preFetch = async url => {
    calls += 1;
    assert.match(url, /GetPreOrderResponse\/SKINID-ord_voucher_0001$/);
    return calls === 1 ? ok({ Status: 'Error', PreOrderId: 0 }) : ok({ Status: 'Success', PreOrderId: 20896 });
  };
  assert.equal(await fetchS3PreOrderId({ token: 't', config, requestId: preOrderRequestId(order.id), fetchFn: preFetch, delayMs: 1 }), 20896);

  const checkFetch = async () => ok({ Status: 'Success', InvoiceId: 45519 });
  assert.equal(await fetchS3InvoiceId({ token: 't', config, requestId: 'SKINID-INV-x', fetchFn: checkFetch, delayMs: 1 }), 45519);
  // S3 reports a rejected invoice as Error with InvoiceId -999: never a success.
  assert.equal(await fetchS3InvoiceId({ token: 't', config, requestId: 'x', fetchFn: async () => ok({ Status: 'Error', InvoiceId: -999 }), attempts: 2, delayMs: 1 }), 0);
});

function s3Mock({ promotions = promotionList, preOrderId = 20896, invoiceStatus = 'Success' } = {}) {
  const sent = { preorder: null, invoice: null, urls: [] };
  const fetchFn = async (url, options = {}) => {
    sent.urls.push(url);
    if (url.includes('/Login/v3')) return ok({ AuthenticationData: { AccessToken: 'tok' } });
    if (url.includes('/Customers')) return ok({ Success: true, SingleData: 919539 });
    if (url.includes('/Products/AllPageV2/')) return ok({ Data: [{ id: 101, name: 'Serum', price: 100000, quantity_on_hand: 50, inventory: true, status: 'active', vat: 10 }, { id: 102, name: 'Kem', price: 50000, quantity_on_hand: 50, inventory: true, status: 'active', vat: 10 }], Total: 2 });
    if (url.includes('GetPromotionCanApplyToday')) return promotions;
    if (url.includes('/AddNewPreOrder/v2')) { sent.preorder = JSON.parse(options.body); return ok({ success: true, code: '00' }); }
    if (url.includes('/GetPreOrderResponse/')) return ok({ Status: preOrderId ? 'Success' : 'Error', PreOrderId: preOrderId });
    if (url.includes('/Invoices/Save/v2')) { sent.invoice = JSON.parse(options.body); return ok({ code: '00', message: 'success' }); }
    if (url.includes('/Order/Check/')) return ok({ Status: invoiceStatus, InvoiceId: invoiceStatus === 'Success' ? 45519 : -999 });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchFn, sent };
}

test('sync → invoice end to end: CTKM on the preorder, invoice delivered from it and confirmed by Order/Check', async () => {
  resetS3TokenCache();
  const { fetchFn, sent } = s3Mock();
  const sync = await syncOrderToS3({ orderId: order.id, order, env, fetchFn, timeoutMs: 5000 });
  assert.equal(sync.s3SyncStatus, 'synced');
  assert.equal(sync.s3PromotionId, 120);
  assert.deepEqual(sent.preorder.PromotionIDs, [120]);

  const stored = { ...order, s3SyncStatus: 'synced', s3PromotionId: sync.s3PromotionId, s3PromotionName: sync.s3PromotionName };
  const invoice = await issueInvoiceToS3({ orderId: order.id, order: stored, env, fetchFn, timeoutMs: 10000 });
  assert.equal(invoice.success, true, JSON.stringify(invoice));
  assert.equal(invoice.s3PreOrderId, 20896);
  assert.equal(invoice.s3InvoiceId, 45519, 'stock did not move in the mock, Order/Check proves the invoice');
  assert.equal(sent.invoice.InvoiceConfirmationCode, '20896');
  assert.deepEqual(sent.invoice.PromotionIDs, [120]);
  assert.equal(sent.invoice.PromotionDiscountAmount, 20000);
});

test('a voucher without a matching CTKM is flagged, and an order without a preorder invoices standalone', async () => {
  resetS3TokenCache();
  const { fetchFn, sent } = s3Mock({ promotions: ok({ success: true, data: [] }), preOrderId: 0, invoiceStatus: 'Error' });
  const sync = await syncOrderToS3({ orderId: order.id, order, env, fetchFn, timeoutMs: 5000 });
  assert.equal(sync.s3PromotionMissing, true);
  assert.equal(sync.s3PromotionId, undefined);

  const invoice = await issueInvoiceToS3({ orderId: order.id, order: { ...order, s3SyncStatus: 'synced' }, env, fetchFn, timeoutMs: 10000 });
  assert.equal(sent.invoice.InvoiceConfirmationCode, '');
  assert.equal(invoice.success, false, 'neither stock nor Order/Check proved the invoice');
  assert.equal(invoice.s3InvoiceStatus, 'needs_review');
});

test('CTKM discount follows S3 rules: amount/percent, minimum, cap, tiers, product scope', async () => {
  const { evaluateS3Promotion } = await import('../worker/services/s3Promotions.js');
  const cart = { subtotal: 630000, items: [{ s3ProductId: 1800412, categoryId: 7, lineTotal: 177000 }, { s3ProductId: 1800406, categoryId: 5, lineTotal: 453000 }] };
  const base = { Code: 'TANMAYA499', PromotionType: 1, ProductTypeApply: 1 };

  assert.deepEqual(evaluateS3Promotion({ ...base, DiscountType: 0, DiscountValue: 50000 }, cart), { ok: true, discount: 50000, level: 'order' });
  assert.deepEqual(evaluateS3Promotion({ ...base, DiscountType: 1, DiscountValue: 10, MaxDiscountValue: 40000 }, cart), { ok: true, discount: 40000, level: 'order' });
  assert.deepEqual(evaluateS3Promotion({ ...base, DiscountType: 1, DiscountValue: 10 }, cart), { ok: true, discount: 63000, level: 'order' });
  const short = evaluateS3Promotion({ ...base, DiscountType: 0, DiscountValue: 50000, MinimumCanApplyDiscount: 700000 }, cart);
  assert.equal(short.ok, false);
  assert.equal(short.code, 'coupon_min_order');
  assert.match(short.message, /700\.000đ/);

  // Lũy kế: highest tier reached.
  const tiers = { ...base, PromotionType: 7, AccumulativeDiscountConfigs: [
    { PriceRange: 300000, DiscountType: 0, DiscountValue: 20000 },
    { PriceRange: 600000, DiscountType: 1, DiscountValue: 10 },
    { PriceRange: 1000000, DiscountType: 0, DiscountValue: 150000 }
  ] };
  assert.deepEqual(evaluateS3Promotion(tiers, cart), { ok: true, discount: 63000, level: 'order' });
  assert.equal(evaluateS3Promotion(tiers, { ...cart, subtotal: 100000 }).ok, false);

  // Scope by product / group: the cart must contain one of them.
  assert.equal(evaluateS3Promotion({ ...base, ProductTypeApply: 3, DiscountValue: 10000, ProductApplies: [{ ProductCondition: { ID: 1800412 } }] }, cart).ok, true);
  assert.equal(evaluateS3Promotion({ ...base, ProductTypeApply: 3, DiscountValue: 10000, ProductApplies: [{ ProductCondition: { ID: 999 } }] }, cart).code, 'coupon_not_applicable');
  assert.equal(evaluateS3Promotion({ ...base, ProductTypeApply: 2, DiscountValue: 10000, CategoriesApplies: [{ Value: 7 }] }, cart).ok, true);

  // Line-level promotions are not turned into an order discount.
  assert.equal(evaluateS3Promotion({ ...base, PromotionType: 3 }, cart).code, 'coupon_unsupported');
  // Never more than the goods total.
  assert.deepEqual(evaluateS3Promotion({ ...base, DiscountType: 0, DiscountValue: 9000000 }, cart), { ok: true, discount: 630000, level: 'order' });
});
