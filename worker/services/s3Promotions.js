/**
 * Web vouchers read from S3 POS promotions (CTKM) — the shop manages vouchers on S3 only.
 *
 * A code typed at checkout is looked up among the CTKM S3 says are usable now
 * (API 5.6 GetPromotionCanApplyToday: active, in date/time window, for the branch, not
 * used up). The discount is computed the way S3's own sales screen does (Phụ lục B) and
 * the CTKM ID then rides on the preorder (PromotionIDs), so S3 counts the usage and
 * carries the promotion onto the sales invoice and the e-invoice.
 *
 * Supported: order-level promotions — 1 "Giảm giá tổng hóa đơn" and 7 "Giảm lũy kế".
 * Line-level types (2, 3, 4, 10) are refused with a clear message instead of being
 * mis-applied as an order discount.
 */
import { getS3Config } from '../app/env.js';
import { findS3Promotion, getOrRefreshToken } from './s3Service.js';

const ORDER_LEVEL_TYPES = new Set([1, 7]);

const vnd = value => `${Math.round(value).toLocaleString('vi-VN')}đ`;

function amountOff(discountType, discountValue, base) {
  const value = Number(discountValue) || 0;
  if (value <= 0 || base <= 0) return 0;
  return Number(discountType) === 1 ? Math.round(base * value / 100) : Math.round(value);
}

/**
 * Evaluate one CTKM (raw API 5.6 row) for a cart.
 * cart.items: [{ s3ProductId, categoryId, lineTotal }], cart.subtotal: goods total (VAT incl.).
 * Returns { ok: true, discount } or { ok: false, code, message }.
 */
export function evaluateS3Promotion(promo, { subtotal = 0, items = [] } = {}) {
  const code = String(promo?.Code || '').trim();
  const type = Number(promo?.PromotionType);
  if (!ORDER_LEVEL_TYPES.has(type)) {
    return { ok: false, code: 'coupon_unsupported', message: `Mã "${code}" là khuyến mãi theo sản phẩm, chỉ áp dụng tại cửa hàng.` };
  }

  // ProductTypeApply 2/3: the cart needs at least one product of the group / list.
  const scope = Number(promo?.ProductTypeApply || 1);
  if (scope === 2) {
    const groups = new Set((promo?.CategoriesApplies || []).map(entry => Number(entry?.Value)).filter(Boolean));
    if (!items.some(item => groups.has(Number(item.categoryId)))) {
      return { ok: false, code: 'coupon_not_applicable', message: `Mã "${code}" không áp dụng cho các sản phẩm trong giỏ hàng.` };
    }
  } else if (scope === 3) {
    const products = new Set((promo?.ProductApplies || []).map(entry => Number(entry?.ProductCondition?.ID)).filter(Boolean));
    if (!items.some(item => products.has(Number(item.s3ProductId)))) {
      return { ok: false, code: 'coupon_not_applicable', message: `Mã "${code}" không áp dụng cho các sản phẩm trong giỏ hàng.` };
    }
  }

  const base = Math.max(0, Number(subtotal) || 0);
  let discount = 0;
  if (type === 1) {
    const minimum = Number(promo?.MinimumCanApplyDiscount) || 0;
    if (minimum > 0 && base < minimum) {
      return { ok: false, code: 'coupon_min_order', message: `Đơn hàng cần tối thiểu ${vnd(minimum)} để sử dụng mã "${code}".` };
    }
    discount = amountOff(promo?.DiscountType, promo?.DiscountValue, base);
    const cap = Number(promo?.MaxDiscountValue) || 0;
    if (cap > 0) discount = Math.min(discount, cap);
  } else {
    // Lũy kế: the highest tier whose PriceRange the order still reaches; no cap.
    const tiers = (promo?.AccumulativeDiscountConfigs || [])
      .filter(tier => base >= (Number(tier?.PriceRange) || 0))
      .sort((a, b) => (Number(b?.PriceRange) || 0) - (Number(a?.PriceRange) || 0));
    if (!tiers.length) {
      const lowest = Math.min(...(promo?.AccumulativeDiscountConfigs || []).map(tier => Number(tier?.PriceRange) || 0));
      return { ok: false, code: 'coupon_min_order', message: Number.isFinite(lowest) && lowest > 0
        ? `Đơn hàng cần tối thiểu ${vnd(lowest)} để sử dụng mã "${code}".`
        : `Đơn hàng chưa đủ điều kiện sử dụng mã "${code}".` };
    }
    discount = amountOff(tiers[0].DiscountType, tiers[0].DiscountValue, base);
  }

  discount = Math.min(Math.max(0, discount), base);
  if (discount <= 0) {
    return { ok: false, code: 'coupon_not_applicable', message: `Mã "${code}" không giảm được cho đơn hàng này.` };
  }
  return { ok: true, discount };
}

/**
 * Look the code up on S3 and evaluate it for the cart.
 * Returns null when S3 is not configured or has no usable CTKM with that code (the
 * caller then falls back to web vouchers); otherwise
 * { found: true, ok, discount?, code?, message?, promotion: { id, name, minimum } }.
 */
export async function resolveS3Voucher({ env = {}, code, cart, fetchFn = fetch, timeoutMs = 8000 }) {
  const config = getS3Config(env);
  if (!config.username || !config.password || !String(code || '').trim()) return null;
  const timedFetch = (url, options = {}) => fetchFn(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  let promotion = null;
  try {
    const token = await getOrRefreshToken(config, timedFetch);
    promotion = await findS3Promotion({ token, config, customerId: 0, code, fetchFn: timedFetch });
  } catch (error) {
    console.warn('[S3 Voucher] Không tra được CTKM trên S3:', error.message);
    return null;
  }
  if (!promotion) return null;
  const result = evaluateS3Promotion(promotion.raw, cart);
  return {
    found: true,
    ...result,
    promotion: { id: promotion.id, name: promotion.name, minimum: promotion.minimum, code: promotion.code }
  };
}
