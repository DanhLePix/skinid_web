/**
 * Public storefront feed of S3 POS products (price, branch stock, VAT, image).
 *
 * The browser never sees S3 credentials: the Worker logs in, reads AllPageV2 and keeps
 * the result in memory for CACHE_TTL_MS so storefront traffic does not hit S3 per visit.
 * When S3 fails, the last good copy is served (marked stale) rather than an empty shop.
 */
import { getS3Config } from '../app/env.js';
import { fetchS3StorefrontProducts, getOrRefreshToken } from './s3Service.js';

export const CACHE_TTL_MS = 5 * 60 * 1000;

let cached = null;

export function resetS3StorefrontCache() {
  cached = null;
}

function configured(config) {
  return Boolean(config.username && config.password);
}

/**
 * Returns { status, body }. status 503 = S3 not configured or unreadable with no cached copy.
 */
export async function getS3StorefrontProducts({ env = {}, fetchFn = fetch, now = Date.now(), timeoutMs = 8000 } = {}) {
  const config = getS3Config(env);
  if (!configured(config)) {
    return { status: 503, body: { success: false, code: 's3_not_configured', products: [] } };
  }
  const key = `${config.baseUrl}:${config.username}:${config.branchId}`;
  if (cached && cached.key === key && now - cached.fetchedAt < CACHE_TTL_MS) {
    return { status: 200, body: cached.body };
  }

  const timedFetch = (url, options = {}) => fetchFn(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  let products = null;
  try {
    const token = await getOrRefreshToken(config, timedFetch);
    products = await fetchS3StorefrontProducts({ token, config, fetchFn: timedFetch });
  } catch (error) {
    console.warn('[S3 Storefront] Không đọc được sản phẩm S3:', error.message);
  }

  if (!products) {
    if (cached && cached.key === key) return { status: 200, body: { ...cached.body, stale: true } };
    return { status: 503, body: { success: false, code: 's3_unavailable', products: [] } };
  }

  const body = {
    success: true,
    branchId: config.branchId,
    fetchedAt: new Date(now).toISOString(),
    total: products.length,
    products
  };
  cached = { key, fetchedAt: now, body };
  return { status: 200, body };
}
