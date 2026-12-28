/**
 * Voucher web giới hạn theo thương hiệu (vd. mã nội bộ NOIBO50).
 *
 * Trường trên tài liệu promotions/<CODE> (Firestore):
 *   brands: ['TWON', 'DVAH', 'RILASTIL']   chỉ giảm các dòng thuộc những thương hiệu này
 *   brandMaxQuantity: { RILASTIL: 1 }      đơn có nhiều hơn số này thì không dùng được mã
 * Không có `brands` thì voucher giảm trên cả đơn như cũ.
 *
 * Dùng chung cho giỏ hàng (hiển thị) và worker (tính tiền thật khi đặt hàng).
 * Không import gì để worker gọi được trực tiếp.
 */

/** "D'VAH" / "dvah" / "D’VAH" → "DVAH". */
export function normalizeBrand(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function readBrandRules(promotion) {
  const brands = Array.isArray(promotion?.brands)
    ? [...new Set(promotion.brands.map(normalizeBrand).filter(Boolean))]
    : [];
  if (!brands.length) return null;
  const maxQuantity = {};
  const rawMax = promotion?.brandMaxQuantity;
  if (rawMax && typeof rawMax === 'object') {
    for (const [brand, limit] of Object.entries(rawMax)) {
      const key = normalizeBrand(brand);
      const value = Math.floor(Number(limit));
      // Firestore setDoc(merge) never removes map keys, so a limit left over for a brand
      // that is no longer selected is ignored here instead of blocking orders.
      if (key && value > 0 && brands.includes(key)) maxQuantity[key] = value;
    }
  }
  return { brands, maxQuantity };
}

/**
 * Giới hạn số lượng theo thương hiệu cho mã CTKM trên S3. Màn hình CTKM của S3 không có
 * ô "tối đa N sản phẩm mỗi đơn", nên web tự chặn khi khách nhập mã trên website.
 * (Bán tại quầy POS thì S3 không chặn.) Đổi giới hạn: sửa ở đây rồi deploy worker.
 */
export const S3_VOUCHER_BRAND_LIMITS = {
  NOIBO50: { RILASTIL: 1 }
};

const BRAND_LABELS = { TWON: 'TWON', DVAH: "D'VAH", RILASTIL: 'Rilastil' };
const brandLabel = key => BRAND_LABELS[key] || key;

/**
 * lines: [{ brand, price, quantity }]; percent: % giảm; maxDiscount: trần (0 = không trần).
 * Trả { ok: true, discount, eligibleSubtotal } hoặc { ok: false, code, message }.
 */
export function evaluateBrandVoucher({ code, rules, lines = [], percent = 0, maxDiscount = 0 }) {
  const allowed = new Set(rules.brands);
  let eligibleSubtotal = 0;
  for (const line of lines) {
    const brand = normalizeBrand(line?.brand);
    const quantity = Math.max(0, Math.floor(Number(line?.quantity) || 0));
    const price = Math.max(0, Number(line?.price) || 0);
    if (!brand || !quantity) continue;
    if (allowed.has(brand)) eligibleSubtotal += price * quantity;
  }

  const limitCheck = checkBrandQuantityLimits({ code, limits: rules.maxQuantity, lines });
  if (!limitCheck.ok) return limitCheck;

  if (eligibleSubtotal <= 0) {
    return {
      ok: false,
      code: 'coupon_not_applicable',
      message: `Mã ${code} chỉ áp dụng cho sản phẩm ${rules.brands.map(brandLabel).join(', ')}.`
    };
  }

  let discount = Math.round((eligibleSubtotal * (Number(percent) || 0)) / 100);
  const cap = Number(maxDiscount) || 0;
  if (cap > 0) discount = Math.min(discount, cap);
  discount = Math.min(Math.max(0, discount), eligibleSubtotal);
  return { ok: true, discount, eligibleSubtotal };
}

/**
 * limits: { BRAND: maxQuantity }; lines: [{ brand, quantity }].
 * Trả { ok: true } hoặc { ok: false, code: coupon_brand_limit, message }.
 */
export function checkBrandQuantityLimits({ code, limits = {}, lines = [] }) {
  const quantityByBrand = {};
  for (const line of lines) {
    const brand = normalizeBrand(line?.brand);
    const quantity = Math.max(0, Math.floor(Number(line?.quantity) || 0));
    if (brand && quantity) quantityByBrand[brand] = (quantityByBrand[brand] || 0) + quantity;
  }
  for (const [rawBrand, rawLimit] of Object.entries(limits || {})) {
    const brand = normalizeBrand(rawBrand);
    const limit = Math.floor(Number(rawLimit));
    if (!brand || !(limit > 0)) continue;
    if ((quantityByBrand[brand] || 0) > limit) {
      return {
        ok: false,
        code: "coupon_brand_limit",
        message: `Mã ${code} chỉ áp dụng cho đơn có tối đa ${limit} sản phẩm ${brandLabel(brand)}. Vui lòng bớt sản phẩm ${brandLabel(brand)} trong giỏ.`
      };
    }
  }
  return { ok: true };
}

/** Giới hạn thương hiệu của mã CTKM S3 (S3_VOUCHER_BRAND_LIMITS); mã không có giới hạn thì ok. */
export function checkS3VoucherBrandLimits({ code, lines = [] }) {
  const key = String(code || "").trim().toUpperCase();
  const limits = S3_VOUCHER_BRAND_LIMITS[key];
  if (!limits) return { ok: true };
  return checkBrandQuantityLimits({ code: key, limits, lines });
}
