/**
 * S3 Retail Software Integration Service (ES3)
 * API host is m.es3.vn; the Fieldman back-office UI lives at fm.es3.vn.
 * (m.present.es3.vn and m.fm.es3.vn both fail TLS: the *.es3.vn certificate does not
 * cover them, so neither is a usable API host.)
 * Manages authentication, token caching, customer sync, order payload mapping, and resilient API dispatching.
 */

import { getS3Config } from '../app/env.js';

let cachedToken = null;
let tokenExpiresAt = 0;
let cachedAccount = '';

/**
 * Reset token cache (useful for tests)
 */
export function resetS3TokenCache() {
  cachedToken = null;
  tokenExpiresAt = 0;
  cachedAccount = '';
}

/**
 * Retrieve or refresh authentication token from S3 API
 * Endpoint: POST /Vision/Accounts/Login/v3
 */
export async function getOrRefreshToken(config, fetchFn = fetch) {
  const now = Date.now();
  const account = `${config.baseUrl}:${config.username}:${config.password}`;
  if (cachedToken && cachedAccount === account && now < tokenExpiresAt - 60000) {
    return cachedToken;
  }

  const baseUrl = (config.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  const loginUrl = `${baseUrl}/Vision/Accounts/Login/v3`;

  const response = await fetchFn(loginUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({
      Username: config.username,
      Password: config.password
    })
  });

  if (!response.ok) {
    throw new Error(`S3 Login HTTP ${response.status}: ${response.statusText}`);
  }

  const data = await response.json();
  const token = data.AuthenticationData?.AccessToken;
  if (!token) {
    throw new Error(`S3 Login failed: ${data.Message || 'No AccessToken returned'}`);
  }

  cachedToken = token;
  cachedAccount = account;
  // Tokens typically expire in 24h (86400s)
  tokenExpiresAt = now + 86400 * 1000;

  return cachedToken;
}

/**
 * Format a date the way S3 stores invoice dates.
 * "Tài liệu API tích hợp ES3 v1.4" documents "2024-11-20T14:06:45+07:00"; sending a UTC
 * "Z" timestamp instead makes S3 record the previous day for any invoice created before
 * 07:00 Vietnam time, so the sales report lands on the wrong date.
 * Vietnam has no daylight saving, so a fixed +07:00 offset is always correct.
 */
export function toS3InvoiceDate(date = new Date()) {
  const vietnamTime = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  return vietnamTime.toISOString().replace(/\.\d{3}Z$/, '+07:00');
}

/**
 * S3 answers a retried RequestId with code "01" and "Lỗi trùng requestId".
 * That is not a failure: RequestId is derived from the order id, so it proves this exact
 * order already holds an invoice. Treating it as ambiguous would block the order forever
 * and force an admin to reconcile an invoice that is already correct.
 */
export function isDuplicateRequestId(responseData = {}) {
  const code = String(responseData.code ?? '');
  const message = String(responseData.message || responseData.Message || '');
  return code === '01' && /trùng\s*requestid/i.test(message);
}

/**
 * Create or sync customer on S3 POS
 * Endpoint: POST /Vision/Customers/Search & POST /Vision/Customers
 */
export async function syncCustomerToS3({ customer, token, config = {}, fetchFn = fetch }) {
  const phone = String(customer?.phone || '').trim();
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');

  // 1. Search existing customer by phone if available
  if (phone) {
    try {
      const searchRes = await fetchFn(`${baseUrl}/Vision/Customers/Search`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ KeySearch: phone })
      });
      if (searchRes.ok) {
        const matches = await searchRes.json().catch(() => []);
        if (Array.isArray(matches) && matches.length > 0 && matches[0]?.Id) {
          return Number(matches[0].Id);
        }
      }
    } catch (err) {
      console.warn('[S3 Customer Search Warning]', err.message);
    }
  }

  if (!phone && !customer?.name) return 0;

  // 2. Create new customer if not found
  const custUrl = `${baseUrl}/Vision/Customers`;
  const fullName = String(customer.name || 'Khách hàng SkinID').trim();
  const nameParts = fullName.split(' ');
  const lastName = nameParts.length > 1 ? nameParts[0] : '';
  const firstName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : fullName;

  try {
    const res = await fetchFn(custUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        Id: 0,
        FirstName: firstName,
        LastName: lastName,
        BirthdayDay: 0,
        BirthdayMonth: 0,
        Email: customer.email || '',
        Company: 'SkinID Web Customer',
        Address: customer.address || '',
        Phone: phone,
        Mobile: phone,
        Fax: '',
        Notes: `Đăng ký từ SkinID.vn | SĐT: ${phone}`,
        Gender: 'M',
        City: 'Hồ Chí Minh',
        Country: 'VN',
        IsActive: true,
        IsCustomer: true,
        CustomerCategoryIds: ''
      })
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.Success && data.SingleData) {
        return Number(data.SingleData);
      }
    }
  } catch (err) {
    console.warn('[S3 Customer Create Warning]', err.message);
  }

  // Create returns Success:false / SingleData:0 when the phone already exists
  // (e.g. the search above raced or failed). Re-search before giving up, because
  // CustomerId 0 makes S3 reject the whole preorder/invoice with code 01.
  if (phone) {
    try {
      const retry = await fetchFn(`${baseUrl}/Vision/Customers/Search`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ KeySearch: phone })
      });
      if (retry.ok) {
        const matches = await retry.json().catch(() => []);
        if (Array.isArray(matches) && matches.length > 0 && matches[0]?.Id) {
          return Number(matches[0].Id);
        }
      }
    } catch (err) {
      console.warn('[S3 Customer Re-search Warning]', err.message);
    }
  }

  return 0;
}

/**
 * Split an order into the two amounts S3 keeps separately.
 *
 * "Tài liệu API tích hợp ES3 v1.4" defines them explicitly:
 *   TotalAmount   = "Tổng số tiền sản phẩm chưa áp dụng khuyến mãi, giảm giá"
 *   InvoiceAmount = "Tổng số tiền sau khi trừ khuyến mãi, giảm giá"
 *
 * So TotalAmount is the merchandise gross and InvoiceAmount is what the customer pays.
 * `order.total` already has the discount removed, which is why it may never stand in for
 * the gross: a missing `subtotal` used to file the discounted amount as the gross and the
 * S3 revenue report booked less merchandise than was actually sold. The order lines are
 * the authoritative source of the gross when `subtotal` is absent.
 */
export function invoiceTotals(order = {}) {
  const items = Array.isArray(order.items) ? order.items : [];
  const itemsGross = items.reduce((sum, item) => {
    const price = Number(item?.price ?? item?.unitPrice ?? 0);
    const quantity = Number(item?.quantity ?? 1);
    if (!Number.isFinite(price) || !Number.isFinite(quantity)) return sum;
    return sum + price * quantity;
  }, 0);

  const discount = Math.max(0, Number(order.discountAmount) || 0);
  const declaredSubtotal = Number(order.subtotal);
  const declaredTotal = Number(order.total);

  const net = Number.isFinite(declaredTotal) && declaredTotal > 0
    ? declaredTotal
    : Math.max(0, itemsGross - discount);

  let gross = Number.isFinite(declaredSubtotal) && declaredSubtotal > 0 ? declaredSubtotal : itemsGross;
  // Neither subtotal nor lines survived: rebuild the gross by adding the discount back to
  // the charged amount rather than reporting the net as the gross.
  if (!(gross > 0)) gross = net + discount;

  return { gross, net, discount };
}

