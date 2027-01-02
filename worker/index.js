import { POLICY_META_MAP } from './policies.generated.js';
import {
  commitWrites,
  deleteFirebaseUser,
  documentName,
  encodeFields,
  getDocument,
  listDocuments,
  runQuery,
  setFirebaseCustomUserClaims
} from './firestore.js';
import { SERVER_CATALOG } from './catalog.generated.js';
import { SERVER_ARTICLES } from './articles.generated.js';
import { ApiError } from './app/errors.js';
import { json, corsHeaders } from './app/http.js';
import { isValidFirebasePrivateKey, requiredFirebaseEnv } from './app/env.js';
import { authenticate } from './infrastructure/firebase/auth.js';
import { syncOrderToS3, dispatchInvoiceS3 } from './services/s3Dispatch.js';
import { sendTelegramOrderNotification } from './services/telegramService.js';
import { integrationStatus } from './app/integrations.js';
import { getOrRefreshToken, buildRestockLines, fetchS3Inventory, findStockShortages } from './services/s3Service.js';
import { getS3Config } from './app/env.js';
import { getS3StorefrontProducts } from './services/s3Storefront.js';
import { resolveS3Voucher } from './services/s3Promotions.js';
import { handleSepayWebhook } from './services/sepayWebhook.js';
import { getSocialVoucher, evaluateSocialVoucher } from './services/socialVoucher.js';
import { issueEInvoiceForOrder, eInvoiceOrderFields } from './services/s3EInvoice.js';
import { readBrandRules, evaluateBrandVoucher, checkS3VoucherBrandLimits } from '../src/features/cart/services/voucherBrandRules.js';

const bundledProducts = new Map(SERVER_CATALOG.map(product => [product.id, product]));
const bundledByS3Id = new Map(SERVER_CATALOG.filter(product => product.s3ProductId).map(product => [Number(product.s3ProductId), product]));

// Brand of a cart line for voucher brand limits. Catalog products carry a brand; S3-only
// products do not, so their S3 group (category) is mapped to the brand that catalog
// products in the same group have. A group holding several brands maps to none.
function makeBrandResolver(feed) {
  const byCategory = new Map();
  if (feed) {
    for (const product of SERVER_CATALOG) {
      const categoryId = Number(feed.get(Number(product.s3ProductId))?.categoryId);
      if (!product.brand || !categoryId) continue;
      const known = byCategory.get(categoryId);
      byCategory.set(categoryId, known === undefined || known === product.brand ? product.brand : null);
    }
  }
  return (brand, categoryId) => brand || byCategory.get(Number(categoryId)) || "";
}

// S3 links kept on the order: the CTKM matched to the voucher at preorder time (reused
// when the invoice is made from that preorder, even after the CTKM has ended) and the
// S3 preorder / invoice ids.
const S3_LINK_FIELDS = ['s3RequestAttempt', 's3PromotionId', 's3PromotionName', 's3PromotionMinimum', 's3PromotionMissing', 's3PreOrderId', 's3InvoiceId'];
function s3LinkFields(result = {}) {
  return Object.fromEntries(S3_LINK_FIELDS.filter(key => result[key] !== undefined && result[key] !== null).map(key => [key, result[key]]));
}
const bundledArticles = new Map((typeof SERVER_ARTICLES !== 'undefined' ? SERVER_ARTICLES : []).map(article => [article.id, article]));

function text(value, label, maxLength = 500) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new ApiError(400, 'invalid_argument', `Thiếu ${label}.`);
  return normalized.slice(0, maxLength);
}

function validateAddress(value = {}) {
  const provinceCode = Number(value.provinceCode);
  const wardCode = Number(value.wardCode);
  if (!Number.isInteger(provinceCode) || provinceCode <= 0 || !Number.isInteger(wardCode) || wardCode <= 0) {
    throw new ApiError(400, 'invalid_address', 'Vui lòng chọn đầy đủ tỉnh/thành và phường/xã.');
  }
  const address = {
    line1: text(value.line1, 'địa chỉ chi tiết', 240),
    wardCode,
    wardName: text(value.wardName, 'phường/xã', 120),
    provinceCode,
    provinceName: text(value.provinceName, 'tỉnh/thành', 120)
  };
  address.fullAddress = `${address.line1}, ${address.wardName}, ${address.provinceName}`;
  return address;
}

function updateWrite(env, path, value, fieldPaths, precondition) {
  return {
    update: { name: documentName(env, path), fields: encodeFields(value) },
    ...(fieldPaths ? { updateMask: { fieldPaths } } : {}),
    ...(precondition ? { currentDocument: precondition } : {})
  };
}

const devOrdersStore = new Map();

function isFirestoreConfigured(env) {
  return Boolean(env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && isValidFirebasePrivateKey(env.FIREBASE_PRIVATE_KEY));
}

// Social voucher (SKINID50): "first order" = no earlier non-cancelled web order for this
// phone or this account. Orders store the phone as typed (spaces removed), so both the
// 0xxx and +84xxx spellings are checked.
async function hasPreviousWebOrder(env, { phone, userId }) {
  if (!isFirestoreConfigured(env)) return false;
  const filters = [];
  if (phone) {
    for (const variant of new Set([phone, `+84${phone.slice(1)}`])) filters.push(['customer.phone', variant]);
  }
  if (userId) filters.push(['userId', userId]);
  for (const [fieldPath, value] of filters) {
    const rows = await runQuery(env, {
      from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath }, op: 'EQUAL', value: { stringValue: value } } },
      limit: 20
    });
    if (rows.some(row => row.status !== 'cancelled')) return true;
  }
  return false;
}

