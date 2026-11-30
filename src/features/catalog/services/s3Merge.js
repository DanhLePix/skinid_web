/**
 * Merge the S3 POS feed (/api/products/s3) into the storefront catalog.
 *
 * S3 is the source of truth for what is sold and at what price (decided by the shop,
 * 2026-11-30): selling price, stock and availability come from S3, overriding the
 * bundled catalog and Firestore. The web keeps only its descriptive content (name,
 * images, usage, actives). The checkout server applies the same S3 price.
 * - A web product absent from S3 is not sold ("Ngừng bán").
 * - S3 products with no web entry are shown as basic cards (id "s3-<YS_ProductID>").
 */
export function mergeS3Products(products = [], feed = []) {
  if (!Array.isArray(feed) || !feed.length) return products;
  const byId = new Map(feed.filter(row => row && row.s3ProductId).map(row => [Number(row.s3ProductId), row]));
  const linked = new Set();

  const merged = products.map(product => {
    const row = byId.get(Number(product.s3ProductId));
    if (!row) return { ...product, inStock: false, stockLabel: 'Ngừng bán' };
    linked.add(row.s3ProductId);
    const s3Price = Number(row.price);
    const price = Number.isFinite(s3Price) && s3Price > 0 ? s3Price : product.price;
    const original = Number(product.originalPrice) || 0;
    return {
      ...product,
      price,
      // The struck-through list price stays only while it is really above the S3 price.
      originalPrice: original > price ? original : 0,
      inStock: row.active !== false && row.inStock !== false,
      stockQuantity: row.quantityOnHand,
      s3: { price: row.price, vat: row.vat, updatedAt: row.updatedAt }
    };
  });

  const extra = feed
    .filter(row => row && !linked.has(row.s3ProductId) && row.active !== false && Number(row.price) > 0 && row.name)
    .map(row => ({
      id: `s3-${row.s3ProductId}`,
      s3ProductId: row.s3ProductId,
      source: 's3',
      brand: 'SkinID',
      brandSlug: 'khac',
      name: row.name,
      slug: `s3-${row.s3ProductId}`,
      price: Number(row.price),
      originalPrice: 0,
      volume: row.unit || '',
      stepType: 'special',
      category: 'special',
      line: '',
      image: row.image || '/images/products/placeholder.png',
      uses: row.description || '',
      tier: '',
      mainActives: [],
      keyActives: [],
      skinTypes: ['all'],
      targetConcerns: [],
      inStock: row.inStock !== false,
      stockQuantity: row.quantityOnHand,
      s3: { price: row.price, vat: row.vat, updatedAt: row.updatedAt }
    }));

  return [...merged, ...extra];
}