/**
 * Spread an order-level voucher across invoice lines as per-line discount amounts.
 *
 * The e-invoice renders line-level "Discount" ("Mức giảm giá cho sản phẩm", ES3 v1.4
 * §Invoices/Save/v2 → Items), while InvoiceDiscount and the Promotion* block are
 * order-level fields that S3 subtracts on its own — carrying the voucher in more than
 * one of those charged it twice (632.000 - 133.000 - 133.000 = 366.000), and the
 * Promotion* block alone never printed a "Khuyến mãi" row on the issued draft.
 * Largest-remainder rounding keeps the allocations summing to the voucher exactly, so
 * the discounted lines always land on InvoiceAmount without rounding drift.
 */
export function allocateVoucherLines(sourceItems = [], discount = 0) {
  const lines = (Array.isArray(sourceItems) ? sourceItems : []).map(item => {
    const price = Number(item?.price ?? item?.unitPrice ?? 0);
    const quantity = Number(item?.quantity ?? 1);
    const gross = Number.isFinite(price) && Number.isFinite(quantity) ? price * quantity : 0;
    return gross > 0 ? gross : 0;
  });
  const voucher = Math.max(0, Math.round(Number(discount) || 0));
  if (!voucher || !lines.length) return lines.map(() => 0);

  const grossSum = lines.reduce((sum, value) => sum + value, 0);
  if (grossSum <= 0) return lines.map(() => 0);
  // A line must never be discounted past zero; the worker already clamps coupons to
  // the subtotal, so this cap only guards malformed orders.
  const capped = Math.min(voucher, grossSum);

  const raw = lines.map(gross => (capped * gross) / grossSum);
  const allocated = raw.map(value => Math.floor(value));
  let remainder = capped - allocated.reduce((sum, value) => sum + value, 0);
  const byFraction = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  let cursor = 0;
  while (remainder > 0) {
    allocated[byFraction[cursor % byFraction.length].index] += 1;
    remainder -= 1;
    cursor += 1;
  }
  return allocated;
}

/**
 * Map SkinID order to S3 PreOrder payload
 * Follows "Tài liệu API tích hợp ES3 v1.4" Section 8
 */
/**
 * Per-line VAT fields for an ES3 sales invoice line (`POST /Vision/Invoices/Save/v2` → `Items[]`).
 *
 * ES3 guidance: ProductVAT must carry the product's real tax rate ("0"/"5"/"8"/"10",
 * "KCT" for non-taxed goods) — the e-invoice renders the rate from this field, so a
 * "0" prints a 0% invoice. ProductVATTaxAmount is the tax EXTRACTED from the
 * VAT-inclusive line amount (net − net / (1 + rate)); when it is sent as 0 the
 * e-invoice still self-computes, but S3's own order details and tax reports then
 * disagree with the issued invoice. Totals are never changed by these fields —
 * they are informational extractions from VAT-inclusive prices.
 *
 * vatRates maps YS_ProductID → rate (number | "KCT"), sourced from the branch
 * catalog (fetchS3ProductCatalog). Missing product → "0"/0 (previous behaviour).
 */
export function mapLineVat(productId, lineNet, vatRates) {
  const rateInfo = typeof vatRates?.get === 'function' ? vatRates.get(productId) : vatRates?.[productId];
  const numericRate = Number(rateInfo);
  if (rateInfo === 'KCT') {
    return { ProductVAT: 'KCT', ProductVATTaxAmount: 0 };
  }
  if (Number.isFinite(numericRate) && numericRate > 0) {
    return {
      ProductVAT: String(numericRate),
      ProductVATTaxAmount: Math.round(lineNet * numericRate / (100 + numericRate))
    };
  }
  return { ProductVAT: '0', ProductVATTaxAmount: 0 };
}

/**
 * Per-line VAT fields for an ES3 preorder line (`POST /Vision/AddNewPreOrder/v2` → `PreOrderItems[]`).
 * Unlike `Invoices/Save/v2` (`ProductVAT` / `ProductVATTaxAmount`), ES3's preorder item DTO
 * names these two fields `VAT` and `VATTaxAmount`.
 */
export function mapPreOrderLineVat(productId, lineNet, vatRates) {
  const { ProductVAT, ProductVATTaxAmount } = mapLineVat(productId, lineNet, vatRates);
  return { VAT: ProductVAT, VATTaxAmount: ProductVATTaxAmount };
}

/** RequestId of the preorder for an order — also the key of API 5.13 (GetPreOrderResponse). */
export function preOrderRequestId(orderId) {
  return `SKINID-${String(orderId || '').trim().slice(0, 16) || Date.now()}`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * API 5.10 Order/Check: what S3 did with a RequestId. "Error" means S3 kept the RequestId
 * but created nothing, so the same RequestId can never succeed again (every resend is
 * answered "trùng requestId"). Returns "Success" | "Error" | null (unknown).
 */
export async function fetchS3RequestStatus({ token, config = {}, requestId, fetchFn = fetch }) {
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  try {
    const response = await fetchFn(`${baseUrl}/Vision/Order/Check/${encodeURIComponent(requestId)}`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
    });
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null);
    return data?.Status === 'Success' || data?.Status === 'Error' ? data.Status : null;
  } catch {
    return null;
  }
}

/**
 * Find the S3 promotion (CTKM) whose Code equals the web voucher code.
 * Endpoint: GET /Vision/Promotions/GetPromotionCanApplyToday (API 5.6, v1.5.2).
 *
 * S3 only carries a promotion onto the sales invoice / e-invoice when the preorder names
 * the CTKM by ID (PromotionIDs) and the invoice is created from that preorder
 * (InvoiceConfirmationCode). A voucher sent only as PromotionName/amount is a nameless
 * discount to S3. The shop declares each web voucher as a CTKM with the same Code.
 * Returns null when no CTKM matches or the list cannot be read.
 */
