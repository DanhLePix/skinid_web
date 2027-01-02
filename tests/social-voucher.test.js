import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractPhones,
  normalizeVnPhone,
  socialVoucherDiscount,
  evaluateSocialVoucher,
  clearSocialVoucherCache
} from '../worker/services/socialVoucher.js';

const env = { FB_PAGE_ACCESS_TOKEN: 'page-token', SOCIAL_VOUCHER_POST_IDS: '111_222' };

// Graph API giả: 2 trang bình luận.
function graph(pages) {
  const calls = [];
  const fetchFn = async url => {
    calls.push(url);
    const index = calls.length - 1;
    const page = pages[Math.min(index, pages.length - 1)];
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: page.map(message => ({ message })), paging: index < pages.length - 1 ? { next: `https://graph.facebook.com/next/${index + 1}` } : {} })
    };
  };
  return { fetchFn, calls };
}

test('đọc số điện thoại trong bình luận, nhiều cách viết', () => {
  assert.deepEqual([...extractPhones('SKINID50 0912 345 678')], ['0912345678']);
  assert.deepEqual([...extractPhones('sdt: 0912.345.678 nha shop')], ['0912345678']);
  assert.deepEqual([...extractPhones('+84 912-345-678')], ['0912345678']);
  assert.deepEqual([...extractPhones('SKINID50 0386123456 và 0977000111')].sort(), ['0386123456', '0977000111']);
  assert.deepEqual([...extractPhones('SKINID50 like share rồi')], []);
  assert.equal(normalizeVnPhone('+84912345678'), '0912345678');
  assert.equal(normalizeVnPhone('0123'), '');
});

test('giảm 50% đúng 1 sản phẩm giá cao nhất', () => {
  assert.equal(socialVoucherDiscount([{ unitPrice: 276000, quantity: 3 }, { unitPrice: 544500, quantity: 1 }], 50), 272250);
  assert.equal(socialVoucherDiscount([{ unitPrice: 350000, quantity: 2 }], 50), 175000);
});

test('SKINID50 hợp lệ khi số nhận hàng có trong bình luận (kể cả ở trang 2)', async () => {
  clearSocialVoucherCache();
  const { fetchFn, calls } = graph([['SKINID50 0900000001'], ['SKINID50 0912 345 678']]);
  const result = await evaluateSocialVoucher({ env, code: 'skinid50', phone: '0912345678', items: [{ unitPrice: 400000, quantity: 1 }], hasPreviousOrder: async () => false, fetchFn });
  assert.equal(result.ok, true);
  assert.equal(result.discount, 200000);
  assert.match(calls[0], /111_222\/comments\?/);
  assert.match(calls[0], /access_token=page-token/);
});

test('SKINID50 bị từ chối khi chưa bình luận', async () => {
  clearSocialVoucherCache();
  const { fetchFn } = graph([['SKINID50 0900000001']]);
  const result = await evaluateSocialVoucher({ env, code: 'SKINID50', phone: '0912345678', items: [{ unitPrice: 400000, quantity: 1 }], hasPreviousOrder: async () => false, fetchFn });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'social_comment_missing');
  assert.match(result.message, /0912\*\*\*678/);
});

test('SKINID50 chỉ cho đơn đầu tiên', async () => {
  clearSocialVoucherCache();
  const { fetchFn } = graph([['0912345678']]);
  const result = await evaluateSocialVoucher({ env, code: 'SKINID50', phone: '0912345678', items: [{ unitPrice: 400000, quantity: 1 }], hasPreviousOrder: async () => true, fetchFn });
  assert.equal(result.code, 'coupon_first_order_only');
});

test('SKINID50 cần số điện thoại và cấu hình Fanpage', async () => {
  clearSocialVoucherCache();
  const { fetchFn } = graph([['0912345678']]);
  const noPhone = await evaluateSocialVoucher({ env, code: 'SKINID50', phone: '', items: [{ unitPrice: 1, quantity: 1 }], fetchFn });
  assert.equal(noPhone.code, 'social_phone_required');
  const notReady = await evaluateSocialVoucher({ env: {}, code: 'SKINID50', phone: '0912345678', items: [{ unitPrice: 1, quantity: 1 }], fetchFn });
  assert.equal(notReady.code, 'coupon_not_started');
});

test('Facebook lỗi thì báo thử lại, không cho mã', async () => {
  clearSocialVoucherCache();
  const fetchFn = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'token expired' } }) });
  const result = await evaluateSocialVoucher({ env, code: 'SKINID50', phone: '0912345678', items: [{ unitPrice: 1, quantity: 1 }], fetchFn });
  assert.equal(result.code, 'social_check_failed');
});