async function createOrder(request, env, user, ctx) {
  const hasFirestore = isFirestoreConfigured(env);
  if (!hasFirestore && !env.IS_LOCAL_DEV) {
    requiredFirebaseEnv(env);
  }
  const payload = await request.json().catch(() => { throw new ApiError(400, 'invalid_json', 'Dữ liệu gửi lên không hợp lệ.'); });
  // Stock is read from S3 while the catalog/feed lookups below run, instead of after them.
  const s3Config = getS3Config(env);
  const inventoryRequest = s3Config.enabled
    ? getOrRefreshToken(s3Config, fetch).then(token => fetchS3Inventory({ token, config: s3Config }))
    : null;
  inventoryRequest?.catch(() => undefined);
  const requestedItems = Array.isArray(payload.items) ? payload.items : [];
  if (!requestedItems.length || requestedItems.length > 50) throw new ApiError(400, 'invalid_cart', 'Giỏ hàng không hợp lệ.');

  const quantities = new Map();
  for (const item of requestedItems) {
    const productId = text(item?.productId, 'mã sản phẩm', 160);
    const quantity = Number(item?.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new ApiError(400, 'invalid_quantity', 'Số lượng sản phẩm không hợp lệ.');
    const total = (quantities.get(productId) || 0) + quantity;
    if (total > 20) throw new ApiError(400, 'invalid_quantity', 'Mỗi sản phẩm chỉ được đặt tối đa 20 đơn vị.');
    quantities.set(productId, total);
  }

  const productIds = [...quantities.keys()];
  // S3 POS decides price and availability (shop decision, 2026-11-30): every product
  // with an S3 id is charged the S3 price from the same feed the storefront shows, never
  // a bundled/Firestore price or the request. One shared load for all cart lines. When
  // S3 is not configured or unreadable (no cached copy), checkout keeps the catalog price.
  let s3FeedRequest;
  const loadS3Feed = () => {
    s3FeedRequest ||= getS3StorefrontProducts({ env })
      .then(({ status, body }) => (status === 200 ? new Map(body.products.map(row => [row.s3ProductId, row])) : null))
      .catch(() => null);
    return s3FeedRequest;
  };
  const sellableS3Row = row => Boolean(row) && row.active !== false && Number.isFinite(row.price) && row.price > 0;
  const s3OnlyProduct = async id => {
    const match = /^s3-(\d+)$/.exec(id);
    if (!match) return null;
    const row = (await loadS3Feed())?.get(Number(match[1]));
    if (!sellableS3Row(row)) return null;
    return { id, name: row.name, image: row.image, price: row.price, s3ProductId: row.s3ProductId, productCode: row.sku || row.barcode };
  };
  const products = await Promise.all(productIds.map(async id => {
    if (id.startsWith('s3-') && !bundledProducts.has(id)) return s3OnlyProduct(id);
    // The storefront uses bundled catalog fields before remote fields. Checkout
    // must use the same trusted server catalog so an older Firestore price cannot
    // charge a different amount from the advertised price.
    if (!hasFirestore) return bundledProducts.get(id) || null;
    const remoteProduct = await getDocument(env, `products/${id}`);
    const localProduct = bundledProducts.get(id);
    return localProduct ? { ...localProduct, ...remoteProduct } : remoteProduct || null;
  }));
  const s3Feed = await loadS3Feed();
  if (s3Feed) {
    products.forEach((product, index) => {
      const s3Id = Number(product?.s3ProductId);
      if (!product || !s3Id) return;
      const row = s3Feed.get(s3Id);
      if (!sellableS3Row(row)) {
        throw new ApiError(409, 'product_unavailable', `${product.name || productIds[index]} hiện đã ngừng bán.`);
      }
      products[index] = { ...product, price: row.price };
    });
  }
  const items = products.map((product, index) => {
    const productId = productIds[index];
    if (!product) throw new ApiError(409, 'product_unavailable', `Sản phẩm ${productId} không còn tồn tại.`);
    const price = Number(product.price);
    if (!Number.isFinite(price) || price < 0) throw new ApiError(409, 'invalid_product_price', `Giá sản phẩm ${productId} không hợp lệ.`);
    const quantity = quantities.get(productId);
    return {
      productId,
      productCode: String(product.productCode || ''),
      s3ProductId: Number(product.s3ProductId || 0),
      name: String(product.name || productId),
      image: String(product.image || ''),
      volume: String(product.volume || ''),
      price,
      quantity,
      lineTotal: price * quantity
    };
  });

  const shippingAddress = validateAddress(payload.customer?.shippingAddress);
  const customerName = text(payload.customer?.name, 'họ tên', 120);
  const customerPhone = text(payload.customer?.phone, 'số điện thoại', 30).replace(/[\s.-]/g, '');
  if (!/^(?:\+84|0)(?:3|5|7|8|9)\d{8}$/.test(customerPhone)) {
    throw new ApiError(400, 'invalid_phone', 'Số điện thoại Việt Nam chưa đúng định dạng.');
  }
  const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const now = new Date();

  // Refuse to sell stock the branch does not have. S3 deducts branch stock at invoice
  // time, so an oversold order is only discovered when it is delivered — after the
  // customer has already paid. This check is skipped when S3 is disabled or its inventory
  // cannot be read: an outage must never block checkout, it only removes the guard.
  if (inventoryRequest) {
    try {
      const inventory = await inventoryRequest;
      const shortages = findStockShortages(
        items.map(item => ({ YS_ProductID: item.s3ProductId, QuantitySold: item.quantity })),
        inventory
      );
      if (shortages.length) {
        const shortage = shortages[0];
        throw new ApiError(
          409,
          'insufficient_stock',
          `${shortage.name || `Sản phẩm ${shortage.productId}`} chỉ còn ${shortage.available} sản phẩm, không đủ ${shortage.requested} trong đơn của bạn.`
        );
      }
    } catch (err) {
      // A stock-check failure is not a checkout failure: the invoice pre-flight still
      // rejects an oversold order before any stock is deducted.
      if (err instanceof ApiError && err.code === 'insufficient_stock') throw err;
      console.warn('[Worker Stock Check Warning]', err.message);
    }
  }

  // Validate coupon against Firestore promotions or fallback
  const couponCode = String(payload.couponCode || '').trim().toUpperCase();
  let discountAmount = 0;
  let isFreeshipCoupon = false;
  let promotionDoc = null;

  // Vouchers live on S3 POS as CTKM (shop decision, 2026-11-30): a code matching a
  // usable CTKM is priced by S3's rules; otherwise the web voucher list is checked.
  let s3Voucher = null;
  // Voucher mở bằng bình luận Facebook (SKINID50): kiểm tra ở web, không qua CTKM S3.
  const socialVoucher = typeof getSocialVoucher === 'function' ? getSocialVoucher(couponCode) : null;
  if (socialVoucher) {
    const result = await evaluateSocialVoucher({
      env,
      code: couponCode,
      phone: customerPhone,
      items: items.map(item => ({ unitPrice: item.price, quantity: item.quantity })),
      hasPreviousOrder: phone => hasPreviousWebOrder(env, { phone, userId: user.sub })
    });
    if (!result.ok) throw new ApiError(400, result.code, result.message);
    discountAmount = result.discount;
  } else if (couponCode) {
    const feed = await loadS3Feed();
    s3Voucher = await resolveS3Voucher({
      env,
      code: couponCode,
      cart: {
        subtotal,
        items: items.map(item => ({ s3ProductId: item.s3ProductId, categoryId: feed?.get(Number(item.s3ProductId))?.categoryId, lineTotal: item.lineTotal, quantity: item.quantity, unitPrice: item.price }))
      }
    });
    if (s3Voucher && !s3Voucher.ok) throw new ApiError(400, s3Voucher.code, s3Voucher.message);
    if (s3Voucher) {
      const brandOf = makeBrandResolver(feed);
      const limitCheck = checkS3VoucherBrandLimits({
        code: couponCode,
        lines: items.map((item, index) => ({ brand: brandOf(products[index]?.brand, feed?.get(Number(item.s3ProductId))?.categoryId), quantity: item.quantity }))
      });
      if (!limitCheck.ok) throw new ApiError(400, limitCheck.code, limitCheck.message);
    }
  }

  if (couponCode && s3Voucher) {
    discountAmount = s3Voucher.discount;
    // "Giảm giá món": the discount belongs to the lines it was earned on; the S3 sync
    // sends it per line (ProductPromotions) instead of as an order-level promotion.
    if (s3Voucher.level === 'line') {
      const perUnit = new Map(s3Voucher.lines.map(line => [line.s3ProductId, line.unitDiscount]));
      items.forEach(item => {
        const unitDiscount = perUnit.get(Number(item.s3ProductId));
        if (unitDiscount > 0) item.s3PromotionUnitDiscount = unitDiscount;
      });
    }
  } else if (couponCode && !socialVoucher) {
    if (hasFirestore) {
      try {
        promotionDoc = await getDocument(env, `promotions/${couponCode}`);
      } catch (err) {
        console.warn('[Worker Promo Lookup Warning]', err.message);
      }
    }

    // Fallback dictionary for offline / staging / standard coupons
    if (!promotionDoc && !hasFirestore) {
      const STATIC_COUPONS = {
        SKINID10: { code: 'SKINID10', type: 'percent', discountValue: 10, minOrderValue: 200000, maxDiscount: 150000, active: true },
        WELCOME50: { code: 'WELCOME50', type: 'fixed', discountValue: 50000, minOrderValue: 300000, maxDiscount: 50000, active: true },
        FREESHIP: { code: 'FREESHIP', type: 'freeship', discountValue: 30000, minOrderValue: 0, maxDiscount: 30000, active: true }
      };
      promotionDoc = STATIC_COUPONS[couponCode] || null;
    }

    if (!promotionDoc) {
      throw new ApiError(400, 'invalid_coupon', `Mã giảm giá "${couponCode}" không tồn tại hoặc đã bị xóa.`);
    }

    if (promotionDoc.active === false) {
      throw new ApiError(400, 'coupon_inactive', `Mã giảm giá "${couponCode}" đã tạm ngừng áp dụng.`);
    }

    const nowIso = now.toISOString();
    if (promotionDoc.startAt && String(promotionDoc.startAt) > nowIso) {
      throw new ApiError(400, 'coupon_not_started', `Mã giảm giá "${couponCode}" chưa đến thời gian áp dụng.`);
    }
    if (promotionDoc.endAt && String(promotionDoc.endAt) < nowIso) {
      throw new ApiError(400, 'coupon_expired', `Mã giảm giá "${couponCode}" đã hết hạn sử dụng.`);
    }

    const minOrder = Number(promotionDoc.minOrderValue || promotionDoc.minOrder || 0);
    if (minOrder > 0 && subtotal < minOrder) {
      throw new ApiError(
        400,
        'coupon_min_order',
        `Đơn hàng cần tối thiểu ${minOrder.toLocaleString('vi-VN')}đ để sử dụng mã "${couponCode}".`
      );
    }

    const usageLimit = Number(promotionDoc.usageLimit || 0);
    const usedCount = Number(promotionDoc.usedCount || 0);
    if (usageLimit > 0 && usedCount >= usageLimit) {
      throw new ApiError(400, 'coupon_limit_exceeded', `Mã giảm giá "${couponCode}" đã hết lượt sử dụng.`);
    }

    const pType = String(promotionDoc.type || 'percent').toLowerCase();
    const val = Number(promotionDoc.discountValue || promotionDoc.value || 0);
    const maxCap = Number(promotionDoc.maxDiscount || 0);

    // Brand-scoped voucher (e.g. NOIBO50): only lines of the listed brands are
    // discounted, and brandMaxQuantity caps how many units of a brand the order may hold.
    const brandRules = readBrandRules(promotionDoc);
    if (brandRules && (pType === 'percent' || pType === 'percentage')) {
      const result = evaluateBrandVoucher({
        code: couponCode,
        rules: brandRules,
        lines: items.map((item, index) => ({ brand: products[index]?.brand, price: item.price, quantity: item.quantity })),
        percent: val,
        maxDiscount: maxCap
      });
      if (!result.ok) throw new ApiError(400, result.code, result.message);
      discountAmount = result.discount;
    } else if (pType === 'percent' || pType === 'percentage') {
      discountAmount = Math.round(subtotal * (val / 100));
      if (maxCap > 0) discountAmount = Math.min(discountAmount, maxCap);
    } else if (pType === 'fixed') {
      discountAmount = Math.min(subtotal, val);
    } else if (pType === 'freeship' || pType === 'shipping') {
      isFreeshipCoupon = true;
    }
  }

  // Shipping is free on all storefront orders.
  const shippingFee = 0;
  // A shipping voucher removes shipping, never discounts merchandise again.
  const finalTotal = Math.max(0, subtotal - discountAmount) + shippingFee;

  const idempotencyKey = String(request.headers.get('idempotency-key') || payload.idempotencyKey || '').trim();
  let orderId = crypto.randomUUID().replaceAll('-', '');
  if (idempotencyKey) {
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey)) throw new ApiError(400, 'invalid_idempotency_key', 'Mã xác nhận đơn hàng không hợp lệ.');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${user.sub}:${idempotencyKey}`));
    orderId = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('').slice(0, 32);
    const existingOrder = hasFirestore ? await getDocument(env, `orders/${orderId}`) : devOrdersStore.get(orderId);
    if (existingOrder && existingOrder.userId === user.sub) {
      return json(request, env, {
        success: true,
        duplicate: true,
        orderId,
        subtotal: existingOrder.subtotal,
        discount: existingOrder.discountAmount || 0,
        shippingFee: existingOrder.shippingFee,
        total: existingOrder.total,
        status: existingOrder.status,
        message: 'Đơn hàng đã được ghi nhận trước đó.'
      });
    }
  }
  const paymentMethod = payload.paymentMethod === 'bank_transfer' ? 'bank_transfer' : 'cod';
  const order = {
    userId: user.sub,
    customer: {
      name: customerName,
      email: String(user.email || '').slice(0, 254),
      phone: customerPhone,
      address: shippingAddress.fullAddress,
      shippingAddress
    },
    items,
    note: String(payload.note || '').trim().slice(0, 1000),
    subtotal,
    discountAmount,
    couponCode: couponCode || null,
    ...(socialVoucher ? { couponName: socialVoucher.name, couponSource: 'facebook_comment' } : {}),
    // The CTKM the voucher came from: the preorder sends its ID (PromotionIDs).
    ...(s3Voucher ? {
      s3PromotionId: s3Voucher.promotion.id,
      s3PromotionName: s3Voucher.promotion.name,
      s3PromotionMinimum: s3Voucher.promotion.minimum,
      s3PromotionCode: s3Voucher.promotion.code,
      s3PromotionLevel: s3Voucher.level === 'line' ? 'line' : 'order'
    } : {}),
    shippingFee,
    total: finalTotal,
    paymentMethod,
    paymentStatus: paymentMethod === 'bank_transfer' ? 'pending_transfer' : 'unpaid',
    status: 'pending',
    source: 'cloudflare-worker',
    s3SyncStatus: 'pending',
    createdAt: now,
    updatedAt: now
  };
  const profile = {
    name: customerName,
    phone: customerPhone,
    address: shippingAddress.fullAddress,
    shippingAddress,
    updatedAt: now
  };
  const address = { ...shippingAddress, recipientName: customerName, phone: customerPhone, isDefault: true, updatedAt: now };
  const activity = { type: 'order_created', orderId, total: order.total, createdAt: now };

  if (hasFirestore) {
    const writes = [
      updateWrite(env, `orders/${orderId}`, order, null, { exists: false }),
      updateWrite(env, `users/${user.sub}`, profile, Object.keys(profile)),
      updateWrite(env, `users/${user.sub}/addresses/default`, address),
      updateWrite(env, `users/${user.sub}/activities/${orderId}`, activity),
      { delete: documentName(env, `users/${user.sub}/commerce/cart`) }
    ];
    if (couponCode && promotionDoc && hasFirestore) {
      const nextCount = (Number(promotionDoc.usedCount) || 0) + 1;
      writes.push(
        updateWrite(env, `promotions/${couponCode}`, { usedCount: nextCount, updatedAtServer: now }, ['usedCount', 'updatedAtServer'], promotionDoc._updateTime ? { updateTime: promotionDoc._updateTime } : undefined)
      );
    }
    try {
      await commitWrites(env, writes);
    } catch (error) {
      if (error.code === 'write_conflict' && idempotencyKey) {
        const saved = await getDocument(env, `orders/${orderId}`);
        if (saved?.userId === user.sub) return json(request, env, { success: true, duplicate: true, orderId, subtotal: saved.subtotal, discount: saved.discountAmount || 0, shippingFee: saved.shippingFee, total: saved.total, s3SyncStatus: saved.s3SyncStatus });
      }
      throw error;
    }
  } else {
    order.id = orderId;
    devOrdersStore.set(orderId, order);
  }

  // Sync to S3 POS after the customer already has their answer: the order is saved, and the
  // S3 round trips (login, customer, catalog, preorder) take several seconds. A failure stays
  // 's3SyncStatus: pending' on the order and staff resend it from admin, as before.
  let s3SyncStatus = 'pending';
  const syncToS3 = async () => {
    if (typeof syncOrderToS3 !== 'function') return;
    try {
      const s3Result = await syncOrderToS3({ orderId, order, env, timeoutMs: 20000 });
      s3SyncStatus = s3Result.s3SyncStatus || 'pending';
      const s3Fields = {
        s3SyncStatus,
        ...(s3Result.s3OrderId ? { s3OrderId: s3Result.s3OrderId } : {}),
        ...(s3Result.syncedAt ? { s3SyncedAt: s3Result.syncedAt } : {}),
        ...(s3Result.s3CustomerId ? { s3CustomerId: s3Result.s3CustomerId } : {}),
        ...s3LinkFields(s3Result),
        ...(s3Result.error ? { s3Error: s3Result.error } : {})
      };
      if (hasFirestore) await commitWrites(env, [updateWrite(env, `orders/${orderId}`, s3Fields, Object.keys(s3Fields))]);
      else Object.assign(order, s3Fields);

    } catch (err) {
      console.warn('[Worker S3 Sync Exception]', err.message);
    }
  };
  if (ctx?.waitUntil) ctx.waitUntil(syncToS3());
  else await syncToS3();

  // Instant real-time alert via Telegram
  try {
    if (typeof sendTelegramOrderNotification === 'function') {
      const notification = sendTelegramOrderNotification({ orderId, order, env }).catch(err => {
        console.warn('[Worker Telegram Sync Exception]', err.message);
      });
      // Without waitUntil the runtime may cancel the request once the response is sent.
      ctx?.waitUntil?.(notification);
    }
  } catch (err) {
    console.warn('[Worker Telegram Dispatch Error]', err.message);
  }

  return json(request, env, { success: true, orderId, subtotal, discount: discountAmount, shippingFee, total: order.total, s3SyncStatus }, 201);
}

async function resyncOrderToS3(request, env, user, orderId) {
  assertStaffRole(user, ['admin']);
  const hasFirestore = isFirestoreConfigured(env);
  let order = null;
  if (hasFirestore) {
    order = await getDocument(env, `orders/${orderId}`);
  } else {
    order = devOrdersStore.get(orderId);
  }
  if (!order) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');
  if (order.s3SyncStatus === 'synced') return json(request, env, { success: true, orderId, alreadySynced: true });

  const s3Result = await syncOrderToS3({ orderId, order, env, timeoutMs: 8000, force: true });
  const s3Fields = {
    s3SyncStatus: s3Result.s3SyncStatus || (s3Result.success ? 'synced' : 'pending'),
    ...(s3Result.s3OrderId ? { s3OrderId: s3Result.s3OrderId } : {}),
    ...(s3Result.syncedAt ? { s3SyncedAt: s3Result.syncedAt } : {}),
    ...(s3Result.s3CustomerId ? { s3CustomerId: s3Result.s3CustomerId } : {}),
    ...s3LinkFields(s3Result),
    ...(s3Result.error ? { s3Error: s3Result.error } : {})
  };

  if (hasFirestore) {
    await commitWrites(env, [
      updateWrite(env, `orders/${orderId}`, s3Fields, Object.keys(s3Fields))
    ]);
  } else {
    Object.assign(order, s3Fields);
  }

  return json(request, env, { success: s3Result.success === true, orderId, s3Result, message: s3Result.error || (s3Result.skipped ? 'S3 chưa được bật trên server.' : undefined) }, s3Result.success ? 200 : s3Result.s3SyncStatus === 'needs_review' ? 409 : 503);
}

// Hoá đơn điện tử tự động (S3_EINVOICE_MODE) ngay sau khi hoá đơn bán lưu thành công.
async function autoEInvoiceFields(env, orderId, order, invoiceResult) {
  if (typeof issueEInvoiceForOrder !== 'function' || !invoiceResult?.success) return {};
  const result = await issueEInvoiceForOrder({ orderId, order, invoiceResult, env });
  return eInvoiceOrderFields(result);
}

async function reissueInvoiceForOrder(request, env, user, orderId) {
  assertStaffRole(user, ['super_admin', 'admin']);
  const hasFirestore = isFirestoreConfigured(env);
  let order = null;
  if (hasFirestore) {
    order = await getDocument(env, `orders/${orderId}`);
  } else {
    order = devOrdersStore.get(orderId);
  }
  if (!order) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');
  if (String(order.status || '').toLowerCase() !== 'completed') {
    throw new ApiError(409, 'order_not_completed', 'Chỉ có thể xuất hoá đơn cho đơn hàng đã hoàn tất.');
  }
  if (order.s3InvoiceStatus === 'issued') {
    return json(request, env, { success: true, orderId, alreadyInvoiced: true, s3InvoiceStatus: 'issued' });
  }
  if (getS3Config(env).enabled && order.paymentMethod === 'bank_transfer' && order.paymentStatus !== 'paid') {
    throw new ApiError(409, 'payment_not_confirmed', 'Đơn chuyển khoản chưa được xác nhận thanh toán. Hãy đánh dấu "Đã trả" trước khi xuất hoá đơn.');
  }

  const body = await request.json().catch(() => ({}));
  // The outbox blocks re-sending an ambiguous invoice on purpose: if S3 already saved it,
  // a second call would deduct stock twice. An admin must confirm they checked S3 first.
  const reconcileConfirmed = body.reconcileConfirmed === true;
  const result = await dispatchInvoiceS3({ orderId, order, env, timeoutMs: 20000, force: reconcileConfirmed });

  const invoiceFields = {
    ...(result.success ? {
      s3InvoiceStatus: 'issued',
      s3InvoicedAt: result.issuedAt || new Date().toISOString(),
      ...(result.s3InvoiceRequestId ? { s3InvoiceRequestId: result.s3InvoiceRequestId } : {}),
      ...s3LinkFields(result),
      ...(await autoEInvoiceFields(env, orderId, order, result))
    } : result.skipped ? { s3InvoiceStatus: 'disabled' } : {
      s3InvoiceStatus: result.s3InvoiceStatus || 'needs_review',
      s3InvoiceError: result.error || 'Không rõ kết quả S3'
    }),
    updatedAt: new Date()
  };

  if (hasFirestore) {
    await commitWrites(env, [
      updateWrite(env, `orders/${orderId}`, invoiceFields, Object.keys(invoiceFields))
    ]);
  } else {
    Object.assign(order, invoiceFields);
  }

  await logAuditEvent(env, {
    actor: user,
    action: 'order_invoice_retry',
    resource: 'orders',
    resourceId: orderId,
    details: { success: result.success === true, reconcileConfirmed, s3InvoiceStatus: invoiceFields.s3InvoiceStatus, error: result.error || null },
    request
  });

  return json(request, env, {
    success: result.success === true,
    orderId,
    s3InvoiceResult: result,
    message: result.error || (result.skipped ? 'S3 chưa được bật trên server.' : undefined)
  }, result.success ? 200 : result.s3InvoiceStatus === 'disabled' ? 200 : 409);
}


export const VALID_ROLES = [
  'super_admin',
  'admin',
  'editor',
  'marketing',
  'sales',
  'dermatologist',
  'warehouse',
  'customer'
];
if (typeof globalThis !== 'undefined') globalThis.VALID_ROLES = VALID_ROLES;

const SUPER_ADMIN_EMAILS = [
  'admin@skinid.vn',
  'admin@fieldman.vn',
  'danh.huynh@fieldman.vn'
];

function isUserSuperAdmin(user) {
  if (!user) return false;
  if (user.role === 'super_admin') return true;
  if (user.admin === true && (!user.role || user.role === 'super_admin')) return true;
  if (user.email_verified === true && user.email && SUPER_ADMIN_EMAILS.includes(String(user.email).toLowerCase())) return true;
  return false;
}

function getUserRole(user) {
  if (isUserSuperAdmin(user)) return 'super_admin';
  return user.role || (user.admin ? 'admin' : 'customer');
}

function assertStaffRole(user, allowedRoles = []) {
  const role = getUserRole(user);
  if (role === 'super_admin') return role;
  if (allowedRoles.includes(role)) return role;
  if (user.admin === true && allowedRoles.includes('admin')) return 'admin';
  throw new ApiError(403, 'permission_denied', 'Bạn không có quyền thực hiện thao tác này.');
}

const devAuditLogs = [];

async function logAuditEvent(env, { actor, action, resource, resourceId, details = {}, request = null }) {
  const now = new Date();
  const logId = `log_${now.getTime()}_${crypto.randomUUID().slice(0, 8)}`;
  const ip = request?.headers?.get ? (request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '127.0.0.1') : 'internal';
  const logEntry = {
    action,
    resource,
    resourceId: String(resourceId || ''),
    actorId: actor?.sub || 'system',
    actorEmail: actor?.email || 'system@skinid.vn',
    actorRole: getUserRole(actor),
    details,
    ip,
    createdAt: now.toISOString()
  };

  if (isFirestoreConfigured(env)) {
    try {
      await commitWrites(env, [
        updateWrite(env, `auditLogs/${logId}`, logEntry, null, { exists: false })
      ]);
    } catch (err) {
      console.warn('[Audit Log Write Warning]', err.message);
    }
  } else {
    devAuditLogs.unshift({ id: logId, ...logEntry });
    if (devAuditLogs.length > 500) devAuditLogs.pop();
  }
  return logEntry;
}

const VALID_ORDER_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['shipping', 'cancelled'],
  shipping: ['completed', 'returned', 'cancelled'],
  // A delivered order has already had its S3 invoice raised, and an invoice only exists
  // once the order is completed. Leaving completed terminal therefore made a real return
  // impossible: the customer sends goods back but the order could never leave completed,
  // so s3RestockRequired was never written and branch stock stayed deducted forever.
  // Returns and cancellations are allowed here on purpose; the restock block below turns
  // them into a recorded obligation.
  completed: ['returned', 'cancelled'],
  returned: [],
  cancelled: []
};

// Payment status is money, so it must not be writable straight from the browser: a direct
// Firestore update leaves no trace of who marked an order paid, and S3 -- which reads
// `paymentStatus` to fill Invoice.CustomerReceived -- never learns about corrections made
// after the invoice was raised. This endpoint is the single write path: it validates the
// value, records an audit entry, and flags the S3 reconciliation the invoice can no longer
// perform on its own.
const VALID_PAYMENT_STATUSES = ['unpaid', 'pending_transfer', 'paid', 'refunded'];

async function updateOrderPaymentStatus(request, env, user, orderId) {
  assertStaffRole(user, ['admin', 'sales']);
  const hasFirestore = isFirestoreConfigured(env);
  let order = null;
  if (hasFirestore) {
    order = await getDocument(env, `orders/${orderId}`);
  } else {
    order = devOrdersStore.get(orderId);
  }
  if (!order) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');

  const body = await request.json().catch(() => ({}));
  const targetStatus = text(body.paymentStatus, 'trạng thái thanh toán', 40).toLowerCase();
  const note = String(body.note || '').trim().slice(0, 500);
  if (!VALID_PAYMENT_STATUSES.includes(targetStatus)) {
    throw new ApiError(
      400,
      'invalid_payment_status',
      `Trạng thái thanh toán "${targetStatus}" không hợp lệ. Các giá trị hợp lệ: ${VALID_PAYMENT_STATUSES.join(', ')}.`
    );
  }

  const currentStatus = String(order.paymentStatus || 'unpaid').toLowerCase();
  // Money is also irreversible in practice: refunding an order nobody paid would let the
  // dashboard show "đã hoàn tiền" for revenue that never existed.
  if (targetStatus === 'refunded' && currentStatus !== 'paid') {
    throw new ApiError(
      409,
      'refund_without_payment',
      'Chỉ có thể hoàn tiền cho đơn đã được đánh dấu "Đã trả". Hãy xác nhận thanh toán trước khi hoàn tiền.'
    );
  }

  const now = new Date();
  const paymentHistory = Array.isArray(order.paymentHistory)
    ? [...order.paymentHistory, {
        from: currentStatus,
        to: targetStatus,
        changedBy: user.email || user.sub,
        note,
        timestamp: now.toISOString()
      }]
    : [{ from: currentStatus, to: targetStatus, changedBy: user.email || user.sub, note, timestamp: now.toISOString() }];

  const updateFields = {
    paymentStatus: targetStatus,
    paymentHistory,
    updatedAt: now.toISOString()
  };

  // The S3 invoice froze CustomerReceived at the moment it was raised, so a later payment
  // correction can no longer be pushed through the invoice. Record the debt instead of
  // letting S3 keep believing the order was unpaid (or paid when it was not).
  const s3ReconcileRequired = order.s3InvoiceStatus === 'issued' && currentStatus !== targetStatus;
  if (s3ReconcileRequired) {
    updateFields.s3PaymentReconcileRequired = true;
    updateFields.s3PaymentReconcileFrom = currentStatus;
    updateFields.s3PaymentReconcileTo = targetStatus;
    console.warn(
      `[S3 Payment Reconcile Required] Order #${orderId}: ${currentStatus} → ${targetStatus} sau khi hoá đơn đã xuất; cần đối soát CustomerReceived trên S3 (${getS3Config(env).branchId}).`
    );
  }

  if (hasFirestore) {
    await commitWrites(env, [
      updateWrite(env, `orders/${orderId}`, updateFields, Object.keys(updateFields))
    ]);
  } else {
    Object.assign(order, updateFields);
  }

  await logAuditEvent(env, {
    actor: user,
    action: 'order_payment_status',
    resource: 'orders',
    resourceId: orderId,
    details: { fromStatus: currentStatus, toStatus: targetStatus, note, s3ReconcileRequired },
    request
  });

  return json(request, env, {
    success: true,
    orderId,
    previousPaymentStatus: currentStatus,
    paymentStatus: targetStatus,
    paymentHistory,
    s3ReconcileRequired
  });
}

