// CTKM loại 2 "Giảm giá món" (S3POS API v1.5.2, Phụ lục B.2 / B.3): mỗi đơn vị sản phẩm
// trong ProductApplies[] được giảm; kết quả gửi theo dòng ở ProductPromotions, ID CTKM ở
// PromotionIDs, khối Promotion* toàn đơn để trống.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateS3Promotion } from '../worker/services/s3Promotions.js';
import { mapOrderToS3InvoicePayload, mapOrderToS3Payload } from '../worker/services/s3Service.js';

const tanmaya = {
  ID: 895,
  Code: 'TANMAYA895',
  Name: 'Tanmaya 89.500đ',
  PromotionType: 2,
  ProductTypeApply: 3,
  ProductApplies: [
    { ProductCondition: { ID: 1800412, VariantID: null, UOMId: 0 }, ProductConditionQuantity: 1, ProductApplies: [], ProductAppliesQuantity: 1, DiscountType: 0, DiscountValue: 87500 }
  ]
};

const cart = {
  subtotal: 807000,
  items: [
    { s3ProductId: 1800412, categoryId: 7, quantity: 2, unitPrice: 177000, lineTotal: 354000 },
    { s3ProductId: 1800406, categoryId: 5, quantity: 1, unitPrice: 453000, lineTotal: 453000 }
  ]
};

test('Giảm giá món: giảm mỗi đơn vị sản phẩm trong CTKM, sản phẩm khác giữ giá', () => {
  assert.deepEqual(evaluateS3Promotion(tanmaya, cart), {
    ok: true, discount: 175000, level: 'line',
    lines: [{ s3ProductId: 1800412, unitDiscount: 87500, quantity: 2 }]
  });

  // Phần trăm, làm tròn theo đơn vị.
  const percent = { ...tanmaya, ProductApplies: [{ ...tanmaya.ProductApplies[0], DiscountType: 1, DiscountValue: 50 }] };
  assert.equal(evaluateS3Promotion(percent, cart).lines[0].unitDiscount, 88500);

  // Không giảm quá giá bán.
  const huge = { ...tanmaya, ProductApplies: [{ ...tanmaya.ProductApplies[0], DiscountValue: 999999 }] };
  assert.equal(evaluateS3Promotion(huge, cart).lines[0].unitDiscount, 177000);

  // Theo nhóm sản phẩm (ProductTypeApply = 2: ProductCondition.ID là ID nhóm).
  const byGroup = { ...tanmaya, ProductTypeApply: 2, ProductApplies: [{ ...tanmaya.ProductApplies[0], ProductCondition: { ID: 5 }, DiscountValue: 3000 }] };
  assert.deepEqual(evaluateS3Promotion(byGroup, cart).lines, [{ s3ProductId: 1800406, unitDiscount: 3000, quantity: 1 }]);

  // Giỏ không có sản phẩm của CTKM.
  const other = evaluateS3Promotion(tanmaya, { subtotal: 453000, items: [cart.items[1]] });
  assert.equal(other.ok, false);
  assert.equal(other.code, 'coupon_not_applicable');
});

const config = { baseUrl: 'https://s3.test', branchId: 9147, cashierId: 16668, paymentOptionCash: 49149, paymentOptionTransfer: 49150 };
const order = {
  id: 'ord_item_discount_01',
  paymentMethod: 'cod',
  paymentStatus: 'unpaid',
  customer: { name: 'Khách', phone: '0912345678', address: 'HCM' },
  items: [
    { s3ProductId: 1800412, name: 'Tanmaya', quantity: 2, price: 177000, s3PromotionUnitDiscount: 87500 },
    { s3ProductId: 1800406, name: 'Kem', quantity: 1, price: 453000 }
  ],
  subtotal: 807000,
  discountAmount: 175000,
  couponCode: 'TANMAYA895',
  s3PromotionId: 895,
  s3PromotionName: 'Tanmaya 89.500đ',
  s3PromotionCode: 'TANMAYA895',
  s3PromotionLevel: 'line',
  shippingFee: 0,
  total: 632000
};
const vatRates = new Map([[1800412, 10], [1800406, 8]]);
const expectedLinePromotion = JSON.stringify([{ Id: 895, Code: 'TANMAYA895', Name: 'Tanmaya 89.500đ', DiscountValue: 87500, Quantity: 2 }]);

test('Đơn đặt hàng: Giảm giá món gửi ở ProductPromotions của dòng, không ở Promotion*', () => {
  const payload = mapOrderToS3Payload(order, config, 555, vatRates);
  assert.deepEqual(payload.PromotionIDs, [895]);
  assert.equal(payload.PreOrder.PromotionName, '');
  assert.equal(payload.PreOrder.PromotionDiscountAmount, 0);
  assert.equal(payload.PreOrder.PromotionDiscount, '0');
  // v1.5.2: TotalAmount đã trừ khuyến mãi theo dòng; InvoiceAmount bằng tiền khách trả.
  assert.equal(payload.PreOrder.TotalAmount, 632000);
  assert.equal(payload.PreOrder.InvoiceAmount, 632000);
  const [tanmayaLine, otherLine] = payload.PreOrderItems;
  assert.equal(tanmayaLine.Discount, '0');
  assert.equal(tanmayaLine.ProductPromotions, expectedLinePromotion);
  // VAT tính trên tiền dòng sau khuyến mãi: 2 × 89.500 = 179.000 → 16.273.
  assert.equal(tanmayaLine.VATTaxAmount, Math.round(179000 * 10 / 110));
  assert.equal(otherLine.ProductPromotions, '');
});

test('Đơn bán hàng: Giảm giá món giữ trên dòng, cả khi tạo từ đơn đặt và khi đứng riêng', () => {
  for (const preOrderId of [0, 4321]) {
    const payload = mapOrderToS3InvoicePayload(order, config, 555, vatRates, preOrderId);
    assert.deepEqual(payload.PromotionIDs, [895]);
    assert.equal(payload.PromotionDiscountAmount, 0);
    assert.equal(payload.TotalAmount, 632000);
    assert.equal(payload.InvoiceAmount, 632000);
    assert.equal(payload.Items[0].Discount, '0', 'không chia voucher vào Discount');
    assert.equal(payload.Items[1].Discount, '0');
    assert.equal(payload.Items[0].ProductPromotions, expectedLinePromotion);
    assert.equal(payload.Items[0].ProductVATTaxAmount, Math.round(179000 * 10 / 110));
    assert.equal(payload.Items[1].ProductVATTaxAmount, Math.round(453000 * 8 / 108));
    assert.equal(payload.InvoiceConfirmationCode, preOrderId ? '4321' : '');
  }
});

test('Voucher toàn đơn không đổi: Promotion* như cũ, dòng không có ProductPromotions', () => {
  const { s3PromotionLevel, ...orderLevel } = order;
  const plain = { ...orderLevel, items: order.items.map(({ s3PromotionUnitDiscount, ...item }) => item) };
  const payload = mapOrderToS3Payload(plain, config, 555, vatRates);
  assert.equal(payload.PreOrder.PromotionDiscountAmount, 175000);
  assert.equal(payload.PreOrder.TotalAmount, 807000);
  assert.ok(payload.PreOrderItems.every(item => item.ProductPromotions === ''));
});
