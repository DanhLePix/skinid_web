/**
 * SePay webhook: tự xác nhận đơn chuyển khoản khi tiền vào tài khoản.
 *
 * SePay POST JSON (docs.sepay.vn/lap-trinh-webhooks.html): id, gateway, transactionDate,
 * accountNumber, subAccount, code, content, transferType ("in"/"out"), transferAmount,
 * accumulated, referenceCode, description. Xác thực: header `Authorization: Apikey <key>`.
 * Thành công = HTTP 200/201 kèm {"success": true}; ngoài trường hợp đó SePay ghi lỗi.
 *
 * Mã đơn đọc từ `content` ("SKINID" + 8 ký tự đầu của mã đơn, như nội dung VietQR) thay vì
 * `code`: SePay chỉ nhận tiền tố 2–5 chữ cái, còn "SKINID" dài 6 và có dấu cách.
 * Mỗi giao dịch SePay (theo id) chỉ được xử lý một lần: bản ghi sepay_transactions/<id>
 * được tạo cùng lần commit cập nhật đơn, với điều kiện "chưa tồn tại".
 */

export const TRANSFER_PREFIX = 'SKINID';

/** "…SKINID 1a2b3c4d chuyen tien…" → "1A2B3C4D" (ngân hàng có thể bỏ dấu cách/ký tự lạ). */
export function parseTransferCode(content) {
  const compact = String(content || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const match = compact.match(new RegExp(`${TRANSFER_PREFIX}([0-9A-F]{8})`));
  return match ? match[1] : '';
}

/** Mã ngắn của đơn, khớp getOrderShortCode() ở frontend. */
export function orderShortCode(orderId) {
  return String(orderId || '').replace(/^order[-_]?/i, '').slice(0, 8).toUpperCase();
}

function safeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/** Header phải đúng `Apikey <SEPAY_API_KEY>`; thiếu key trên server thì từ chối mọi request. */
export function isAuthorizedSepayRequest(request, env) {
  const key = String(env.SEPAY_API_KEY || '').trim();
  if (!key) return false;
  const header = String(request.headers.get('authorization') || '').trim();
  return safeEqual(header, `Apikey ${key}`);
}

const reply = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

/**
 * deps: { getDocument, runQuery, commitWrites, documentName, encodeFields, now }
 * Trả Response. Mọi giao dịch hợp lệ (khớp đơn hay không) đều được ghi lại và trả
 * {"success": true} để SePay không gửi lại; chỉ lỗi xác thực/dữ liệu/hạ tầng mới trả lỗi.
 */
export async function handleSepayWebhook(request, env, deps) {
  if (!String(env.SEPAY_API_KEY || '').trim()) {
    return reply(503, { success: false, message: 'SePay webhook chưa được cấu hình trên server.' });
  }
  if (!isAuthorizedSepayRequest(request, env)) {
    return reply(401, { success: false, message: 'Sai API key.' });
  }
  const payload = await request.json().catch(() => null);
  const transactionId = Number(payload?.id);
  if (!payload || !Number.isSafeInteger(transactionId) || transactionId <= 0) {
    return reply(400, { success: false, message: 'Dữ liệu webhook không hợp lệ.' });
  }

  const { getDocument, runQuery, commitWrites, documentName, encodeFields } = deps;
  const now = deps.now ? deps.now() : new Date();
  const amount = Math.round(Number(payload.transferAmount) || 0);
  const code = parseTransferCode(payload.content) || parseTransferCode(payload.code);
  const expectedAccount = String(env.SEPAY_ACCOUNT_NUMBER || '').trim();
  const record = {
    transactionId,
    gateway: String(payload.gateway || ''),
    accountNumber: String(payload.accountNumber || ''),
    transferType: String(payload.transferType || ''),
    transferAmount: amount,
    content: String(payload.content || '').slice(0, 500),
    referenceCode: String(payload.referenceCode || ''),
    transactionDate: String(payload.transactionDate || ''),
    transferCode: code,
    receivedAt: now.toISOString()
  };
  const txnWrite = (fields) => ({
    update: { name: documentName(env, `sepay_transactions/${transactionId}`), fields: encodeFields({ ...record, ...fields }) },
    currentDocument: { exists: false }
  });
  const commitOnce = async (writes) => {
    try {
      await commitWrites(env, writes);
      return true;
    } catch (error) {
      if (error?.code !== 'write_conflict') throw error;
      // Giao dịch đã được ghi trước đó (SePay gửi lại) → coi là đã xử lý.
      if (await getDocument(env, `sepay_transactions/${transactionId}`)) return false;
      throw error;
    }
  };

  // Chỉ tiền vào, đúng tài khoản nhận (nếu cấu hình), có mã đơn và số tiền dương.
  let skipReason = '';
  if (record.transferType !== 'in') skipReason = 'not_incoming';
  else if (expectedAccount && record.accountNumber && record.accountNumber !== expectedAccount) skipReason = 'other_account';
  else if (!code) skipReason = 'no_order_code';
  else if (amount <= 0) skipReason = 'no_amount';
  if (skipReason) {
    const fresh = await commitOnce([txnWrite({ result: 'ignored', reason: skipReason })]);
    return reply(200, { success: true, result: 'ignored', reason: skipReason, duplicate: !fresh });
  }

  const pending = await runQuery(env, {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'paymentStatus' }, op: 'EQUAL', value: { stringValue: 'pending_transfer' } } }
  });
  const matches = (pending || []).filter(order => orderShortCode(order.id) === code);
  if (matches.length !== 1) {
    const reason = matches.length ? 'ambiguous_order' : 'order_not_found';
    const fresh = await commitOnce([txnWrite({ result: 'unmatched', reason })]);
    console.warn(`[SePay] Giao dịch ${transactionId} (${code}, ${amount}đ): ${reason}`);
    return reply(200, { success: true, result: 'unmatched', reason, duplicate: !fresh });
  }

  // Đọc lại đơn: lấy updateTime cho điều kiện ghi và chắc chắn đơn vẫn chờ chuyển khoản.
  const order = await getDocument(env, `orders/${matches[0].id}`);
  if (!order || order.paymentStatus !== 'pending_transfer') {
    const fresh = await commitOnce([txnWrite({ result: 'unmatched', reason: 'order_not_pending', orderId: matches[0].id })]);
    return reply(200, { success: true, result: 'unmatched', reason: 'order_not_pending', duplicate: !fresh });
  }
  const total = Math.round(Number(order.total) || 0);
  if (amount < total) {
    // Chuyển thiếu: không xác nhận, để nhân viên đối soát.
    const fresh = await commitOnce([
      txnWrite({ result: 'underpaid', orderId: order.id, orderTotal: total }),
      {
        update: { name: documentName(env, `orders/${order.id}`), fields: encodeFields({ sepayUnderpaid: true, sepayReceivedAmount: amount, updatedAt: now.toISOString() }) },
        updateMask: { fieldPaths: ['sepayUnderpaid', 'sepayReceivedAmount', 'updatedAt'] }
      }
    ]);
    console.warn(`[SePay] Đơn #${order.id} chuyển thiếu: nhận ${amount}đ / cần ${total}đ`);
    return reply(200, { success: true, result: 'underpaid', orderId: order.id, duplicate: !fresh });
  }

  const history = Array.isArray(order.paymentHistory) ? order.paymentHistory : [];
  const orderFields = {
    paymentStatus: 'paid',
    paidAt: now.toISOString(),
    paidAmount: amount,
    paymentSource: 'sepay',
    sepayTransactionId: transactionId,
    sepayReferenceCode: record.referenceCode,
    paymentHistory: [...history, {
      from: 'pending_transfer',
      to: 'paid',
      changedBy: 'sepay',
      note: `SePay #${transactionId} · ${amount.toLocaleString('vi-VN')}đ · ${record.gateway}`.trim(),
      timestamp: now.toISOString()
    }],
    updatedAt: now.toISOString()
  };
  const fresh = await commitOnce([
    txnWrite({ result: 'paid', orderId: order.id, orderTotal: total }),
    {
      update: { name: documentName(env, `orders/${order.id}`), fields: encodeFields(orderFields) },
      updateMask: { fieldPaths: Object.keys(orderFields) },
      // Đơn phải còn đang chờ chuyển khoản lúc ghi (không ghi đè thay đổi của admin).
      ...(order._updateTime ? { currentDocument: { updateTime: order._updateTime } } : {})
    }
  ]);
  return reply(200, { success: true, result: 'paid', orderId: order.id, duplicate: !fresh });
}