async function transitionOrderStatus(request, env, user, orderId) {
  assertStaffRole(user, ['super_admin', 'admin', 'sales', 'warehouse']);
  const hasFirestore = isFirestoreConfigured(env);
  let order = null;
  if (hasFirestore) {
    order = await getDocument(env, `orders/${orderId}`);
  } else {
    order = devOrdersStore.get(orderId);
  }
  if (!order) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');

  const body = await request.json().catch(() => ({}));
  const targetStatus = text(body.targetStatus, 'trạng thái đích', 40).toLowerCase();
  const note = String(body.note || '').trim().slice(0, 500);

  const currentStatus = String(order.status || 'pending').toLowerCase();
  const allowed = VALID_ORDER_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(targetStatus)) {
    throw new ApiError(
      400,
      'invalid_transition',
      `Không thể chuyển trạng thái đơn hàng từ "${currentStatus}" sang "${targetStatus}". Các trạng thái hợp lệ tiếp theo: ${allowed.join(', ') || 'Không có (đây là trạng thái kết thúc)'}.`
    );
  }

  const now = new Date();
  const transitionEntry = {
    from: currentStatus,
    to: targetStatus,
    changedBy: user.email || user.sub,
    note,
    timestamp: now.toISOString()
  };
  const statusHistory = Array.isArray(order.statusHistory) ? [...order.statusHistory, transitionEntry] : [transitionEntry];

  const updateFields = {
    status: targetStatus,
    statusHistory,
    updatedAt: now
  };

  // Delivered: raise the sales invoice so S3 deducts stock exactly once.
  let s3InvoiceResult = null;
  if (targetStatus === 'completed' && order.s3InvoiceStatus !== 'issued') {
    // Bank transfers must be reconciled before the invoice deducts stock, otherwise S3
    // records revenue for money that may never arrive. Skipped when S3 is disabled.
    if (getS3Config(env).enabled && order.paymentMethod === 'bank_transfer' && order.paymentStatus !== 'paid') {
      throw new ApiError(
        409,
        'payment_not_confirmed',
        'Đơn chuyển khoản chưa được xác nhận thanh toán. Hãy đánh dấu "Đã trả" trước khi hoàn tất để xuất hoá đơn và trừ kho trên S3.'
      );
    }
    try {
      const res = await dispatchInvoiceS3({ orderId, order: { ...order, status: targetStatus }, env, timeoutMs: 20000 });
      if (res.success) {
        updateFields.s3InvoiceStatus = 'issued';
        updateFields.s3InvoiceRequestId = res.s3InvoiceRequestId;
        updateFields.s3InvoicedAt = res.issuedAt || new Date().toISOString();
        Object.assign(updateFields, s3LinkFields(res));
        Object.assign(updateFields, await autoEInvoiceFields(env, orderId, { ...order, ...updateFields }, res));
      } else if (res.skipped) {
        updateFields.s3InvoiceStatus = 'disabled';
      } else {
        updateFields.s3InvoiceStatus = res.s3InvoiceStatus || 'needs_review';
        updateFields.s3InvoiceError = res.error || res.reason || 'Không rõ kết quả S3';
      }
      s3InvoiceResult = res;
    } catch (invoiceErr) {
      updateFields.s3InvoiceStatus = 'needs_review';
      updateFields.s3InvoiceError = invoiceErr.message;
      console.warn('[Worker Transition S3 Invoice Warning]', invoiceErr.message);
    }
  }

  // A delivered order that was invoiced has already deducted stock inside S3, and the
  // documented API has no way to give it back (no stock-adjustment and no invoice-cancel
  // endpoint). Record the obligation here so a human posts the return on S3 instead of
  // the stock quietly disappearing until the next stock take.
  if (['cancelled', 'returned'].includes(targetStatus) && order.s3InvoiceStatus === 'issued') {
    const restockLines = buildRestockLines(order);
    if (restockLines.length) {
      updateFields.s3RestockRequired = true;
      updateFields.s3RestockLines = restockLines;
      updateFields.s3RestockRequestedAt = now.toISOString();
      updateFields.s3RestockReason = targetStatus;
      console.warn(
        `[S3 Restock Required] Order #${orderId} ${targetStatus}: hoàn ${restockLines.map(l => `${l.name} x${l.quantity}`).join(', ')} trên S3 (${getS3Config(env).branchId}).`
      );
    }
  }

  // If transition to confirmed and S3 POS is not synced yet, trigger S3 sync
  let s3SyncResult = null;
  if (targetStatus === 'confirmed' && order.s3SyncStatus !== 'synced') {
    if (typeof syncOrderToS3 === 'function') {
      try {
        const res = await syncOrderToS3({ orderId, order: { ...order, status: targetStatus }, env, timeoutMs: 4000 });
        if (res.success) {
          updateFields.s3SyncStatus = 'synced';
          updateFields.s3OrderId = res.s3OrderId;
          updateFields.s3SyncedAt = res.syncedAt;
          Object.assign(updateFields, s3LinkFields(res));
          s3SyncResult = res;
        }
      } catch (s3Err) {
        console.warn('[Worker Transition S3 Warning]', s3Err.message);
      }
    }
  }

  if (hasFirestore) {
    await commitWrites(env, [
      updateWrite(env, `orders/${orderId}`, updateFields, Object.keys(updateFields))
    ]);
  } else {
    Object.assign(order, updateFields);
  }

  await logAuditEvent(env, {
    actor: user,
    action: 'order_transition',
    resource: 'orders',
    resourceId: orderId,
    details: { fromStatus: currentStatus, toStatus: targetStatus, note },
    request
  });

  return json(request, env, {
    success: true,
    orderId,
    previousStatus: currentStatus,
    status: targetStatus,
    statusHistory,
    s3SyncResult,
    s3InvoiceResult,
    restockRequired: updateFields.s3RestockRequired === true,
    ...(updateFields.s3RestockLines ? { restockLines: updateFields.s3RestockLines } : {})
  });
}