export async function findS3Promotion({ token, config = {}, customerId = 0, code, fetchFn = fetch }) {
  const wanted = String(code || '').trim().toUpperCase();
  if (!wanted) return null;
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  const branchId = Number(config?.branchId || 0);
  try {
    const response = await fetchFn(`${baseUrl}/Vision/Promotions/GetPromotionCanApplyToday?branchId=${branchId}&customerId=${Number(customerId) || 0}`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    const list = Array.isArray(data?.data) ? data.data : [];
    const match = list.find(item => String(item?.Code || '').trim().toUpperCase() === wanted);
    const id = Number(match?.ID);
    if (!match || !Number.isSafeInteger(id) || id <= 0) return null;
    return {
      id,
      code: String(match.Code),
      name: String(match.Name || match.Code),
      minimum: Number(match.MinimumCanApplyDiscount) || 0,
      raw: match
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the S3 preorder id (YS_PreOrderID) of a preorder we created.
 * Endpoint: GET /Vision/GetPreOrderResponse/{requestId} (API 5.13). AddNewPreOrder/v2
 * itself answers only {code, message}; the id appears here once S3 has processed it.
 * Returns 0 when it is not (yet) known.
 */
export async function fetchS3PreOrderId({ token, config = {}, requestId, fetchFn = fetch, attempts = 3, delayMs = 1500 }) {
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await sleep(delayMs);
    try {
      const response = await fetchFn(`${baseUrl}/Vision/GetPreOrderResponse/${encodeURIComponent(requestId)}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
      });
      if (!response.ok) continue;
      const data = await response.json().catch(() => null);
      const id = Number(data?.PreOrderId ?? data?.PreOrderID ?? 0);
      if (data?.Status === 'Success' && Number.isSafeInteger(id) && id > 0) return id;
      if (data?.Status === 'Error' && attempt === attempts - 1) return 0;
    } catch {
      // Retry: the preorder may still be queued on S3.
    }
  }
  return 0;
}

/**
 * Processing result of a sales invoice. Endpoint: GET /Vision/Order/Check/{requestId}
 * (API 5.10). Returns the YS_InvoiceID once S3 created the invoice, otherwise 0. S3 may
 * answer Error right after the POST while the invoice is still queued, so it is retried.
 */
export async function fetchS3InvoiceId({ token, config = {}, requestId, fetchFn = fetch, attempts = 3, delayMs = 1500 }) {
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await sleep(delayMs);
    try {
      const response = await fetchFn(`${baseUrl}/Vision/Order/Check/${encodeURIComponent(requestId)}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
      });
      if (!response.ok) continue;
      const data = await response.json().catch(() => null);
      const id = Number(data?.InvoiceId ?? 0);
      if (data?.Status === 'Success' && Number.isSafeInteger(id) && id > 0) return id;
    } catch {
      // Retry below.
    }
  }
  return 0;
}

/** Build the productId → tax-rate map handed to the mapping functions. */
export function buildVatRates(catalog) {
  return catalog
    ? new Map([...catalog].filter(([, entry]) => entry.vat !== null && entry.vat !== undefined).map(([id, entry]) => [id, entry.vat]))
    : null;
}

/** True when the voucher is a "Giảm giá món" CTKM, carried per line (Phụ lục B.3). */
export function isLinePromotion(order = {}) {
  return order.s3PromotionLevel === 'line' && Number(order.s3PromotionId) > 0;
}

/**
 * Per-line promotion of a "Giảm giá món" order: the per-unit discount and the
 * ProductPromotions JSON string S3 expects on the line (API 5.9 / 5.12).
 */
export function lineProductPromotion(order, item) {
  const unitDiscount = isLinePromotion(order) ? Math.max(0, Math.round(Number(item?.s3PromotionUnitDiscount) || 0)) : 0;
  const quantity = Number(item?.quantity || 1);
  if (!unitDiscount) return { unitDiscount: 0, ProductPromotions: "" };
  const code = String(order.s3PromotionCode || order.couponCode || '').trim();
  const name = String(order.s3PromotionName || code).trim();
  return {
    unitDiscount,
    ProductPromotions: JSON.stringify([{ Id: Number(order.s3PromotionId), Code: code, Name: name, DiscountValue: unitDiscount, Quantity: quantity }])
  };
}

/** Promotion fields shared by the preorder and the invoice created from it. */
function voucherPromotionFields(order, promotion) {
  if (isLinePromotion(order)) {
    // Line-level CTKM: the discount sits on the lines; only its ID rides here.
    return { PromotionName: "", PromotionAmount: 0, PromotionDiscount: "0", PromotionDiscountAmount: 0, PromotionIDs: [Number(order.s3PromotionId)] };
  }
  const voucherDiscount = Math.max(0, Number(order.discountAmount) || 0);
  const voucherLabel = String(order.couponCode || '').trim();
  const id = Number(promotion?.id || order.s3PromotionId || 0);
  const name = String(promotion?.name || order.s3PromotionName || '').trim();
  const minimum = Number(promotion?.minimum ?? order.s3PromotionMinimum ?? 0) || 0;
  return {
    PromotionName: voucherDiscount > 0 ? (name || `Voucher ${voucherLabel}`.trim()) : "",
    PromotionAmount: voucherDiscount > 0 ? minimum : 0,
    PromotionDiscount: voucherDiscount > 0 ? String(voucherDiscount) : "0",
    PromotionDiscountAmount: voucherDiscount,
    PromotionIDs: voucherDiscount > 0 && Number.isSafeInteger(id) && id > 0 ? [id] : []
  };
}

export function mapOrderToS3Payload(order, config, customerId = 0, vatRates = null, promotion = null) {
  const isBankTransfer = order.paymentMethod === 'bank_transfer';
  const orderId = String(order.id || order.orderId || '').trim();
  const branchId = Number(config.branchId || 9099);
  const cashierId = Number(config.cashierId || 16614);
  const totals = invoiceTotals(order);
  const voucherDiscount = Math.max(0, Number(order.discountAmount) || 0);
  const { PromotionIDs, ...promotionFields } = voucherPromotionFields(order, promotion);

  const linePromotion = isLinePromotion(order);
  const preOrderItems = (order.items || []).map((item, index) => {
    const unitPrice = Number(item.price || item.unitPrice || 0);
    const quantity = Number(item.quantity || 1);
    const { unitDiscount, ProductPromotions } = lineProductPromotion(order, item);
    const productId = Number(item.s3ProductId || item.skuNumber || 0);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new Error(`Chưa ánh xạ mã S3 cho sản phẩm ${item.productId || item.sku || item.name || index}.`);
    }
    const code = String(item.productCode || item.sku || '').trim();
    const rawName = String(item.name || item.productName || 'Sản phẩm SkinID').trim();
    const productName = code && !rawName.includes(code)
      ? `[${code}] ${rawName}`.slice(0, 200)
      : rawName.slice(0, 200);

    return {
      YS_ProductID: productId,
      QuantitySold: quantity,
      PriceSold: unitPrice,
      Discount: "0",
      Attributes: code ? `SKU: ${code}` : "",
      AttributeKey: "",
      ReferenceCode: 0,
      UnitCost: unitPrice,
      MultiUOMKey: "",
      PromotionsKey: "",
      ProductName: productName,
      UOMDisplay: "Cái",
      ImageUrl: item.imageUrl || "",
      YS_PreOrderItemID: 0,
      CurrentQuantityFree: 0,
      CurrentAmountFree: 0,
      TotalQuantityFree: 0,
      TotalAmountFree: 0,
      BaseUOMID: 0,
      UOMID: 0,
      ExchangedVal: 0,
      OriginalPrice: unitPrice,
      IsChangedPrice: false,
      UOMs: null,
      Promotions: null,
      ProductPromotions,
      ...mapPreOrderLineVat(productId, (unitPrice - unitDiscount) * quantity, vatRates)
    };
  });

  // S3 rejects the entire preorder with code 01 when CustomerID is 0.
  const resolvedCustomerId = Number(customerId || order.s3CustomerId || 0);
  if (!Number.isSafeInteger(resolvedCustomerId) || resolvedCustomerId <= 0) {
    throw new Error(`Không xác định được mã khách hàng S3 cho đơn ${orderId}.`);
  }

  return {
    PreOrder: {
      YS_PreOrderID: 0,
      Cashier: cashierId,
      CustomerID: resolvedCustomerId,
      // S3 subtracts InvoiceDiscount and PromotionDiscountAmount independently and only
      // renders the "Khuyến mãi" line on the e-invoice from the Promotion* block. The
      // voucher therefore rides in Promotion* alone: it shows up as a named discount and
      // is still deducted exactly once (632000 - 133000 = 499000). Splitting the same
      // amount across both fields charged it twice (632000 - 133000 - 133000 = 366000).
      InvoiceDiscount: 0,
      // v1.5.2: TotalAmount is after line promotions ("Giảm giá món"), before order-level ones.
      TotalAmount: linePromotion ? totals.net : totals.gross,
      InvoiceAmount: totals.net,
      CustomerReceived: order.paymentStatus === 'paid' ? totals.net : 0,
      Notes: `[SkinID Đơn: #${orderId.slice(0, 8)}] ${order.note || ''} | ${isBankTransfer ? 'Vietcombank 1063583549' : 'COD'}`.trim(),
      // The voucher is the S3 CTKM with the same Code when one exists (PromotionIDs below):
      // S3 then carries it onto the invoice made from this preorder and the e-invoice.
      ...promotionFields,
      NgayLayHang: null,
      HadChangedProductPrice: false,
      HadDiscountProduct: !linePromotion && Number(order.discountAmount || 0) > 0,
      VAT: 0,
      VATTaxAmount: 0
    },
    PreOrderPayments: [],
    // ID of the S3 CTKM behind the voucher: records the usage and lets the invoice made
    // from this preorder carry the promotion (S3: "áp dụng khuyến mãi từ đơn Đặt hàng").
    PromotionIDs,
    PreOrderItems: preOrderItems,
    StorefrontOrderID: 0,
    SelectedBranch: branchId,
    RequestId: preOrderRequestId(orderId)
  };
}

/**
 * Map SkinID order to S3 sales invoice payload (API 5.9, Invoices/Save/v2).
 *
 * With preOrderId (the S3 preorder this order created) the invoice is the delivery of
 * that preorder (InvoiceConfirmationCode): S3 completes the preorder and, as S3 support
 * confirmed, only then carries the CTKM onto the sales invoice and the e-invoice. The
 * voucher is then sent exactly like on the preorder — Promotion* block + PromotionIDs —
 * and not also as line discounts (it would be deducted twice). Without a preorder the
 * invoice stands alone and the voucher rides on line discounts as before.
 */
export function mapOrderToS3InvoicePayload(order, config, customerId = 0, vatRates = null, preOrderId = 0) {
  const linkedPreOrderId = Number(preOrderId) || 0;
  const fromPreOrder = Number.isSafeInteger(linkedPreOrderId) && linkedPreOrderId > 0;
  const isBankTransfer = order.paymentMethod === 'bank_transfer';
  const orderId = String(order.id || order.orderId || '').trim();
  const branchId = Number(config.branchId || 9099);
  const cashierId = Number(config.cashierId || 16614);
  const totals = invoiceTotals(order);
  const { gross, net: total, discount } = totals;
  const voucherLabel = String(order.couponCode || '').trim();
  const sourceItems = Array.isArray(order.items) ? order.items : [];
  if (!sourceItems.length) {
    throw new Error(`Đơn ${orderId} không có sản phẩm để xuất hoá đơn.`);
  }

  const linePromotion = isLinePromotion(order);
  // "Giảm giá món" is already per line (ProductPromotions); nothing to spread.
  const lineDiscounts = linePromotion ? sourceItems.map(() => 0) : allocateVoucherLines(sourceItems, discount);

  const items = sourceItems.map((item, index) => {
    const unitPrice = Number(item.price || item.unitPrice || 0);
    const quantity = Number(item.quantity || 1);
    const productId = Number(item.s3ProductId || item.skuNumber || 0);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new Error(`Chưa ánh xạ mã S3 cho sản phẩm ${item.productId || item.sku || item.name || index}.`);
    }
    const code = String(item.productCode || item.sku || '').trim();
    const rawName = String(item.name || item.productName || 'Sản phẩm SkinID').trim();
    const productName = code && !rawName.includes(code)
      ? `[${code}] ${rawName}`.slice(0, 200)
      : rawName.slice(0, 200);
    const lineDiscount = Math.max(0, Math.round(lineDiscounts[index] || 0));
    const { unitDiscount, ProductPromotions } = lineProductPromotion(order, item);
    // VAT is extracted from the amount after the voucher either way (Phụ lục B: an
    // order-level promotion is taken off before VAT); only where the voucher is shown
    // differs — line Discount for a standalone invoice, Promotion* when from a preorder.
    const lineNet = unitPrice * quantity - lineDiscount - unitDiscount * quantity;

    return {
      YS_ProductID: productId,
      QuantitySold: quantity,
      PriceSold: unitPrice,
      Discount: !fromPreOrder && lineDiscount > 0 ? String(lineDiscount) : "0",
      Attributes: code ? `SKU: ${code}` : "",
      AttributeKey: "",
      ReferenceCode: 0,
      UnitCost: unitPrice,
      MultiUOMKey: "",
      PromotionsKey: "",
      ProductName: productName,
      UOMDisplay: "Cái",
      ImageUrl: item.imageUrl || "",
      Promotions: null,
      ProductPromotions,
      ...mapLineVat(productId, lineNet, vatRates)
    };
  });

  // The S3 docs mark CustomerId as optional: "Nếu không có khách hàng được chọn =>
  // CustomerId = 0", so a walk-in order must not be blocked here.
  const resolvedCustomerId = Number(customerId || order.s3CustomerId || 0);
  if (!Number.isSafeInteger(resolvedCustomerId) || resolvedCustomerId < 0) {
    throw new Error(`Mã khách hàng S3 không hợp lệ cho đơn ${orderId}.`);
  }

  // S3 answers code "00" even when it silently drops the invoice, so the response
  // alone never proves anything was saved. The condition that actually decides it is
  // CompleteWithCOD: the docs restrict it to orders that carry a customer with a phone
  // and an address ("Trường này được áp dụng khi có chọn khách hàng..."). Sending
  // CompleteWithCOD: true together with CustomerId 0 for a walk-in produced code "00"
  // and no invoice at all — stock stayed put and neither S3's dashboard nor its order
  // list ever showed the sale. Sending CompleteWithCOD: false plus an explicit cash
  // PaymentOption created the invoice for real (stock 57 -> 56, 306.900 d visible in
  // S3). So COD is only used when we actually have a customer to attach it to.
  const canCompleteWithCod = !isBankTransfer && resolvedCustomerId > 0;
  const paymentOption = isBankTransfer
    ? Number(config.paymentOptionTransfer || 48797)
    : Number(config.paymentOptionCash || 48796);

  return {
    RequestId: `SKINID-INV-${orderId.slice(0, 16) || Date.now()}`,
    BranchId: branchId,
    Cashier: cashierId,
    CustomerId: resolvedCustomerId,
    InvoiceAmount: total,
    TotalAmount: linePromotion ? total : gross,
    // Standalone: the voucher rides on Items[].Discount (allocated above) so the e-invoice
    // prints a per-line "Giảm giá"; the Promotion* block stays empty, because S3 subtracts
    // it independently and sending both would deduct the voucher twice.
    // From a preorder: the voucher is the preorder's CTKM (Promotion* + PromotionIDs) and
    // the lines carry no discount. Either way the voucher name stays readable in Notes.
    InvoiceDiscount: "0",
    ...(fromPreOrder || linePromotion
      ? voucherPromotionFields(order)
      : { PromotionName: "", PromotionAmount: 0, PromotionDiscount: "0", PromotionDiscountAmount: 0, PromotionIDs: [] }),
    Notes: `[SkinID Đơn: #${orderId.slice(0, 8)}] ${order.note || ''}${voucherLabel ? ` | Voucher ${voucherLabel}` : ''} | ${isBankTransfer ? 'Vietcombank 1063583549' : 'COD'}`.trim(),
    CustomerReceived: total,
    ReferenceCode: 0,
    // Delivery of the preorder: S3 completes it and keeps its promotion (API 5.9).
    InvoiceConfirmationCode: fromPreOrder ? String(linkedPreOrderId) : "",
    DownPayment: 0,
    PreOrderId: 0,
    InvoiceDate: toS3InvoiceDate(),
    CompleteWithCOD: canCompleteWithCod,
    GetPrintReceipt: false,
    SendMailToCustomer: true,
    // CompleteWithCOD true requires Payments to be null; otherwise Payments must list
    // how the money was taken. Both walk-in and bank transfer therefore need an entry.
    Payments: canCompleteWithCod
      ? null
      : [{ PaymentOption: paymentOption, PaymentAmount: total }],
    Items: items,
    ManageRGBs: []
  };
}

