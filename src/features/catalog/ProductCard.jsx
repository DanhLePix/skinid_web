import { useState } from 'react';
import { Link } from 'react-router-dom';
import { assetUrl } from '../../assets/index.js';
import { useCart } from '../cart/index.js';
import { formatPrice, productDisplayName } from './catalog.presenters.js';

export function productHref(product) {
  return `/products/${encodeURIComponent(product.slug || product.id)}`;
}

/**
 * Thẻ sản phẩm kiểu sàn TMĐT: ảnh, % giảm, giá S3, thương hiệu, tên 2 dòng, tồn kho.
 * Cả thẻ là liên kết tới trang chi tiết; nút giỏ/mua không mở trang.
 */
export default function ProductCard({ product, showActions = true, showStockBar = false }) {
  const { addToCart, openCheckout } = useCart();
  const [imageFailed, setImageFailed] = useState(false);
  const [fallbackUsed, setFallbackUsed] = useState(false);
  const displayName = productDisplayName(product);
  // Boolean(): with originalPrice 0, `0 && …` would render a stray "0" on the card.
  const discounted = Boolean(product.originalPrice && product.originalPrice > product.price);
  const discount = discounted ? Math.round((1 - product.price / product.originalPrice) * 100) : 0;
  const image = fallbackUsed ? product.originalImageUrl : assetUrl(product.image, product.brandSlug);
  const soldOut = product.inStock === false;
  const quantity = Number(product.stockQuantity);
  const meta = soldOut
    ? (product.stockLabel === 'Ngừng bán' ? 'Ngừng bán' : 'Tạm hết hàng')
    : (Number.isFinite(quantity) && quantity > 0 ? `Còn ${quantity} · Giao miễn phí` : 'Giao miễn phí toàn quốc');

  const handleImageError = () => {
    if (!fallbackUsed && product.originalImageUrl) setFallbackUsed(true);
    else setImageFailed(true);
  };
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); };
  const handleAddToCart = async (event) => { stop(event); await addToCart(product.id); };
  const handleBuyNow = async (event) => {
    stop(event);
    await addToCart(product.id, 1, { showToast: false });
    await openCheckout();
  };

  return (
    <article className={`mk-card${soldOut ? ' is-out' : ''}`}>
      <Link to={productHref(product)} className="mk-card__link">
      {discounted && <span className="mk-card__badge">-{discount}%</span>}
      {soldOut && <span className="mk-card__stock">{product.stockLabel || 'Hết hàng'}</span>}
      <span className="mk-card__media">
        {imageFailed
          ? <span className="mk-card__brand">{product.brand}</span>
          : <img src={image} alt="" loading="lazy" decoding="async" onError={handleImageError} />}
      </span>
      <span className="mk-card__prices">
        <strong className="mk-card__price">{formatPrice(product.price)}</strong>
        {discounted && <del className="mk-card__orig">{formatPrice(product.originalPrice)}</del>}
      </span>
      <span className="mk-card__brand">{product.brand}{product.volume ? ` · ${product.volume}` : ''}</span>
      <h3 className="mk-card__name">{displayName}</h3>
      {showStockBar && !soldOut && Number.isFinite(quantity) && (
        <span className="mk-card__bar" aria-hidden="true"><span style={{ width: `${Math.max(8, Math.min(100, Math.round(quantity / 1.5)))}%` }} /></span>
      )}
      <span className="mk-card__meta">{meta}</span>
      </Link>
      {showActions && (
        <div className="mk-card__actions">
          <button type="button" className="mk-card__add" aria-label={`Thêm ${displayName} vào giỏ`} onClick={handleAddToCart} disabled={soldOut}>Thêm giỏ</button>
          <button type="button" className="mk-card__buy" aria-label={`Mua ngay ${displayName}`} onClick={handleBuyNow} disabled={soldOut}>{soldOut ? 'Hết hàng' : 'Mua ngay'}</button>
        </div>
      )}
    </article>
  );
}
