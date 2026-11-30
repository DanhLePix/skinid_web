// Tách riêng khỏi couponService.js: couponService được preview/runtime.js import, còn
// apiClient.js lại import preview/runtime.js — gộp chung sẽ tạo vòng import.
import { publicApiGet } from '../../../infrastructure/http/apiClient.js';

/**
 * Kiểm tra mã với chương trình khuyến mãi (CTKM) trên S3 POS — nguồn voucher chính.
 * Trả về kết quả dạng validateCoupon, hoặc null khi S3 không có CTKM trùng mã
 * (hay không gọi được) để dùng danh sách voucher web như cũ.
 * Server tính lại khi đặt hàng nên số này chỉ để hiển thị.
 */
export async function validateS3Coupon(rawCode, items = []) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;
  const lines = items
    .map(item => `${encodeURIComponent(item.productId)}:${Math.max(1, Math.trunc(Number(item.quantity) || 1))}`)
    .join(',');
  const body = await publicApiGet(`/coupons/s3?code=${encodeURIComponent(code)}&items=${lines}`);
  if (!body?.found) return null;
  if (!body.valid) return { valid: false, message: body.message || 'Mã giảm giá không áp dụng được cho đơn hàng này.' };
  return {
    valid: true,
    code: body.code,
    type: 'fixed',
    discount: Number(body.discount) || 0,
    source: 's3',
    message: body.message || `Áp dụng thành công mã ${body.code}!`
  };
}