async function cancelOrder(request, env, user, orderId) {
  const hasFirestore = isFirestoreConfigured(env);
  let order = null;
  if (hasFirestore) {
    order = await getDocument(env, `orders/${orderId}`);
  } else {
    order = devOrdersStore.get(orderId);
  }
  if (!order || order.userId !== user.sub) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');
  if (!['pending', 'confirmed'].includes(order.status)) throw new ApiError(409, 'order_not_cancellable', 'Đơn hàng không thể hủy ở trạng thái hiện tại.');
  
  if (hasFirestore) {
    await commitWrites(env, [updateWrite(env, `orders/${orderId}`, {
      status: 'cancelled',
      updatedAt: new Date()
    }, ['status', 'updatedAt'])]);
  } else {
    order.status = 'cancelled';
    order.updatedAt = new Date();
    devOrdersStore.set(orderId, order);
  }
  return json(request, env, { success: true, orderId });
}

// Màn VietQR hỏi định kỳ: đơn đã được SePay (hoặc nhân viên) xác nhận thanh toán chưa.
// Chỉ chủ đơn đọc được; chỉ trả trạng thái, không trả dữ liệu khác của đơn.
async function getOrderPaymentStatus(request, env, user, orderId) {
  const order = isFirestoreConfigured(env) ? await getDocument(env, `orders/${orderId}`) : devOrdersStore.get(orderId);
  if (!order || order.userId !== user.sub) throw new ApiError(404, 'order_not_found', 'Không tìm thấy đơn hàng.');
  return json(request, env, {
    success: true,
    orderId,
    paymentStatus: order.paymentStatus || 'unpaid',
    paidAt: order.paidAt || null,
    underpaid: order.sepayUnderpaid === true
  });
}

