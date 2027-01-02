/**
 * Voucher mở khoá bằng bình luận Facebook (chương trình "Tri ân cuối năm", mã SKINID50).
 *
 * Khách bình luận số điện thoại dưới bài viết trên Fanpage SkinID; khi đặt hàng, worker
 * đọc bình luận của bài viết qua Graph API (Page access token) và chỉ cho dùng mã khi số
 * điện thoại nhận hàng có trong bình luận. Like/share/follow Facebook không cho bên ngoài
 * kiểm tra, nên chỉ được nhắc trên banner, không chặn ở đây.
 *
 * Cấu hình worker:
 *   FB_PAGE_ACCESS_TOKEN  (secret) Page token có quyền pages_read_engagement + pages_read_user_content
 *   SOCIAL_VOUCHER_POST_IDS        ID bài viết, dạng "<pageId>_<postId>", nhiều bài cách nhau dấu phẩy
 */

export const SOCIAL_VOUCHERS = {
  SKINID50: {
    code: 'SKINID50',
    name: 'SKINID50 - Tri ân cuối năm giảm 50% 1 sản phẩm',
    percent: 50,
    firstOrderOnly: true
  }
};

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const CACHE_TTL_MS = 30 * 1000;
const MAX_PAGES = 30;
let commentCache = { key: '', at: 0, phones: null };

export function getSocialVoucher(code) {
  return SOCIAL_VOUCHERS[String(code || '').trim().toUpperCase()] || null;
}

// "0912 345 678", "0912.345.678", "+84 912 345 678", "84912345678" → "0912345678".
export function normalizeVnPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('84') && digits.length === 11) digits = `0${digits.slice(2)}`;
  return /^0(?:3|5|7|8|9)\d{8}$/.test(digits) ? digits : '';
}

export function extractPhones(text) {
  const phones = new Set();
  const candidates = String(text || '').match(/(?<!\d)(?:\+?84|0)[\s.\-]*\d(?:[\s.\-]*\d){8}(?!\d)/g) || [];
  for (const candidate of candidates) {
    const phone = normalizeVnPhone(candidate);
    if (phone) phones.add(phone);
  }
  return phones;
}

export function maskPhone(phone) {
  const value = String(phone || '');
  return value.length >= 7 ? `${value.slice(0, 4)}***${value.slice(-3)}` : value;
}

function postIdsOf(env) {
  return String(env?.SOCIAL_VOUCHER_POST_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(id => /^[0-9]+(?:_[0-9]+)?$/.test(id));
}

export function isSocialVoucherConfigured(env) {
  return Boolean(env?.FB_PAGE_ACCESS_TOKEN) && postIdsOf(env).length > 0;
}

async function fetchPostCommentPhones(env, postId, fetchFn) {
  const phones = new Set();
  const params = new URLSearchParams({
    fields: 'message',
    filter: 'stream',
    limit: '100',
    access_token: env.FB_PAGE_ACCESS_TOKEN
  });
  let url = `${GRAPH_BASE}/${postId}/comments?${params}`;
  for (let page = 0; url && page < MAX_PAGES; page += 1) {
    const response = await fetchFn(url);
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.error) {
      throw new Error(`Graph API ${response.status}: ${body.error?.message || 'lỗi không rõ'}`);
    }
    for (const comment of body.data || []) {
      for (const phone of extractPhones(comment.message)) phones.add(phone);
    }
    url = body.paging?.next || '';
  }
  return phones;
}

// Số điện thoại có trong bình luận của các bài viết chương trình (giữ 30 giây).
export async function fetchCommentPhones(env, { fetchFn = fetch, now = Date.now(), force = false } = {}) {
  const postIds = postIdsOf(env);
  const key = postIds.join(',');
  if (!force && commentCache.phones && commentCache.key === key && now - commentCache.at < CACHE_TTL_MS) {
    return commentCache.phones;
  }
  const phones = new Set();
  for (const postId of postIds) {
    for (const phone of await fetchPostCommentPhones(env, postId, fetchFn)) phones.add(phone);
  }
  commentCache = { key, at: now, phones };
  return phones;
}

export function clearSocialVoucherCache() {
  commentCache = { key: '', at: 0, phones: null };
}

// Giảm % cho đúng 1 sản phẩm (1 đơn vị) — lấy sản phẩm giá cao nhất trong giỏ.
export function socialVoucherDiscount(items, percent) {
  const unitPrices = (items || [])
    .filter(item => Number(item?.quantity) > 0)
    .map(item => Number(item.unitPrice ?? item.price) || 0);
  const topPrice = unitPrices.length ? Math.max(...unitPrices) : 0;
  return Math.max(0, Math.round(topPrice * (Number(percent) || 0) / 100));
}

/**
 * @returns {Promise<{ ok: true, discount: number, voucher: object } | { ok: false, code: string, message: string }>}
 */
export async function evaluateSocialVoucher({ env, code, phone, items, hasPreviousOrder, fetchFn = fetch }) {
  const voucher = getSocialVoucher(code);
  if (!voucher) return { ok: false, code: 'invalid_coupon', message: `Mã giảm giá "${code}" không tồn tại.` };
  if (!isSocialVoucherConfigured(env)) {
    return { ok: false, code: 'coupon_not_started', message: `Mã ${voucher.code} chưa mở, vui lòng thử lại sau.` };
  }
  const normalizedPhone = normalizeVnPhone(phone);
  if (!normalizedPhone) {
    return {
      ok: false,
      code: 'social_phone_required',
      message: `Nhập số điện thoại nhận hàng (số bạn đã bình luận dưới bài viết) trước khi áp dụng mã ${voucher.code}.`
    };
  }

  let phones;
  try {
    phones = await fetchCommentPhones(env, { fetchFn });
    // Khách vừa bình luận: bản giữ tạm có thể chưa có số này, đọc lại một lần.
    if (!phones.has(normalizedPhone)) phones = await fetchCommentPhones(env, { fetchFn, force: true });
  } catch (error) {
    console.warn('[Social Voucher] Không đọc được bình luận Facebook:', error.message);
    return { ok: false, code: 'social_check_failed', message: 'Chưa kiểm tra được bình luận Facebook, vui lòng thử lại sau ít phút.' };
  }
  if (!phones.has(normalizedPhone)) {
    return {
      ok: false,
      code: 'social_comment_missing',
      message: `Chưa thấy số ${maskPhone(normalizedPhone)} trong bình luận bài viết chương trình. Hãy bình luận số điện thoại này dưới bài viết trên Fanpage SkinID (kèm like bài viết, follow fanpage) rồi áp dụng lại mã ${voucher.code}.`
    };
  }

  if (voucher.firstOrderOnly && typeof hasPreviousOrder === 'function' && await hasPreviousOrder(normalizedPhone)) {
    return { ok: false, code: 'coupon_first_order_only', message: `Mã ${voucher.code} chỉ áp dụng cho đơn hàng đầu tiên của khách hàng mới.` };
  }

  const discount = socialVoucherDiscount(items, voucher.percent);
  if (discount <= 0) return { ok: false, code: 'coupon_empty_cart', message: 'Giỏ hàng chưa có sản phẩm để áp dụng mã.' };
  return { ok: true, discount, voucher };
}