/**
 * Page through the branch product list.
 * Endpoint: GET /Vision/Products/AllPageV2/{page}?pageSize=&branchId= (API 5.4, v1.5.2)
 *
 * v1.5.2 removed POST /Vision/Products/Inventories ("trùng chức năng API sản phẩm
 * Products/AllPageV2"), so this one list is the source for the product record, branch
 * stock (quantity_on_hand at branchId) and VAT. On error S3 answers {"Data":[],"Total":0}
 * with HTTP 200, so an empty first page is reported as null (unknown), never as "no
 * products".
 *
 * Returns the raw rows, or null when the list cannot be read.
 */
export async function fetchS3ProductRows({ token, config = {}, fetchFn = fetch, maxPages = 20, pageSize = 100 }) {
  const baseUrl = (config?.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
  const branchId = Number(config?.branchId || 0);
  const query = new URLSearchParams({ pageSize: String(pageSize), status: 'active' });
  if (branchId > 0) query.set('branchId', String(branchId));
  const rows = [];
  const seen = new Set();
  for (let page = 1; page <= maxPages; page += 1) {
    let data;
    try {
      const response = await fetchFn(`${baseUrl}/Vision/Products/AllPageV2/${page}?${query}`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json'
        }
      });
      if (!response.ok) return null;
      data = await response.json();
    } catch {
      return null;
    }
    const pageRows = Array.isArray(data?.Data) ? data.Data : [];
    if (!pageRows.length) {
      if (page === 1) return null;
      break;
    }
    for (const row of pageRows) {
      const id = Number(row?.id ?? row?.YS_ProductID);
      if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    const total = Number(data?.Total || 0);
    if (total && rows.length >= total) break;
    if (pageRows.length < pageSize) break;
  }
  return rows;
}

