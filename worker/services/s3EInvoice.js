/**
 * Hoá đơn điện tử tự động cho đơn web (API 5.17 POST /Vision/EInvoice/IssueEInvoice).
 *
 * Sau khi đơn bán (Invoices/Save/v2) đã lưu trên S3, worker gọi 5.17 cho đúng hoá đơn đó
 * để khỏi phải vào S3 tạo nháp rồi bấm phát hành bằng tay.
 *
 * Công tắc S3_EINVOICE_MODE (biến môi trường worker):
 *   "off"   (mặc định) không làm gì — giữ cách làm tay như cũ.
 *   "draft" tạo bản nháp (ConfirmIssueInvoice=false) để kế toán kiểm tra rồi bấm phát hành.
 *   "issue" phát hành chính thức luôn (ConfirmIssueInvoice=true). Hoá đơn chính thức không
 *           xoá được, sai phải lập điều chỉnh/thay thế.
 * Tuỳ chọn: S3_EINVOICE_KHMSHDON (mẫu số), S3_EINVOICE_KHHDON (ký hiệu) — để trống thì S3
 * dùng mẫu/ký hiệu mặc định đã đăng ký cho nhà cung cấp.
 */
import { commitWrites, documentName, encodeFields, getDocument } from '../firestore.js';
import { getS3Config } from '../app/env.js';
import { getOrRefreshToken, fetchS3InvoiceId } from './s3Service.js';

export function getEInvoiceMode(env = {}) {
  const mode = String(env.S3_EINVOICE_MODE || '').trim().toLowerCase();
  return mode === 'issue' || mode === 'draft' ? mode : 'off';
}

const clip = (value, max) => String(value ?? '').trim().slice(0, max);

export function buildEInvoicePayload({ invoiceId, order = {}, mode, env = {} }) {
  const customer = order.customer || {};
  const buyer = {
    NguoiMuaTen: clip(customer.name, 200) || 'Khách lẻ',
    NguoiMuaDienThoai: clip(customer.phone, 30),
    NguoiMuaDiaChi: clip(customer.address || customer.shippingAddress?.fullAddress, 400),
    NguoiMuaEmail: clip(customer.email, 254)
  };
  for (const key of Object.keys(buyer)) if (!buyer[key]) delete buyer[key];
  return {
    InvoiceID: Number(invoiceId),
    ConfirmIssueInvoice: mode === 'issue',
    ...(env.S3_EINVOICE_KHMSHDON ? { KHMSHDon: String(env.S3_EINVOICE_KHMSHDON) } : {}),
    ...(env.S3_EINVOICE_KHHDON ? { KHHDon: String(env.S3_EINVOICE_KHHDON) } : {}),
    EInvoice: buyer
  };
}

const ALREADY_ISSUED = /đã (được )?(xuất|phát hành)|đã có hoá đơn|đã có hóa đơn|already/i;

export function readEInvoiceResponse(status, body, mode) {
  const ok = status >= 200 && status < 300 && (body?.IsSuccess === true || body?.code === '00' || body?.code === 0);
  const message = String(body?.Message || body?.message || '');
  if (ok || (status >= 200 && status < 300 && ALREADY_ISSUED.test(message))) {
    return {
      success: true,
      alreadyIssued: !ok,
      s3EInvoiceStatus: mode === 'issue' ? 'issued' : 'draft',
      ...(body?.YS_ID ? { s3EInvoiceId: body.YS_ID } : {}),
      ...(body?.SoHoaDon ? { s3EInvoiceNumber: String(body.SoHoaDon) } : {}),
      ...(body?.MaTraCuu ? { s3EInvoiceLookupCode: String(body.MaTraCuu) } : {}),
      ...(message ? { message } : {})
    };
  }
  return { success: false, s3EInvoiceStatus: 'needs_review', error: message || `HTTP ${status}` };
}

/**
 * Tạo/phát hành hoá đơn điện tử cho đơn đã có hoá đơn bán trên S3.
 * Chỉ gọi khi dispatchInvoiceS3 đã thành công. Không bao giờ ném lỗi: mọi thất bại trả về
 * s3EInvoiceStatus "needs_review" để nhân viên xuất tay như cũ.
 */
