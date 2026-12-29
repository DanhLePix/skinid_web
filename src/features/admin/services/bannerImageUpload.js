import { apiRequest } from '../../../infrastructure/http/apiClient.js';

const ACCEPTED = /^image\/(jpeg|png|webp|avif)$/;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Thu nhỏ ảnh về tối đa maxWidth và nén WebP trước khi upload, để ảnh banner
 * nhẹ (thường 150–500KB) mà vẫn nét trên màn hình retina.
 */
export async function prepareBannerImage(file, maxWidth) {
  if (!file || !ACCEPTED.test(file.type)) throw new Error('Chỉ nhận ảnh JPG, PNG, WebP hoặc AVIF.');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bitmap.width);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  let blob = await canvasToBlob(canvas, 'image/webp', 0.86);
  // Trình duyệt không xuất được WebP thì trả PNG: đổi sang JPEG cho nhẹ.
  if (!blob || blob.type !== 'image/webp') blob = await canvasToBlob(canvas, 'image/jpeg', 0.88);
  if (!blob) throw new Error('Không xử lý được ảnh này.');
  if (blob.size > MAX_UPLOAD_BYTES) throw new Error('Ảnh sau khi nén vẫn lớn hơn 5MB, hãy dùng ảnh nhỏ hơn.');
  return { blob, width, height };
}

/** Upload ảnh banner lên server (chỉ admin). Trả về { url, width, height }. */
export async function uploadBannerImage(file, maxWidth) {
  const { blob, width, height } = await prepareBannerImage(file, maxWidth);
  const result = await apiRequest('/admin/media', {
    method: 'POST',
    body: blob,
    headers: { 'Content-Type': blob.type },
    timeoutMs: 60000
  });
  if (!result?.url) throw new Error('Server không trả về đường dẫn ảnh.');
  return { url: result.url, width, height };
}