function rowId(row) {
  return Number(row?.id ?? row?.YS_ProductID);
}

function rowQuantity(row) {
  const quantity = Number(row?.quantity_on_hand ?? 0);
  return Number.isFinite(quantity) ? quantity : 0;
}

/**
 * Whether S3 deducts stock for this product.
 * AllPageV2 has no NoStockQuantity flag, and live data (branch 9099, 2026-11-30) returns
 * inventory=true for products that are genuinely sold out with quantity_on_hand 0 —
 * confirmed by the shop. So `inventory` cannot mark untracked products: every product is
 * treated as stock-managed and quantity_on_hand is the truth (0 = hết hàng).
 */
function rowTracksStock() {
  return true;
}

/**
 * Load the branch product catalog so an invoice can be checked before it is sent.
 *
 * This exists because S3 answers Save/v2 with code "00" even when the payload is
 * impossible to save. A live call carrying YS_ProductID 999999999 (no such product)
 * returned {"code":"00","message":"success"} and created nothing. Code "00" is an
 * unconditional acknowledgement, so the only way to catch a silently dropped invoice is
 * to check the data ourselves.
 *
 * Returns null when the catalog cannot be read; callers must treat that as "unknown"
 * and never as "valid", so a catalog outage cannot be mistaken for a clean bill.
 */
export async function fetchS3ProductCatalog({ token, config = {}, fetchFn = fetch, maxPages = 20 }) {
  const rows = await fetchS3ProductRows({ token, config, fetchFn, maxPages });
  if (!rows) return null;
  const catalog = new Map();
  for (const row of rows) {
    const id = rowId(row);
    catalog.set(id, {
      id,
      name: String(row?.name || ''),
      price: Number(row?.price || 0),
      // Thuế suất khai trên sản phẩm S3 ("0"/"5"/"8"/"10"/"KCT") — hóa đơn
      // điện tử lấy thuế suất từ ProductVAT của dòng, nên phải giữ nguyên.
      vat: row?.vat === undefined || row?.vat === null ? null : String(row.vat),
      quantityOnHand: rowQuantity(row),
      inventory: row?.inventory !== false,
      // Same shape as fetchS3Inventory, so the catalog doubles as the stock list.
      tracked: rowTracksStock(row),
      status: String(row?.status || '')
    });
  }
  return catalog;
}

/**
 * Read branch-scoped stock levels from AllPageV2 (quantity_on_hand at config.branchId —
 * the number S3 deducts from when an invoice saves).
 * Returns null when the list cannot be read, so callers treat an outage as unknown
 * instead of assuming stock exists.
 */