export async function issueEInvoiceForOrder({ orderId, order = {}, invoiceResult = {}, env = {}, fetchFn = fetch, store, getToken = getOrRefreshToken, findInvoiceId = fetchS3InvoiceId }) {
  const mode = getEInvoiceMode(env);
  if (mode === 'off') return { success: false, skipped: true, s3EInvoiceStatus: 'disabled' };
  const config = getS3Config(env);
  if (!config.enabled) return { success: false, skipped: true, s3EInvoiceStatus: 'disabled' };

  const path = `integrationOutbox/s3einv_${orderId}`;
  const db = store || {
    get: () => getDocument(env, path),
    put: (value, version) => commitWrites(env, [{
      update: { name: documentName(env, path), fields: encodeFields(value) },
      currentDocument: version ? { updateTime: version } : { exists: false }
    }]),
    finish: value => commitWrites(env, [{ update: { name: documentName(env, path), fields: encodeFields(value) } }])
  };

  try {
    const previous = await db.get();
    // Bản chính thức đã xong thì thôi; bản nháp cũ vẫn được nâng lên chính thức khi chuyển sang "issue".
    if (previous?.state === 'completed' && (previous.mode === 'issue' || previous.mode === mode)) {
      return { success: true, alreadyIssued: true, s3EInvoiceStatus: previous.mode === 'issue' ? 'issued' : 'draft' };
    }
    if (previous?.state === 'processing') {
      return { success: false, s3EInvoiceStatus: 'needs_review', error: 'Hoá đơn điện tử đang được xử lý hoặc chưa rõ kết quả. Kiểm tra trên S3 trước khi xuất lại.' };
    }
    const record = { orderId, mode, state: 'processing', attempts: Number(previous?.attempts || 0) + 1, updatedAt: new Date() };
    try { await db.put(record, previous?._updateTime); }
    catch { return { success: false, s3EInvoiceStatus: 'needs_review', error: 'Hoá đơn điện tử đã được tiến trình khác tiếp nhận.' }; }

    const token = await getToken(config);
    const requestId = invoiceResult.s3InvoiceRequestId || order.s3InvoiceRequestId;
    let invoiceId = Number(invoiceResult.s3InvoiceId || order.s3InvoiceId || 0);
    if (!invoiceId && requestId) invoiceId = await findInvoiceId({ token, config, requestId, fetchFn, attempts: 3, delayMs: 1500 });

    let result;
    if (!invoiceId) {
      result = { success: false, s3EInvoiceStatus: 'needs_review', error: 'Chưa tìm được mã hoá đơn bán trên S3 để xuất hoá đơn điện tử.' };
    } else {
      const baseUrl = (config.baseUrl || 'https://m.es3.vn').replace(/\/+$/, '');
      const response = await fetchFn(`${baseUrl}/Vision/EInvoice/IssueEInvoice`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(buildEInvoicePayload({ invoiceId, order, mode, env }))
      });
      const body = await response.json().catch(() => ({}));
      result = { ...readEInvoiceResponse(response.status, body, mode), s3InvoiceId: invoiceId };
    }

    // Thất bại rõ ràng (S3 trả lỗi) được thử lại; chỉ "processing" mới khoá.
    await db.finish({ ...record, state: result.success ? 'completed' : 'retryable', invoiceId: invoiceId || null, updatedAt: new Date() }).catch(() => {});
    if (!result.success) console.warn(`[S3 EInvoice] Order #${orderId}:`, result.error);
    return result;
  } catch (error) {
    console.warn(`[S3 EInvoice] Order #${orderId}:`, error.message);
    return { success: false, s3EInvoiceStatus: 'needs_review', error: `Chưa xuất được hoá đơn điện tử: ${error.message}` };
  }
}

// Trường ghi lên đơn hàng từ kết quả trên.
export function eInvoiceOrderFields(result) {
  if (!result || result.skipped) return {};
  if (result.success) {
    return {
      s3EInvoiceStatus: result.s3EInvoiceStatus,
      s3EInvoiceAt: new Date().toISOString(),
      ...(result.s3EInvoiceId ? { s3EInvoiceId: result.s3EInvoiceId } : {}),
      ...(result.s3EInvoiceNumber ? { s3EInvoiceNumber: result.s3EInvoiceNumber } : {}),
      ...(result.s3EInvoiceLookupCode ? { s3EInvoiceLookupCode: result.s3EInvoiceLookupCode } : {}),
      ...(result.s3InvoiceId ? { s3InvoiceId: result.s3InvoiceId } : {})
    };
  }
  return { s3EInvoiceStatus: 'needs_review', s3EInvoiceError: result.error || 'Không rõ kết quả hoá đơn điện tử' };
}