async function listOrders(request, env, user) {
  const hasFirestore = isFirestoreConfigured(env);
  let orders = [];
  if (hasFirestore) {
    try {
      const results = await runQuery(env, {
        from: [{ collectionId: 'orders' }],
        where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: user.sub } } }
      });
      orders = results.map(doc => ({ id: doc.id, ...doc }));
    } catch (err) {
      console.warn('[Worker Orders] Query error:', err);
    }
  } else {
    for (const [id, ord] of devOrdersStore.entries()) {
      if (ord.userId === user.sub) {
        orders.push({ id, ...ord });
      }
    }
  }
  orders.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return json(request, env, { success: true, orders });
}

const memoryRateLimits = new Map();

export function clearMemoryRateLimits() {
  memoryRateLimits.clear();
}

function checkMemoryRateLimit(userId, maxRequests = 10, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const timestamps = (memoryRateLimits.get(userId) || []).filter(t => now - t < windowMs);
  if (timestamps.length >= maxRequests) {
    return false;
  }
  timestamps.push(now);
  memoryRateLimits.set(userId, timestamps);
  if (memoryRateLimits.size > 2000) {
    for (const [k, v] of memoryRateLimits.entries()) {
      if (v.every(t => now - t >= windowMs)) memoryRateLimits.delete(k);
    }
  }
  return true;
}

async function checkSkinQuota(env, user) {
  const hasFirestore = Boolean(env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY);
  if (hasFirestore) {
    try {
      const quotaPath = `users/${user.sub}/private/aiUsage`;
      const quota = await getDocument(env, quotaPath);
      const today = new Date().toISOString().slice(0, 10);
      const count = quota?.date === today ? Number(quota.count || 0) : 0;
      if (count >= 10) throw new ApiError(429, 'daily_limit', 'Bạn đã hết 10 lượt phân tích da hôm nay.');
      await commitWrites(env, [updateWrite(env, quotaPath, { date: today, count: count + 1, updatedAt: new Date() })]);
      return;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      console.warn('[SkinID Quota] Firestore quota check failed, falling back to memory rate limiter:', err?.message);
    }
  }
  // Fail-safe in-Worker sliding window rate limit:
  // In development / local testing, allow up to 50 requests/10min so devs/testers can test freely.
  // In production, allow 10 requests / 10 minutes to protect key against spam.
  const isDev = Boolean(env.IS_LOCAL_DEV === 'true' || env.NODE_ENV === 'development' || !env.ENVIRONMENT || env.ENVIRONMENT === 'development');
  const maxRequests = isDev ? 50 : 10;
  if (!checkMemoryRateLimit(user.sub, maxRequests, 10 * 60 * 1000)) {
    throw new ApiError(429, 'rate_limited', 'Bạn đang thao tác quá nhanh hoặc đã đạt giới hạn tạm thời. Vui lòng thử lại sau ít phút.');
  }
}

function validateImages(payload) {
  if (!Array.isArray(payload?.images) || payload.images.length !== 3) {
    throw new ApiError(400, 'invalid_images', 'Cần đúng 3 ảnh khuôn mặt.');
  }
  let totalBytes = 0;
  const images = payload.images.map((rawImage, index) => {
    if (typeof rawImage !== 'string') throw new ApiError(400, 'invalid_image', `Ảnh #${index + 1} không hợp lệ.`);
    const cleanImage = rawImage.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanImage)) throw new ApiError(400, 'invalid_image', `Ảnh #${index + 1} không hợp lệ.`);
    const bytes = Math.floor(cleanImage.length * 3 / 4);
    if (bytes > 4 * 1024 * 1024) throw new ApiError(413, 'image_too_large', `Ảnh #${index + 1} vượt quá 4 MB.`);
    totalBytes += bytes;
    return cleanImage;
  });
  if (totalBytes > 10 * 1024 * 1024) throw new ApiError(413, 'images_too_large', 'Tổng dung lượng ảnh vượt quá 10 MB.');
  return { images, skinType: String(payload.skinType || 'Chưa xác định').slice(0, 80) };
}

function analysisPrompt(skinType) {
  return `Bạn là chuyên gia phân tích da AI cấp chuyên viên da liễu. NGUYÊN TẮC BẮT BUỘC:
1. BẠN PHẢI KIỂM TRA 3 BỨC ẢNH CÓ PHẢI LÀ KHUÔN MẶT NGƯỜI RÕ RÀNG HAY KHÔNG.
Nếu ảnh là đồ vật, thú cưng, ảnh tối đen hoặc KHÔNG CÓ MẶT NGƯỜI RÕ RÀNG, BẠN PHẢI TRẢ VỀ DUY NHẤT:
{"isNotFace": true, "reason": "No human face detected"}

2. Nếu ĐÚNG LÀ KHUÔN MẶT NGƯỜI, hãy phân tích 3 bức ảnh khuôn mặt (chính diện, nghiêng trái 45°, nghiêng phải 45°) của khách hàng với thông tin tự khai: "${skinType}".
Chỉ trả về DUY NHẤT một chuỗi JSON thuần (không chứa markdown hay \`\`\`json), theo đúng cấu trúc sau:
{
  "isNotFace": false,
  "skinTypeSummary": "Phân loại da ngắn gọn (vd: Da hỗn hợp thiên dầu nhạy cảm)",
  "analysis3Angles": "Đánh giá chi tiết tình trạng da dựa trên 3 góc độ ảnh (khoảng 4-5 câu tiếng Việt, chuyên nghiệp)",
  "activeIngredients": ["Tên hoạt chất 1", "Tên hoạt chất 2", "Tên hoạt chất 3"],
  "overallGrade": "A",
  "overallGradeComment": "Nhận xét ngắn về tình trạng da",
  "skinConditions": [{"name": "Tên tình trạng", "severity": "Nhẹ", "location": "Má", "description": "Mô tả ngắn"}],
  "recoveryTimeline": "4-6 tuần",
  "healthScore": 75,
  "skinAge": 26,
  "moisture": 65,
  "elasticity": 70,
  "sebum": 85,
  "pigmentation": 45,
  "pores": 60,
  "eyeWrinkles": 70,
  "nasolabialFolds": 68,
  "redness": 62,
  "acneBacteria": 55,
  "texture": 66,
  "darkCircles": 60,
  "melasma": 50,
  "detailedAdvice": {
    "moisture": {"why": "Giải thích chỉ số dựa trên ảnh", "shouldDo": "Lời khuyên nên làm", "avoid": "Điều cần tránh"},
    "sebum": {"why": "Giải thích chỉ số dựa trên ảnh", "shouldDo": "Lời khuyên nên làm", "avoid": "Điều cần tránh"},
    "pores": {"why": "Giải thích chỉ số dựa trên ảnh", "shouldDo": "Lời khuyên nên làm", "avoid": "Điều cần tránh"},
    "pigmentation": {"why": "Giải thích chỉ số dựa trên ảnh", "shouldDo": "Lời khuyên nên làm", "avoid": "Điều cần tránh"},
    "elasticity": {"why": "Giải thích chỉ số dựa trên ảnh", "shouldDo": "Lời khuyên nên làm", "avoid": "Điều cần tránh"}
  }
}
Mọi chỉ số là số nguyên từ 0 đến 100. Tất cả nội dung phải bằng tiếng Việt.`;
}

function validateAnalysis(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new ApiError(502, 'invalid_ai_response', 'Gemini không trả về dữ liệu hợp lệ.');
  }
  const cleanJson = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
  let value;
  try {
    value = JSON.parse(cleanJson);
  } catch {
    throw new ApiError(502, 'invalid_ai_response', 'Kết quả phân tích không hợp lệ, vui lòng thử lại.');
  }

  if (!value || typeof value !== 'object') {
    throw new ApiError(502, 'invalid_ai_response', 'Gemini không trả về dữ liệu hợp lệ.');
  }
  if (value.isNotFace === true || value.isNotFace === 'true') {
    return { isNotFace: true, reason: String(value.reason || 'No human face detected') };
  }
  if (!value.skinTypeSummary || !value.analysis3Angles) {
    throw new ApiError(502, 'invalid_ai_response', 'Kết quả phân tích thiếu trường bắt buộc.');
  }

  const defaultMetrics = {
    healthScore: 72, skinAge: 26, moisture: 60, elasticity: 65, sebum: 65,
    pigmentation: 50, pores: 60, eyeWrinkles: 65, nasolabialFolds: 65,
    redness: 50, acneBacteria: 50, texture: 65, darkCircles: 55, melasma: 50
  };

  for (const [key, defaultVal] of Object.entries(defaultMetrics)) {
    const rawNum = Number(value[key]);
    value[key] = Number.isFinite(rawNum) ? Math.max(0, Math.min(100, Math.round(rawNum))) : defaultVal;
  }

  if (!Array.isArray(value.activeIngredients)) {
    value.activeIngredients = typeof value.activeIngredients === 'string' ? [value.activeIngredients] : ['Niacinamide', 'Hyaluronic Acid'];
  }
  if (!Array.isArray(value.skinConditions)) {
    value.skinConditions = [];
  }
  if (!value.overallGrade) value.overallGrade = 'B';
  if (!value.overallGradeComment) value.overallGradeComment = 'Làn da ở mức ổn định, cần duy trì chu trình chăm sóc.';
  if (!value.recoveryTimeline) value.recoveryTimeline = '4-6 tuần';
  if (!value.detailedAdvice || typeof value.detailedAdvice !== 'object') value.detailedAdvice = null;

  return value;
}

const GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-1.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-flash-latest'
];

