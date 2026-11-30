/**
 * Merge the S3 POS feed (/api/products/s3) into the storefront catalog.
 *
 * - Web products keep their content and selling price (the "Always On" price the
 *   checkout server charges); S3 adds branch stock, VAT and listed price.
 * - S3 products with no web entry are shown as basic cards (id "s3-<YS_ProductID>"),
 *   priced from S3; the server re-reads the same feed at checkout.
 */
export function mergeS3Products(products = [], feed = []) {
  if (!Array.isArray(feed) || !feed.length) return products;
  const byId = new Map(feed.filter(row => row && row.s3ProductId).map(row => [Number(row.s3ProductId), row]));
  const linked = new Set();

  const merged = products.map(product => {
    const row = byId.get(Number(product.s3ProductId));
    if (!row) return product;
    linked.add(row.s3ProductId);
    return {
      ...product,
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