export async function fetchS3Inventory({ token, config = {}, fetchFn = fetch }) {
  const rows = await fetchS3ProductRows({ token, config, fetchFn });
  if (!rows) return null;
  const inventory = new Map();
  for (const row of rows) {
    const id = rowId(row);
    const status = String(row?.status || 'active');
    inventory.set(id, {
      id,
      name: String(row?.name || ''),
      quantityOnHand: rowQuantity(row),
      tracked: rowTracksStock(row),
      active: status !== 'inactive',
      status
    });
  }
  return inventory;
}

/**
 * Shape one AllPageV2 row for the public storefront. Only display fields leave the
 * server: no wholesale price, cost or internal attributes.
 */
export function toStorefrontS3Product(row) {
  const id = rowId(row);
  const quantityOnHand = Math.max(0, Math.floor(rowQuantity(row)));
  const tracked = rowTracksStock(row);
  const price = row?.price === null || row?.price === undefined ? null : Number(row.price);
  const vat = Number(row?.vat);
  return {
    s3ProductId: id,
    name: String(row?.name || ''),
    description: String(row?.description || ''),
    sku: String(row?.sku || ''),
    barcode: String(row?.code || ''),
    categoryId: Number(row?.category_id || 0),
    price: Number.isFinite(price) ? price : null,
    vat: Number.isFinite(vat) ? vat : 0,
    unit: String(row?.unit_name || ''),
    quantityOnHand: tracked ? quantityOnHand : null,
    inStock: tracked ? quantityOnHand > 0 : true,
    active: String(row?.status || 'active') !== 'inactive',
    image: String(row?.image || ''),
    updatedAt: row?.time_stamp ? String(row.time_stamp) : null
  };
}

export async function fetchS3StorefrontProducts({ token, config = {}, fetchFn = fetch }) {
  const rows = await fetchS3ProductRows({ token, config, fetchFn });
  return rows ? rows.map(toStorefrontS3Product) : null;
}

/**
 * Report invoice lines the branch cannot cover with on-hand stock.
 * Selling more than S3 holds either fails silently or leaves stock negative, so the
 * shortage is reported before anything is posted.
 */
export function findStockShortages(items = [], inventory) {
  if (!inventory) return [];
  const needed = new Map();
  for (const line of items) {
    const productId = Number(line?.YS_ProductID);
    const quantity = Number(line?.QuantitySold ?? 1);
    if (!Number.isSafeInteger(productId) || productId <= 0) continue;
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    needed.set(productId, (needed.get(productId) || 0) + quantity);
  }

  const shortages = [];
  for (const [productId, quantity] of needed) {
    const product = inventory.get(productId);
    if (!product || !product.tracked) continue;
    if (quantity > product.quantityOnHand) {
      shortages.push({
        productId,
        name: product.name,
        requested: quantity,
        available: product.quantityOnHand
      });
    }
  }
  return shortages;
}

/**
 * Build the stock that must go back when a delivered order is cancelled or returned.
 *
 * "Tài liệu API tích hợp ES3 v1.4" exposes eleven endpoints and none of them adjusts
 * stock or cancels an invoice, so this cannot be automated: once Save/v2 has deducted
 * stock the only way back is a manual stock adjustment (or a return) inside S3. The
 * caller records these lines on the order so somebody can do exactly that, instead of
 * the shortage being discovered at the next stock take.
 */
export function buildRestockLines(order = {}) {
  const items = Array.isArray(order.items) ? order.items : [];
  return items
    .map(item => {
      const productId = Number(item?.s3ProductId || item?.skuNumber || 0);
      const quantity = Number(item?.quantity || 0);
      if (!Number.isSafeInteger(productId) || productId <= 0) return null;
      if (!Number.isFinite(quantity) || quantity <= 0) return null;
      return {
        s3ProductId: productId,
        name: String(item?.name || item?.productName || item?.productId || productId),
        quantity
      };
    })
    .filter(Boolean);
}

/**
 * Compare invoice lines against the branch catalog.
 * Every line must reference a product that exists and is still active, because S3
 * discards an invoice containing an unknown product while still answering code "00".
 */
export function findInvoiceLineProblems(items = [], catalog) {
  if (!catalog) return [];
  const problems = [];
  for (const line of items) {
    const productId = Number(line?.YS_ProductID);
    const product = catalog.get(productId);
    if (!product) {
      problems.push(`Sản phẩm ${productId} không tồn tại trên S3`);
    } else if (product.status && product.status !== 'active') {
      problems.push(`Sản phẩm ${productId} đang ở trạng thái "${product.status}"`);
    }
  }
  return problems;
}

/**
 * Snapshot the on-hand quantity of each inventory-tracked product on the invoice.
 * Stock is the only externally visible proof that Save/v2 really saved something, so a
 * decrease after the call is treated as evidence and the absence of one as doubt.
 */
export function pickStockSnapshot(items = [], catalog) {
  if (!catalog) return null;
  const snapshot = new Map();
  for (const line of items) {
    const productId = Number(line?.YS_ProductID);
    const product = catalog.get(productId);
    if (!product || !product.inventory) continue;
    snapshot.set(productId, product.quantityOnHand);
  }
  return snapshot.size ? snapshot : null;
}

/**
 * True when any tracked product now holds less stock than the snapshot.
 * Only a decrease counts: S3 deducts stock when it saves an invoice, so identical
 * numbers mean the invoice was not saved (or the branch tracks no stock at all).
 */
export function stockDropped(snapshot, catalog) {
  if (!snapshot || !catalog) return false;
  for (const [productId, before] of snapshot) {
    const after = catalog.get(productId)?.quantityOnHand;
    if (Number.isFinite(after) && after < before) return true;
  }
  return false;
}

/**
 * Issue the sales invoice for a delivered order. Deducts stock once and raises the
 * e-invoice through whatever provider the branch has enabled in S3.
 * Never throws: the caller decides how to record an uncertain outcome.
 */