function isRetryableGeminiError(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function callGeminiWithFallback(env, prompt, images) {
  let lastError = null;
  const apiBase = (env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  for (const model of GEMINI_MODELS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);
      const response = await fetch(`${apiBase}/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              ...images.map(data => ({ inlineData: { mimeType: 'image/jpeg', data } }))
            ]
          }],
          generationConfig: { temperature: 0.1, topP: 0.8, responseMimeType: 'application/json' }
        }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (response.ok) {
        const payload = await response.json();
        const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) return { rawText, model };
      }

      const errJson = await response.json().catch(() => ({}));
      const geminiMsg = errJson?.error?.message || `HTTP ${response.status}`;
      const errReason = errJson?.error?.details?.[0]?.reason || errJson?.error?.status || '';
      console.error(`[SkinID Gemini] Error from model ${model} (${response.status}):`, errJson);

      // Specific error handling for API key issues
      if (response.status === 401 || response.status === 403 || errReason === 'API_KEY_INVALID' || geminiMsg.toLowerCase().includes('api key')) {
        throw new ApiError(503, 'gemini_key_invalid', `Khóa API Gemini chưa hợp lệ hoặc chưa được cấu hình đúng trên hệ thống (${geminiMsg}).`);
      }

      // Specific error handling for Quota / Rate limits
      if (response.status === 429 || errReason === 'RESOURCE_EXHAUSTED' || geminiMsg.toLowerCase().includes('quota')) {
        lastError = new ApiError(429, 'gemini_quota_exhausted', 'Hạn mức (quota) Gemini của hệ thống đã tạm thời đạt giới hạn. Vui lòng thử lại sau ít phút.');
        console.warn(`[SkinID Gemini] Model ${model} quota exhausted, trying next model...`);
        continue;
      }

      // Specific error handling for Region / Geolocation restrictions
      if (geminiMsg.toLowerCase().includes('location is not supported') || errReason === 'FAILED_PRECONDITION') {
        lastError = new ApiError(400, 'gemini_location_error', `Vị trí máy chủ tạm thời chưa được Google AI hỗ trợ (${geminiMsg}). Cloudflare Smart Placement đang tối ưu định tuyến, vui lòng nhấn thử lại.`);
        console.warn(`[SkinID Gemini] Model ${model} location blocked, trying next model...`);
        continue;
      }

      if (isRetryableGeminiError(response.status)) {
        console.warn(`[SkinID Gemini] Model ${model} returned retryable status ${response.status}, trying fallback...`);
        lastError = new Error(`Model ${model} returned ${response.status}`);
        continue;
      }

      // If non-retryable for this specific model (e.g. 404 not found in region), try next model before failing
      lastError = new ApiError(400, 'gemini_error', `Không thể hoàn tất phân tích da (${geminiMsg}).`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'gemini_key_invalid') throw err;
        lastError = err;
      } else {
        console.warn(`[SkinID Gemini] Error with model ${model}:`, err.message);
        lastError = err;
      }
    }
  }

  if (lastError instanceof ApiError) throw lastError;
  throw new ApiError(503, 'gemini_unavailable', 'Dịch vụ phân tích AI đang bận hoặc tạm thời gián đoạn, vui lòng thử lại sau ít phút.');
}

async function analyzeSkin(request, env, user) {
  if (!env.GEMINI_API_KEY) throw new ApiError(503, 'gemini_not_configured', 'Backend chưa được cấu hình Gemini API key.');
  const input = validateImages(await request.json());
  await checkSkinQuota(env, user);
  const prompt = analysisPrompt(input.skinType);
  const { rawText } = await callGeminiWithFallback(env, prompt, input.images);
  const analysis = validateAnalysis(rawText);
  return json(request, env, { success: true, analysis });
}

async function deleteUser(request, env, user, uid) {
  assertStaffRole(user, ['super_admin', 'admin']);
  if (!uid || uid === user.sub) throw new ApiError(400, 'invalid_user', 'Không thể xóa tài khoản này.');
  const orders = await runQuery(env, {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: uid } } }
  });
  const nestedCollections = ['skinReports', 'commerce', 'private', 'addresses', 'wishlist', 'activities'];
  const nestedDocuments = (await Promise.all(nestedCollections.map(collection => listDocuments(env, `users/${uid}/${collection}`)))).flat();
  const writes = [
    ...orders.map(order => ({ delete: order.name })),
    ...nestedDocuments.map(document => ({ delete: document.name })),
    { delete: documentName(env, `users/${uid}`) }
  ];
  for (let index = 0; index < writes.length; index += 450) await commitWrites(env, writes.slice(index, index + 450));
  await deleteFirebaseUser(env, uid);

  await logAuditEvent(env, {
    actor: user,
    action: 'delete_user',
    resource: 'users',
    resourceId: uid,
    details: { deletedOrders: orders.length },
    request
  });

  return json(request, env, { success: true, uid, deletedOrders: orders.length });
}

async function listStaff(request, env, user) {
  assertStaffRole(user, ['super_admin', 'admin']);
  const hasFirestore = isFirestoreConfigured(env);
  let staffList = [];
  if (hasFirestore) {
    try {
      const allUsers = await listDocuments(env, 'users');
      staffList = allUsers
        .filter(u => u.role && u.role !== 'customer')
        .map(u => ({
          uid: u.id,
          email: u.email || '',
          name: u.name || u.displayName || '',
          role: u.role,
          updatedAt: u.updatedAt || u.createdAt || null
        }));
    } catch (err) {
      console.warn('[Worker listStaff Warning]', err.message);
    }
  }
  const emailLower = String(user?.email || '').toLowerCase();
  if (isUserSuperAdmin(user) && !staffList.some(s => s.email?.toLowerCase() === emailLower)) {
    staffList.unshift({
      uid: user.sub,
      email: user.email || '',
      name: user.name || 'Super Admin',
      role: 'super_admin',
      updatedAt: new Date().toISOString()
    });
  }
  return json(request, env, { success: true, staff: staffList });
}

async function assignStaffRole(request, env, user) {
  assertStaffRole(user, ['super_admin']);
  const payload = await request.json().catch(() => {
    throw new ApiError(400, 'invalid_json', 'Dữ liệu gửi lên không hợp lệ.');
  });
  const targetUid = String(payload.uid || '').trim();
  const newRole = String(payload.role || '').trim().toLowerCase();

  if (!targetUid) {
    throw new ApiError(400, 'missing_uid', 'Thiếu mã người dùng (UID).');
  }
  if (!VALID_ROLES.includes(newRole)) {
    throw new ApiError(400, 'invalid_role', `Vai trò "${newRole}" không hợp lệ. Cho phép: ${VALID_ROLES.join(', ')}`);
  }

  const now = new Date();
  const hasFirestore = isFirestoreConfigured(env);

  if (hasFirestore) {
    try {
      if (typeof setFirebaseCustomUserClaims === 'function') {
        await setFirebaseCustomUserClaims(env, targetUid, {
          role: newRole,
          admin: ['super_admin', 'admin'].includes(newRole)
        });
      }
    } catch (err) {
      console.warn('[Worker setCustomClaims Warning]', err.message);
    }

    const patch = {
      role: newRole,
      updatedAt: now
    };
    await commitWrites(env, [
      updateWrite(env, `users/${targetUid}`, patch, ['role', 'updatedAt'])
    ]);
  }

  await logAuditEvent(env, {
    actor: user,
    action: 'assign_role',
    resource: 'staff',
    resourceId: targetUid,
    details: { assignedRole: newRole },
    request
  });

  return json(request, env, { success: true, uid: targetUid, role: newRole });
}

async function listAuditLogs(request, env, user) {
  assertStaffRole(user, ['super_admin', 'admin']);
  const hasFirestore = isFirestoreConfigured(env);
  let logs = [];
  if (hasFirestore) {
    try {
      const docs = await listDocuments(env, 'auditLogs');
      logs = docs.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 100);
    } catch (err) {
      console.warn('[Worker listAuditLogs Warning]', err.message);
    }
  } else {
    logs = devAuditLogs.slice(0, 100);
  }
  return json(request, env, { success: true, logs });
}

async function recordClientAuditLog(request, env, user) {
  assertStaffRole(user, ['super_admin', 'admin', 'editor', 'marketing', 'sales', 'dermatologist', 'warehouse']);
  const payload = await request.json().catch(() => ({}));
  const action = String(payload.action || 'client_action').slice(0, 80);
  const resource = String(payload.resource || 'general').slice(0, 80);
  const resourceId = String(payload.resourceId || '').slice(0, 120);
  const details = typeof payload.details === 'object' && payload.details ? payload.details : {};

  const entry = await logAuditEvent(env, {
    actor: user,
    action,
    resource,
    resourceId,
    details,
    request
  });

  return json(request, env, { success: true, logId: entry.id });
}

// items query: "productId:qty,productId:qty" (max 50 lines, qty 1–20 like checkout).
async function checkS3Coupon(env, url) {
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase().slice(0, 64);
  if (!code) return { success: true, found: false };
  const lines = String(url.searchParams.get('items') || '').split(',').slice(0, 50).map(part => {
    const [id, qty] = part.split(':');
    return { id: decodeURIComponent(id || '').trim().slice(0, 160), quantity: Math.min(20, Math.max(1, Math.floor(Number(qty) || 1))) };
  }).filter(line => line.id);
  const { status, body } = await getS3StorefrontProducts({ env });
  const social = typeof getSocialVoucher === 'function' ? getSocialVoucher(code) : null;
  if (social) {
    const cartItems = lines.map(line => {
      const s3Id = Number(/^s3-(\d+)$/.exec(line.id)?.[1] || bundledProducts.get(line.id)?.s3ProductId || 0);
      const row = status === 200 ? body.products.find(product => product.s3ProductId === s3Id) : null;
      return { unitPrice: Number(row?.price ?? bundledProducts.get(line.id)?.price ?? 0) || 0, quantity: line.quantity };
    });
    const subtotal = cartItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    const result = await evaluateSocialVoucher({
      env,
      code,
      phone: url.searchParams.get('phone'),
      items: cartItems,
      hasPreviousOrder: phone => hasPreviousWebOrder(env, { phone })
    });
    return result.ok
      ? { success: true, found: true, valid: true, code, discount: result.discount, subtotal, name: social.name, message: `Áp dụng thành công mã ${code}: giảm 50% cho 1 sản phẩm!` }
      : { success: true, found: true, valid: false, code, message: result.message };
  }
  const feed = status === 200 ? new Map(body.products.map(row => [row.s3ProductId, row])) : null;
  const items = lines.map(line => {
    const s3Id = Number(/^s3-(\d+)$/.exec(line.id)?.[1] || bundledProducts.get(line.id)?.s3ProductId || 0);
    const row = feed?.get(s3Id);
    const price = Number(row?.price ?? bundledProducts.get(line.id)?.price ?? 0);
    const unitPrice = Number.isFinite(price) ? price : 0;
    return { s3ProductId: s3Id, categoryId: row?.categoryId, lineTotal: unitPrice * line.quantity, quantity: line.quantity, unitPrice, catalogBrand: (bundledProducts.get(line.id) || bundledByS3Id.get(s3Id))?.brand };
  });
  const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const result = await resolveS3Voucher({ env, code, cart: { subtotal, items } });
  if (!result) return { success: true, found: false };
  if (result.ok) {
    const brandOf = makeBrandResolver(feed);
    const limitCheck = checkS3VoucherBrandLimits({ code, lines: items.map(item => ({ brand: brandOf(item.catalogBrand, item.categoryId), quantity: item.quantity })) });
    if (!limitCheck.ok) return { success: true, found: true, valid: false, code, message: limitCheck.message };
  }
  return result.ok
    ? { success: true, found: true, valid: true, code, discount: result.discount, subtotal, name: result.promotion.name, message: `Áp dụng thành công mã ${code}!` }
    : { success: true, found: true, valid: false, code, message: result.message };
}

// ========================================================
// MEDIA (ảnh banner admin upload) — lưu ở Cloudflare KV (binding MEDIA)
// ========================================================
const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const MEDIA_TYPES = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/avif': 'avif' };
const MEDIA_KEY_PATTERN = /^banners\/[a-z0-9]+-[a-f0-9]{8}\.(?:webp|jpg|png|avif)$/;

// The declared content type must match the file's own signature, so a renamed
// HTML/SVG file can never be stored and served back as an "image".
function sniffImageType(bytes) {
  const ascii = (start, end) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 12) === 'ftypavif' || ascii(4, 12) === 'ftypavis') return 'image/avif';
  return '';
}

async function uploadMedia(request, env, user) {
  assertStaffRole(user, ['admin']);
  if (!env.MEDIA) throw new ApiError(503, 'media_not_configured', 'Server chưa cấu hình kho lưu ảnh.');
  const declared = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = MEDIA_TYPES[declared];
  if (!ext) throw new ApiError(415, 'unsupported_media_type', 'Chỉ nhận ảnh WebP, JPG, PNG hoặc AVIF.');
  const body = new Uint8Array(await request.arrayBuffer());
  if (!body.length) throw new ApiError(400, 'empty_file', 'File ảnh trống.');
  if (body.length > MEDIA_MAX_BYTES) throw new ApiError(413, 'file_too_large', 'Ảnh tối đa 5MB.');
  if (sniffImageType(body) !== declared) throw new ApiError(415, 'unsupported_media_type', 'File không phải ảnh hợp lệ.');
  const key = `banners/${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}.${ext}`;
  await env.MEDIA.put(key, body, { metadata: { contentType: declared, size: body.length, uploadedBy: String(user.sub || user.user_id || '') } });
  await logAuditEvent(env, { actor: user, action: 'media.upload', resource: 'media', resourceId: key, details: { size: body.length, contentType: declared }, request }).catch(() => undefined);
  const origin = new URL(request.url).origin;
  return json(request, env, { success: true, key, url: `${origin}/api/media/${key}` });
}

async function serveMedia(request, env, key) {
  if (!MEDIA_KEY_PATTERN.test(key) || !env.MEDIA) return new Response('Not found', { status: 404 });
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cached = await cache?.match(request);
  if (cached) return cached;
  const { value, metadata } = await env.MEDIA.getWithMetadata(key, { type: 'arrayBuffer' });
  if (!value) return new Response('Not found', { status: 404 });
  // Keys are never reused, so the file behind a URL never changes.
  const response = new Response(value, {
    headers: {
      'content-type': MEDIA_TYPES[metadata?.contentType] ? metadata.contentType : 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff'
    }
  });
  await cache?.put(request, response.clone());
  return response;
}

async function handleApi(request, env, ctx) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/api/health') return json(request, env, { success: true, service: 'skinid-api', status: 'ok' });
  // Public: check a voucher code against the S3 CTKM for the cart ("Áp dụng" button).
  // Prices come from the same S3 feed checkout uses; checkout re-evaluates on its own.
  // SePay: tiền vào tài khoản → tự xác nhận đơn chuyển khoản. Xác thực bằng API key
  // (header "Authorization: Apikey <SEPAY_API_KEY>"), không dùng phiên đăng nhập.
  if (request.method === 'POST' && url.pathname === '/api/webhooks/sepay') {
    if (!isFirestoreConfigured(env)) {
      return new Response(JSON.stringify({ success: false, message: 'Database chưa cấu hình.' }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    return handleSepayWebhook(request, env, { getDocument, runQuery, commitWrites, documentName, encodeFields });
  }
  const mediaMatch = url.pathname.match(/^\/api\/media\/(.+)$/);
  if (request.method === 'GET' && mediaMatch) return serveMedia(request, env, decodeURIComponent(mediaMatch[1]));
  if (request.method === 'GET' && url.pathname === '/api/coupons/s3') {
    return json(request, env, await checkS3Coupon(env, url));
  }
  // Public: storefront price/stock from S3 POS. Credentials stay on the server.
  if (request.method === 'GET' && url.pathname === '/api/products/s3') {
    const { status, body } = await getS3StorefrontProducts({ env });
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': status === 200 ? 'public, max-age=60' : 'no-store',
        ...corsHeaders(request, env)
      }
    });
  }
  const user = await authenticate(request, env);
  if (request.method === 'GET' && url.pathname === '/api/admin/integrations') {
    assertStaffRole(user, ['admin']);
    return json(request, env, { success: true, integrations: integrationStatus(env) });
  }
  if (request.method === 'POST' && url.pathname === '/api/admin/integrations/check') {
    assertStaffRole(user, ['admin']);
    const { service } = await request.json();
    const config = integrationStatus(env);
    if (service === 'firebase') {
      requiredFirebaseEnv(env);
      await getDocument(env, 'settings/system_config');
      return json(request, env, { success: true, service, status: 'connected' });
    }
    if (service === 's3') {
      if (!config.s3.configured) throw new ApiError(503, 's3_not_configured', 'Server chưa có thông tin xác thực S3 POS.');
      await getOrRefreshToken(getS3Config(env), (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }));
      return json(request, env, { success: true, service, status: 'connected', syncEnabled: config.s3.enabled });
    }
    throw new ApiError(400, 'invalid_service', 'Chỉ hỗ trợ kiểm tra Firebase hoặc S3.');
  }
  if (request.method === 'POST' && url.pathname === '/api/admin/media') return uploadMedia(request, env, user);
  if (request.method === 'GET' && url.pathname === '/api/orders') return listOrders(request, env, user);
  const paymentStatusMatch = url.pathname.match(/^\/api\/orders\/([A-Za-z0-9_-]{8,64})\/payment-status$/);
  if (request.method === 'GET' && paymentStatusMatch) return getOrderPaymentStatus(request, env, user, paymentStatusMatch[1]);
  if (request.method === 'POST' && url.pathname === '/api/orders') return createOrder(request, env, user, ctx);
  const s3ResyncMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/resync-s3$/);
  if (request.method === 'POST' && s3ResyncMatch) return resyncOrderToS3(request, env, user, decodeURIComponent(s3ResyncMatch[1]));
  const invoiceRetryMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/issue-invoice$/);
  if (request.method === 'POST' && invoiceRetryMatch) return reissueInvoiceForOrder(request, env, user, decodeURIComponent(invoiceRetryMatch[1]));
  const transitionMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/transition$/);
  if (request.method === 'POST' && transitionMatch) return transitionOrderStatus(request, env, user, decodeURIComponent(transitionMatch[1]));
  // Money writes go through the worker so they are validated and audited; the browser no
  // longer touches `paymentStatus` in Firestore directly.
  const paymentMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/payment$/);
  if (request.method === 'POST' && paymentMatch) return updateOrderPaymentStatus(request, env, user, decodeURIComponent(paymentMatch[1]));
  const orderMatch = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (request.method === 'PATCH' && orderMatch) return cancelOrder(request, env, user, decodeURIComponent(orderMatch[1]));
  if (request.method === 'POST' && url.pathname === '/api/analyze-skin') return analyzeSkin(request, env, user);
  if (request.method === 'GET' && url.pathname === '/api/admin/staff') return listStaff(request, env, user);
  if (request.method === 'POST' && url.pathname === '/api/admin/staff/roles') return assignStaffRole(request, env, user);
  if (request.method === 'GET' && url.pathname === '/api/admin/audit-logs') return listAuditLogs(request, env, user);
  if (request.method === 'POST' && url.pathname === '/api/admin/audit-logs') return recordClientAuditLog(request, env, user);
  const userMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (request.method === 'DELETE' && userMatch) return deleteUser(request, env, user, decodeURIComponent(userMatch[1]));
  throw new ApiError(404, 'not_found', 'Không tìm thấy API được yêu cầu.');
}


// ========================================================
// TECHNICAL SEO & EDGE DYNAMIC RENDERING (BCT & BOTS)
// ========================================================

const BOT_USER_AGENTS = new RegExp(
  'googlebot|bingbot|yandex|baiduspider|facebookexternalhit|facebot|twitterbot|rogerbot|linkedinbot|embedly|quora link preview|showyoubot|outbrain|pinterest|slackbot|vkShare|W3C_Validator|whatsapp|flipboard|tumblr|bitlybot|skypeuripreview|nuzzel|discordbot|google page speed|qwantify|bitrix link preview|xing-content-crawler|chrome-lighthouse|telegrambot|integration-test|zalo',
  'i'
);

function isBotRequest(request) {
  const ua = request.headers.get('User-Agent') || '';
  return BOT_USER_AGENTS.test(ua);
}

function handleRobotsTxt(url) {
  const robots = `# https://skinid.vn/robots.txt
# SkinID - Hệ thống Dược Mỹ Phẩm & Chăm Sóc Da Chuẩn Y Khoa
User-agent: *
Allow: /
Disallow: /admin
Disallow: /admin/
Disallow: /api/

Sitemap: ${url.origin}/sitemap.xml
`;
  return new Response(robots, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=86400, s-maxage=86400'
    }
  });
}

function handleSitemapXml(url) {
  const origin = url.origin;
  const today = new Date().toISOString().split('T')[0];

  const staticRoutes = [
    { loc: '/', priority: '1.0', changefreq: 'daily' },
    { loc: '/products', priority: '0.9', changefreq: 'daily' },
    { loc: '/skin-analysis', priority: '0.9', changefreq: 'weekly' },
    { loc: '/blog', priority: '0.8', changefreq: 'daily' },
    { loc: '/goc-cham-da', priority: '0.8', changefreq: 'weekly' },
    { loc: '/tin-tuc', priority: '0.7', changefreq: 'weekly' },
    { loc: '/tra-cuu-cong-bo', priority: '0.7', changefreq: 'monthly' },
    { loc: '/compliance', priority: '0.7', changefreq: 'monthly' },
    { loc: '/kiem-chung', priority: '0.7', changefreq: 'monthly' },
    // Bộ 6 chính sách website SkinID.vn nộp Bộ Công Thương
    { loc: '/chinh-sach-bao-mat', priority: '0.8', changefreq: 'monthly' },
    { loc: '/chinh-sach-van-chuyen', priority: '0.8', changefreq: 'monthly' },
    { loc: '/chinh-sach-doi-tra', priority: '0.8', changefreq: 'monthly' },
    { loc: '/chinh-sach-thanh-toan', priority: '0.8', changefreq: 'monthly' },
    { loc: '/dieu-khoan-giao-dich', priority: '0.8', changefreq: 'monthly' },
    { loc: '/quy-trinh-khieu-nai', priority: '0.8', changefreq: 'monthly' }
  ];

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';

  for (const route of staticRoutes) {
    xml += `  <url>
    <loc>${origin}${route.loc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>${route.changefreq}</changefreq>
    <priority>${route.priority}</priority>
  </url>\n`;
  }

  for (const product of SERVER_CATALOG) {
    const pLoc = `${origin}/products/${encodeURIComponent(product.id)}`;
    xml += `  <url>
    <loc>${pLoc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>\n`;
  }

  for (const article of (typeof SERVER_ARTICLES !== 'undefined' ? SERVER_ARTICLES : [])) {
    const aLoc = `${origin}/blog/${encodeURIComponent(article.id)}`;
    xml += `  <url>
    <loc>${aLoc}</loc>
    <lastmod>${article.date || today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>\n`;
  }

  xml += '</urlset>';

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600'
    }
  });
}


async function applyDynamicSeo(request, env, url, response) {
  const pathname = url.pathname;
  let targetProduct = null;

  // Check product route: /products/:id or query ?product=:id
  const productMatch = pathname.match(/^\/products\/([^/]+)$/);
  if (productMatch) {
    const rawId = decodeURIComponent(productMatch[1]);
    targetProduct = bundledProducts.get(rawId) || SERVER_CATALOG.find(p => p.slug === rawId || p.id === rawId);
    if (!targetProduct && env && isFirestoreConfigured(env)) {
      try {
        const remoteDoc = await getDocument(env, `products/${rawId}`);
        if (remoteDoc && remoteDoc.name) targetProduct = remoteDoc;
      } catch (err) {
        console.warn('[SkinID Edge SEO] Firestore lookup error for product:', rawId, err.message);
      }
    }
  } else if (url.searchParams.has('product')) {
    const pId = url.searchParams.get('product');
    targetProduct = bundledProducts.get(pId) || SERVER_CATALOG.find(p => p.slug === pId || p.id === pId);
    if (!targetProduct && env && isFirestoreConfigured(env)) {
      try {
        const remoteDoc = await getDocument(env, `products/${pId}`);
        if (remoteDoc && remoteDoc.name) targetProduct = remoteDoc;
      } catch (err) {
        console.warn('[SkinID Edge SEO] Firestore lookup error for product query:', pId, err.message);
      }
    }
  }

  if (targetProduct) {
    const title = `${targetProduct.name} - ${targetProduct.brand || 'Chính Hãng'} | SkinID Dược Mỹ Phẩm`;
    const desc = (targetProduct.uses || targetProduct.description || `Dược mỹ phẩm chính hãng ${targetProduct.name} của ${targetProduct.brand}. Tư vấn da liễu chuyên sâu tại SkinID.vn.`).slice(0, 160);
    const img = targetProduct.image ? (targetProduct.image.startsWith('http') ? targetProduct.image : `${url.origin}${targetProduct.image}`) : `${url.origin}/images/og-default.jpg`;
    const canonical = `${url.origin}/products/${targetProduct.slug || targetProduct.id}`;
    const price = Number(targetProduct.price) || 0;

    const schemaProduct = {
      "@context": "https://schema.org/",
      "@type": "Product",
      "name": targetProduct.name,
      "image": [img],
      "description": desc,
      "brand": {
        "@type": "Brand",
        "name": targetProduct.brand || "SkinID"
      },
      "offers": {
        "@type": "Offer",
        "url": canonical,
        "priceCurrency": "VND",
        "price": price,
        "availability": "https://schema.org/InStock",
        "itemCondition": "https://schema.org/NewCondition",
        "seller": {
          "@type": "Organization",
          "name": "CÔNG TY TNHH FIELDMAN"
        }
      }
    };

    const rewriter = new HTMLRewriter()
      .on('title', {
        element(el) {
          el.setInnerContent(title);
        }
      })
      .on('meta[name="description"]', {
        element(el) {
          el.setAttribute('content', desc);
        }
      })
      .on('head', {
        element(el) {
          el.append(`<link rel="canonical" href="${canonical}" />`, { html: true });
          el.append(`<meta property="og:title" content="${title}" />`, { html: true });
          el.append(`<meta property="og:description" content="${desc}" />`, { html: true });
          el.append(`<meta property="og:image" content="${img}" />`, { html: true });
          el.append(`<meta property="og:url" content="${canonical}" />`, { html: true });
          el.append(`<meta property="og:type" content="product" />`, { html: true });
          el.append(`<meta property="og:site_name" content="SkinID.vn" />`, { html: true });
          el.append(`<meta name="twitter:card" content="summary_large_image" />`, { html: true });
          el.append(`<meta name="twitter:title" content="${title}" />`, { html: true });
          el.append(`<meta name="twitter:description" content="${desc}" />`, { html: true });
          el.append(`<meta name="twitter:image" content="${img}" />`, { html: true });
          el.append(`<script type="application/ld+json">${JSON.stringify(schemaProduct)}</script>`, { html: true });
        }
      });

    return rewriter.transform(response);
  }

  // Check blog route: /blog/:id, /goc-cham-da/:id, or ?post=:id
  let targetArticle = null;
  const articlesList = typeof SERVER_ARTICLES !== 'undefined' ? SERVER_ARTICLES : [];
  const blogMatch = pathname.match(/^\/(?:blog|goc-cham-da)\/([^/]+)$/);
  if (blogMatch) {
    const rawPostId = decodeURIComponent(blogMatch[1]);
    targetArticle = bundledArticles.get(rawPostId) || articlesList.find(a => a.id === rawPostId);
    if (!targetArticle && env && isFirestoreConfigured(env)) {
      try {
        const remoteDoc = await getDocument(env, `blog_posts/${rawPostId}`);
        if (remoteDoc && remoteDoc.title) targetArticle = remoteDoc;
      } catch (err) {
        console.warn('[SkinID Edge SEO] Firestore lookup error for blog post:', rawPostId, err.message);
      }
    }
  } else if (url.searchParams.has('post')) {
    const pId = url.searchParams.get('post');
    targetArticle = bundledArticles.get(pId) || articlesList.find(a => a.id === pId);
    if (!targetArticle && env && isFirestoreConfigured(env)) {
      try {
        const remoteDoc = await getDocument(env, `blog_posts/${pId}`);
        if (remoteDoc && remoteDoc.title) targetArticle = remoteDoc;
      } catch (err) {
        console.warn('[SkinID Edge SEO] Firestore lookup error for blog post query:', pId, err.message);
      }
    }
  }

  if (targetArticle) {
    const title = `${targetArticle.title} | Cẩm nang Skincare Khoa học SkinID`;
    const desc = (targetArticle.excerpt || targetArticle.description || targetArticle.title).slice(0, 160);
    const img = targetArticle.image ? (targetArticle.image.startsWith('http') ? targetArticle.image : `${url.origin}${targetArticle.image}`) : `${url.origin}/images/og-default.jpg`;
    const canonical = `${url.origin}/blog/${targetArticle.id}`;
    const schemaArticle = {
      "@context": "https://schema.org",
      "@type": "Article",
      "headline": targetArticle.title,
      "description": desc,
      "image": [img],
      "datePublished": targetArticle.date || new Date().toISOString().split('T')[0],
      "author": {
        "@type": "Person",
        "name": targetArticle.author || "Chuyên gia Da liễu SkinID"
      },
      "publisher": {
        "@type": "Organization",
        "name": "SkinID.vn",
        "logo": {
          "@type": "ImageObject",
          "url": `${url.origin}/logo.png`
        }
      }
    };

    const rewriter = new HTMLRewriter()
      .on('title', {
        element(el) {
          el.setInnerContent(title);
        }
      })
      .on('meta[name="description"]', {
        element(el) {
          el.setAttribute('content', desc);
        }
      })
      .on('head', {
        element(el) {
          el.append(`<link rel="canonical" href="${canonical}" />`, { html: true });
          el.append(`<meta property="og:title" content="${title}" />`, { html: true });
          el.append(`<meta property="og:description" content="${desc}" />`, { html: true });
          el.append(`<meta property="og:image" content="${img}" />`, { html: true });
          el.append(`<meta property="og:url" content="${canonical}" />`, { html: true });
          el.append(`<meta property="og:type" content="article" />`, { html: true });
          el.append(`<meta property="og:site_name" content="SkinID.vn" />`, { html: true });
          el.append(`<meta name="twitter:card" content="summary_large_image" />`, { html: true });
          el.append(`<meta name="twitter:title" content="${title}" />`, { html: true });
          el.append(`<meta name="twitter:description" content="${desc}" />`, { html: true });
          el.append(`<meta name="twitter:image" content="${img}" />`, { html: true });
          el.append(`<script type="application/ld+json">${JSON.stringify(schemaArticle)}</script>`, { html: true });
        }
      });

    return rewriter.transform(response);
  }

  // Check policy route
  const policyMeta = POLICY_META_MAP[pathname];
  if (policyMeta) {
    const canonical = `${url.origin}${pathname}`;
    const rewriter = new HTMLRewriter()
      .on('title', {
        element(el) {
          el.setInnerContent(policyMeta.title);
        }
      })
      .on('meta[name="description"]', {
        element(el) {
          el.setAttribute('content', policyMeta.desc);
        }
      })
      .on('head', {
        element(el) {
          el.append(`<link rel="canonical" href="${canonical}" />`, { html: true });
          el.append(`<meta property="og:title" content="${policyMeta.title}" />`, { html: true });
          el.append(`<meta property="og:description" content="${policyMeta.desc}" />`, { html: true });
          el.append(`<meta property="og:url" content="${canonical}" />`, { html: true });
        }
      });
    return rewriter.transform(response);
  }

  return response;
}

function generateSitemapXml(request, env) {
  const origin = new URL(request.url).origin;
  const staticRoutes = [
    '',
    'products',
    'blog',
    'skin-analysis',
    'acie',
    'tra-cuu-cong-bo',
    'chinh-sach-bao-mat',
    'chinh-sach-van-chuyen',
    'chinh-sach-doi-tra',
    'chinh-sach-thanh-toan',
    'dieu-khoan-giao-dich',
    'quy-trinh-khieu-nai'
  ];

  staticRoutes.push(...Object.keys(POLICY_META_MAP).map(route => route.slice(1)).filter(route => !staticRoutes.includes(route)));
  const now = new Date().toISOString().split('T')[0];
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';

  for (const r of staticRoutes) {
    const loc = r ? `${origin}/${r}` : `${origin}/`;
    const priority = r === '' ? '1.0' : (r === 'products' ? '0.9' : '0.8');
    xml += `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>${priority}</priority>\n  </url>\n`;
  }

  for (const p of SERVER_CATALOG) {
    const slug = p.slug || p.id;
    xml += `  <url>\n    <loc>${origin}/products/${slug}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>\n`;
  }

  for (const a of (typeof SERVER_ARTICLES !== 'undefined' ? SERVER_ARTICLES : [])) {
    xml += `  <url>\n    <loc>${origin}/blog/${a.id}</loc>\n    <lastmod>${a.date || now}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>\n`;
  }

  xml += '</urlset>';

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600'
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env, ctx);
      if (url.pathname === '/sitemap.xml') return generateSitemapXml(request, env);
      if (url.pathname === '/robots.txt') return new Response(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /profile\nDisallow: /__preview\nDisallow: /api/\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const response = await env.ASSETS.fetch(request);
      if (request.method === 'GET' && response.status === 200 && response.headers.get('content-type')?.includes('text/html')) {
        return await applyDynamicSeo(request, env, url, response);
      }
      return response;
    } catch (error) {
      console.error('[SkinID Worker]', { code: error.code, message: error.message });
      const isExpected = error instanceof ApiError;
      return json(request, env, {
        success: false,
        code: isExpected ? error.code : 'internal',
        message: isExpected ? error.message : 'Hệ thống đang bận. Vui lòng thử lại sau ít phút.'
      }, isExpected ? error.status : 500);
    }
  }
};