export async function issueInvoiceToS3({ orderId, order, env = {}, timeoutMs = 8000, fetchFn = fetch, verify = true }) {
  const config = getS3Config(env);
  if (!config.enabled) {
    return { success: false, skipped: true, reason: 's3_sync_disabled', s3InvoiceStatus: 'disabled' };
  }

  const normalizedOrder = { ...order, id: orderId || order.id || order.orderId };
  let dispatched = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const timedFetch = (url, options = {}) => fetchFn(url, { ...options, signal: controller.signal });

  try {
    // Validate product mappings before authenticating or creating a customer.
    // CustomerId only exists after syncCustomerToS3, so use a placeholder here.
    mapOrderToS3InvoicePayload(normalizedOrder, config, 1);
    const token = await getOrRefreshToken(config, timedFetch);
    const customerId = await syncCustomerToS3({
      customer: normalizedOrder.customer,
      token,
      config,
      fetchFn: timedFetch
    });

    // The order's S3 preorder: the invoice is created as its delivery, which is what
    // makes S3 carry the CTKM onto the e-invoice. Older orders lack s3PreOrderId, so it
    // is looked up by the preorder RequestId (API 5.13); not found → standalone invoice.
    let preOrderId = Number(normalizedOrder.s3PreOrderId) || 0;
    if (!preOrderId && normalizedOrder.s3SyncStatus === 'synced') {
      preOrderId = await fetchS3PreOrderId({ token, config, requestId: preOrderRequestId(normalizedOrder.id), fetchFn: timedFetch, attempts: 2, delayMs: 1000 });
    }

    let payload = mapOrderToS3InvoicePayload(normalizedOrder, config, customerId, null, preOrderId);
    const baseUrl = (config.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');

    // Pre-flight: read the branch catalog and refuse to post an invoice S3 would drop.
    // Save/v2 answers code "00" for an impossible payload, so without this check the
    // order would be recorded as invoiced while no invoice and no stock movement exist.
    let catalog = null;
    let stockBefore = null;
    let vatRates = null;
    if (verify) {
      catalog = await fetchS3ProductCatalog({ token, config, fetchFn: timedFetch });
      vatRates = buildVatRates(catalog);
      const lineProblems = findInvoiceLineProblems(payload.Items, catalog);
      if (lineProblems.length) {
        const problemMsg = lineProblems.join('; ');
        console.warn(`[S3 Invoice Pre-flight] Order #${normalizedOrder.id}:`, problemMsg);
        return {
          success: false,
          s3InvoiceStatus: 'needs_review',
          needsReview: true,
          error: `Không gửi được hoá đơn: ${problemMsg}`
        };
      }
      stockBefore = pickStockSnapshot(payload.Items, catalog);

      // Stock check: S3 deducts branch stock when the invoice saves, so selling more than
      // the branch holds is either dropped or leaves a negative balance. The catalog above
      // is AllPageV2 at the branch, which already carries stock; an unreadable catalog is
      // treated as unknown (skipped) rather than as a shortage.
      const shortages = findStockShortages(payload.Items, catalog);
      if (shortages.length) {
        const shortageMsg = shortages
          .map(s => `${s.name || s.productId} chỉ còn ${s.available}, cần ${s.requested}`)
          .join('; ');
        console.warn(`[S3 Invoice Stock] Order #${normalizedOrder.id}:`, shortageMsg);
        return {
          success: false,
          s3InvoiceStatus: 'needs_review',
          needsReview: true,
          error: `Không đủ tồn kho trên S3: ${shortageMsg}`
        };
      }
    }

    // Áp thuế suất thật từng dòng từ catalog S3 (HĐĐT lấy thuế suất từ
    // ProductVAT; ProductVATTaxAmount là tiền thuế trích từ giá đã gồm VAT
    // để báo cáo thuế khớp hóa đơn — theo hướng dẫn của ES3).
    if (vatRates) {
      payload = mapOrderToS3InvoicePayload(normalizedOrder, config, customerId, vatRates, preOrderId);
    }
    controller.signal.throwIfAborted();
    dispatched = true;
    const response = await timedFetch(`${baseUrl}/Vision/Invoices/Save/v2`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const responseData = await response.json().catch(() => ({}));

    if (response.ok && (responseData.code === '00' || responseData.code === 0 || responseData.success)) {
      // Callers that opt out of verification accept code "00" at face value.
      const linkFields = preOrderId ? { s3PreOrderId: preOrderId } : {};
      if (!verify) {
        return {
          success: true,
          s3InvoiceStatus: 'issued',
          s3InvoiceRequestId: payload.RequestId,
          ...linkFields,
          s3CustomerId: customerId || undefined,
          issuedAt: new Date().toISOString()
        };
      }

      // Code "00" only acknowledges receipt. Confirm the invoice exists before telling
      // the order it was issued, otherwise a silently dropped sale looks successful.
      const afterCatalog = await fetchS3ProductCatalog({ token, config, fetchFn: timedFetch });
      const dropConfirmed = stockBefore ? stockDropped(stockBefore, afterCatalog) : false;
      // API 5.10 (Order/Check) names the created invoice directly; it also covers
      // products S3 keeps no stock for, where a stock drop can never prove anything.
      const s3InvoiceId = dropConfirmed
        ? 0
        : await fetchS3InvoiceId({ token, config, requestId: payload.RequestId, fetchFn: timedFetch, attempts: 2, delayMs: 1500 });

      if (dropConfirmed || s3InvoiceId) {
        return {
          success: true,
          s3InvoiceStatus: 'issued',
          s3InvoiceRequestId: payload.RequestId,
          ...linkFields,
          ...(s3InvoiceId ? { s3InvoiceId } : {}),
          s3CustomerId: customerId || undefined,
          issuedAt: new Date().toISOString(),
          verified: true
        };
      }

      // Nothing proved the invoice exists: the catalog was unreadable, the branch does
      // not track stock for these products, or the invoice really was dropped. Code
      // "00" cannot tell those apart, so the order must be reviewed instead of being
      // reported as issued — that false success is what lost the walk-in invoices.
      const reason = !afterCatalog
        ? 'S3 trả về "00" nhưng không đọc lại được tồn kho để xác nhận hoá đơn.'
        : 'S3 trả về "00" nhưng tồn kho không thay đổi nên chưa xác nhận được hoá đơn đã lưu.';
      console.warn(`[S3 Invoice Unverified] Order #${normalizedOrder.id}:`, reason);
      return {
        success: false,
        s3InvoiceStatus: 'needs_review',
        needsReview: true,
        s3InvoiceRequestId: payload.RequestId,
        error: reason
      };
    }

    // A duplicate RequestId means this order already holds an invoice on S3, so the
    // outcome is known and stock was deducted exactly once. Reporting it as ambiguous
    // would block the order forever and demand a manual reconciliation that can only
    // ever conclude "already invoiced".
    if (response.ok && isDuplicateRequestId(responseData)) {
      return {
        success: true,
        alreadyInvoiced: true,
        s3InvoiceStatus: 'issued',
        s3InvoiceRequestId: payload.RequestId,
        s3CustomerId: customerId || undefined,
        issuedAt: new Date().toISOString()
      };
    }

    const errorMsg = responseData.message || responseData.Message || `HTTP ${response.status}`;
    console.warn(`[S3 Invoice Warning] Order #${normalizedOrder.id}:`, errorMsg);
    return { success: false, s3InvoiceStatus: 'needs_review', needsReview: true, error: errorMsg };
  } catch (error) {
    const isTimeout = error.name === 'AbortError' || error.message?.includes('aborted');
    const errorMsg = isTimeout ? `S3 API request timed out (> ${Math.round(timeoutMs / 1000)}s)` : (error.message || 'Unknown S3 network error');
    console.warn(`[S3 Invoice Fail-Safe] Order #${normalizedOrder.id}:`, errorMsg);
    // Nothing reached S3, but the order still needs attention: parking it as
    // 'pending' would silently strand it with no error recorded anywhere.
    return {
      success: false,
      s3InvoiceStatus: dispatched ? 'needs_review' : 'failed',
      needsReview: true,
      error: errorMsg
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Send order to S3 POS API with strict fail-safe resilience
 * Never throws an unhandled error so customer checkout is NEVER interrupted.
 */
export async function syncOrderToS3({ orderId, order, env = {}, timeoutMs = 4000, fetchFn = fetch }) {
  const config = getS3Config(env);

  if (!config.enabled) {
    return {
      success: false,
      skipped: true,
      reason: 's3_sync_disabled',
      s3SyncStatus: 'disabled'
    };
  }

  const normalizedOrder = {
    ...order,
    id: orderId || order.id || order.orderId
  };
  let dispatched = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const timedFetch = (url, options = {}) => fetchFn(url, { ...options, signal: controller.signal });
  try {
    // Validate all product mappings before authenticating or creating a customer.
    // CustomerId only exists after syncCustomerToS3, so use a placeholder here.
    mapOrderToS3Payload(normalizedOrder, config, 1);
    const token = await getOrRefreshToken(config, timedFetch);

    // Sync or create customer profile on S3
    const customerId = await syncCustomerToS3({
      customer: normalizedOrder.customer,
      token,
      config,
      fetchFn: timedFetch
    });

    // Thuế suất dòng lấy từ catalog chi nhánh; catalog lỗi → null → dòng "0"
    // (giữ nguyên hành vi cũ thay vì chặn đồng bộ vì lý do đọc danh mục).
    const catalog = await fetchS3ProductCatalog({ token, config, fetchFn: timedFetch });
    const vatRates = buildVatRates(catalog);
    // The web voucher is applied on S3 as the CTKM with the same Code. Without a match
    // the preorder still carries the amount (name only) and the order is flagged, since
    // S3 will then not show the promotion on the e-invoice.
    const hasVoucher = Number(normalizedOrder.discountAmount) > 0 && String(normalizedOrder.couponCode || '').trim();
    // An order priced from a CTKM at checkout already carries its ID (s3PromotionId).
    const knownPromotion = Number(normalizedOrder.s3PromotionId) > 0;
    const promotion = hasVoucher && !knownPromotion
      ? await findS3Promotion({ token, config, customerId, code: normalizedOrder.couponCode, fetchFn: timedFetch })
      : null;
    const promotionFields = promotion
      ? { s3PromotionId: promotion.id, s3PromotionName: promotion.name, s3PromotionMinimum: promotion.minimum }
      : (hasVoucher && !knownPromotion ? { s3PromotionMissing: true } : {});
    const payload = mapOrderToS3Payload(normalizedOrder, config, customerId, vatRates, promotion);
    const baseUrl = (config.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
    const postUrl = `${baseUrl}/Vision/AddNewPreOrder/v2`;
    // A RequestId S3 failed on is burnt (see fetchS3RequestStatus); later attempts use a suffix.
    const firstAttempt = Math.max(0, Math.floor(Number(normalizedOrder.s3RequestAttempt) || 0));
    const attemptFields = attempt => (attempt ? { s3RequestAttempt: attempt } : {});

    for (let attempt = firstAttempt; attempt < firstAttempt + 3; attempt += 1) {
    payload.RequestId = attempt ? `${preOrderRequestId(normalizedOrder.id)}-r${attempt}` : preOrderRequestId(normalizedOrder.id);
    controller.signal.throwIfAborted();
    dispatched = true;
    const response = await timedFetch(postUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller?.signal
    });

    const responseData = await response.json().catch(() => ({}));

    if (response.ok && (responseData.success || responseData.code === '00' || responseData.code === 0)) {
      // AddNewPreOrder/v2 documents only `message` and `code` in its response: there is no
      // PreOrderID to store. RequestId is *our* string, so calling it s3OrderId and showing
      // it as "Đã đồng bộ (#SKINID-...)" claims an S3 identifier that does not exist.
      // Keep it as the request reference it is, and say plainly that S3 returned no id.
      const returnedId = Number(responseData.PreOrderID ?? responseData.YS_PreOrderID ?? 0);
      return {
        success: true,
        ...(Number.isSafeInteger(returnedId) && returnedId > 0
          ? { s3OrderId: String(returnedId) }
          : { s3OrderIdUnknown: true }),
        s3RequestId: String(payload.RequestId),
        ...attemptFields(attempt),
        ...promotionFields,
        s3CustomerId: customerId || undefined,
        s3SyncStatus: 'synced',
        syncedAt: new Date().toISOString(),
        needsReview: false
      };
    }

    const errorMsg = responseData.message || responseData.Message || `HTTP ${response.status}`;
    // RequestId is derived from the order id, so "Lỗi trùng requestId" proves this exact
    // preorder already exists on S3. Treating it as ambiguous would strand the order.
    if (response.ok && isDuplicateRequestId(responseData)) {
      // S3 also says "trùng" for a RequestId it failed on and never created: send again
      // under the next RequestId instead of marking a missing preorder as synced.
      if (await fetchS3RequestStatus({ token, config, requestId: payload.RequestId, fetchFn: timedFetch }) === 'Error') continue;
      return {
        success: true,
        alreadySynced: true,
        ...attemptFields(attempt),
        ...promotionFields,
        s3OrderId: String(payload.RequestId),
        s3CustomerId: customerId || undefined,
        s3SyncStatus: 'synced',
        syncedAt: new Date().toISOString(),
        needsReview: false
      };
    }

    console.warn(`[S3 Sync Warning] Order #${normalizedOrder.id} failed to sync to S3:`, errorMsg);

    // S3 confirms it created nothing: a plain failure the next attempt may resend (new
    // RequestId), not an unknown outcome that locks the order for manual reconciliation.
    if (await fetchS3RequestStatus({ token, config, requestId: payload.RequestId, fetchFn: timedFetch }) === 'Error') {
      return {
        success: false,
        s3SyncStatus: 'pending',
        needsReview: false,
        s3RequestAttempt: attempt + 1,
        error: `S3 không tạo được đơn đặt hàng: ${errorMsg}`
      };
    }

    return {
      success: false,
      s3SyncStatus: 'needs_review',
      needsReview: true,
      error: errorMsg,
    };
    }

    return {
      success: false,
      s3SyncStatus: 'pending',
      needsReview: false,
      s3RequestAttempt: firstAttempt + 3,
      error: 'S3 báo lỗi ở mọi mã yêu cầu đã thử, chưa tạo được đơn đặt hàng.'
    };
  } catch (error) {
    const isTimeout = error.name === 'AbortError' || error.message?.includes('aborted');
    const errorMsg = isTimeout ? 'S3 API request timed out (> 4s)' : (error.message || 'Unknown S3 network error');
    console.warn(`[S3 Sync Fail-Safe] Order #${normalizedOrder.id}:`, errorMsg);

    return {
      success: false,
      s3SyncStatus: dispatched ? 'needs_review' : 'pending',
      needsReview: dispatched,
      error: errorMsg
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
