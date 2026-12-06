import { useMemo, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import Header from '../components/layout/Header.jsx';
import Footer from '../components/layout/Footer.jsx';
import OfferBar from '../components/layout/OfferBar.jsx';
import MobileNav from '../components/layout/MobileNav.jsx';
import StorefrontModals from '../components/dialogs/StorefrontModals.jsx';
import { MarketTrust } from '../components/home/MarketHome.jsx';
import { assetUrl } from '../assets/index.js';
import { useCatalog } from '../features/catalog/hooks/useCatalog.js';
import { getProductBySlug, formatPrice, productDisplayName } from '../features/catalog/index.js';
import ProductCard from '../features/catalog/ProductCard.jsx';
import { useCart } from '../features/cart/index.js';
import usePageMetadata from '../hooks/usePageMetadata.js';

const TABS = [
  ['uses', 'Mô tả'],
  ['actives', 'Thành phần'],
  ['usage', 'Hướng dẫn sử dụng'],
  ['compliance', 'Pháp lý & phiếu công bố']
];

function Shell({ children }) {
  return (
    <div className="mk-page min-h-screen flex flex-col">
      <OfferBar />
      <Header />
      {children}
      <MarketTrust />
      <Footer />
      <MobileNav />
      <StorefrontModals />
    </div>
  );
}

export default function ProductDetailPage() {
  const { productSlug } = useParams();
  const { products, isReady } = useCatalog();
  const { addToCart, openCheckout } = useCart();
  const [quantity, setQuantity] = useState(1);
  const [fallbackImage, setFallbackImage] = useState(false);
  const [activeTab, setActiveTab] = useState('uses');

  const product = useMemo(() => (productSlug ? getProductBySlug(productSlug) : null), [productSlug, products]);

  const pageTitle = product
    ? `${product.seoTitle || product.name} - ${product.brand || 'Chính Hãng'} | SkinID Dược Mỹ Phẩm`
    : 'Sản phẩm dược mỹ phẩm chính hãng — SkinID.vn';
  const pageDesc = product
    ? (product.seoDescription || product.uses || `Dược mỹ phẩm ${product.name} của ${product.brand} tại SkinID.vn.`).slice(0, 160)
    : 'Dược mỹ phẩm chính hãng tại SkinID.vn';
  usePageMetadata({ title: pageTitle, description: pageDesc });

  // Gợi ý: cùng thương hiệu hoặc cùng bước chăm sóc, hàng còn bán trước.
  const relatedProducts = useMemo(() => {
    if (!product || !products?.length) return [];
    return products
      .filter((p) => p.id !== product.id && (p.brand === product.brand || p.stepType === product.stepType) && p.stockLabel !== 'Ngừng bán')
      .sort((a, b) => Number(a.inStock === false) - Number(b.inStock === false))
      .slice(0, 6);
  }, [product, products]);

  if (!product) {
    return (
      <Shell>
        <main className="mk-container" style={{ flex: 1, padding: '64px 16px', textAlign: 'center' }}>
          {isReady ? (
            <>
              <h1 className="mk-section__title">Không tìm thấy sản phẩm</h1>
              <p style={{ color: 'var(--mk-muted)' }}>Sản phẩm có thể đã đổi đường dẫn hoặc ngừng kinh doanh.</p>
              <Link to="/products" className="mk-btn" style={{ alignSelf: 'center' }}>Xem tất cả sản phẩm</Link>
            </>
          ) : <p style={{ color: 'var(--mk-muted)' }}>Đang tải sản phẩm…</p>}
        </main>
      </Shell>
    );
  }

  const isRilastil = product.brand === 'Rilastil';
  const displayName = productDisplayName(product);
  // Boolean(): with originalPrice 0, `0 && …` would render a stray "0" next to the price.
  const hasDiscount = Boolean(product.originalPrice && product.originalPrice > product.price);
  const discountPercent = hasDiscount ? Math.round(((product.originalPrice - product.price) / product.originalPrice) * 100) : 0;
  const soldOut = product.inStock === false;
  const stock = Number(product.stockQuantity);
  const maxQty = Number.isFinite(stock) && stock > 0 ? Math.min(20, stock) : 20;
  const imageSrc = fallbackImage ? assetUrl('/images/products/placeholder.png') : assetUrl(product.image, product.brandSlug);
  const actives = product.keyActives?.length ? product.keyActives : (product.mainActives || []);

  const handleAddToCart = () => addToCart(product.id, quantity);
  const handleBuyNow = async () => { await addToCart(product.id, quantity, { showToast: false }); await openCheckout(); };

  return (
    <Shell>
      <main className="mk-container mk-pdp">
        <nav aria-label="Đường dẫn" className="mk-breadcrumb">
          <Link to="/">Trang chủ</Link> › <Link to="/products">Sản phẩm</Link> › <Link to={`/products?brand=${product.brandSlug || 'all'}`}>{product.brand}</Link> › <span aria-current="page">{displayName}</span>
        </nav>

        <section className="mk-pdp__hero">
          <div className="mk-pdp__gallery">
            <div className="mk-pdp__image">
              {hasDiscount && <span className="mk-card__badge">-{discountPercent}%</span>}
              <img src={imageSrc} alt={product.imageAlt || product.name} onError={() => setFallbackImage(true)} />
            </div>
            <div className="mk-pdp__facts">
              <span>{isRilastil ? 'Nhập khẩu chính ngạch từ Ý' : 'Phân phối chính hãng'}</span>
              {product.productCode && <span>Mã: {product.productCode}</span>}
              {product.volume && <span>Dung tích: {product.volume}</span>}
            </div>
          </div>

          <div className="mk-pdp__info">
            <Link to={`/products?brand=${product.brandSlug || 'all'}`} className="mk-pdp__brand">{product.brand}{product.line ? ` · ${product.line}` : ''}</Link>
            <h1 className="mk-pdp__title">{product.name}</h1>

            <div className="mk-pdp__price">
              <div>
                <strong>{formatPrice(product.price)}</strong>
                {hasDiscount && <del>{formatPrice(product.originalPrice)}</del>}
                {hasDiscount && <span className="mk-pdp__off">-{discountPercent}%</span>}
              </div>
              <small>Giá bán online, đã gồm VAT{hasDiscount ? ` · Tiết kiệm ${formatPrice(product.originalPrice - product.price)}` : ''}</small>
            </div>

            {product.uses && <p className="mk-pdp__summary">{product.uses}</p>}

            <div className="mk-pdp__promo">
              <strong>Ưu đãi & dịch vụ</strong>
              <span>Miễn phí giao hàng toàn quốc, thanh toán khi nhận hàng (COD) hoặc chuyển khoản VietQR.</span>
              <Link to="/khuyen-mai">Xem mã giảm giá đang áp dụng ›</Link>
            </div>

            {product.volume && (
              <div className="mk-pdp__variant"><span>Dung tích</span><b>{product.volume}</b></div>
            )}

            <div className="mk-pdp__qty">
              <span>Số lượng</span>
              <div className="mk-stepper">
                <button type="button" aria-label="Giảm số lượng" onClick={() => setQuantity((q) => Math.max(1, q - 1))} disabled={soldOut}>−</button>
                <span aria-live="polite">{quantity}</span>
                <button type="button" aria-label="Tăng số lượng" onClick={() => setQuantity((q) => Math.min(maxQty, q + 1))} disabled={soldOut}>+</button>
              </div>
              <span className={soldOut ? 'mk-pdp__stock is-out' : 'mk-pdp__stock'}>
                {soldOut ? (product.stockLabel === 'Ngừng bán' ? 'Ngừng bán' : 'Tạm hết hàng') : (Number.isFinite(stock) && stock > 0 ? `Còn ${stock} sản phẩm` : 'Còn hàng')}
              </span>
            </div>

            <div className="mk-pdp__actions">
              <button type="button" className="mk-pdp__add" onClick={handleAddToCart} disabled={soldOut}>Thêm vào giỏ</button>
              <button type="button" className="mk-pdp__buy" onClick={handleBuyNow} disabled={soldOut}>{soldOut ? 'Hết hàng' : 'Mua ngay'}</button>
            </div>
            <a className="mk-pdp__zalo" href="https://zalo.me/0704136862" target="_blank" rel="noreferrer">Tư vấn tình trạng da 1-kèm-1 qua Zalo</a>
          </div>
        </section>

        <section className="mk-section mk-pdp__tabs">
          <div role="tablist" aria-label="Thông tin sản phẩm" className="mk-tabs">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={activeTab === id} aria-controls="pdp-panel" className={activeTab === id ? 'is-active' : ''} onClick={() => setActiveTab(id)}>{label}</button>
            ))}
          </div>
          <div id="pdp-panel" role="tabpanel" aria-labelledby={`tab-${activeTab}`} className="mk-pdp__panel">
            {activeTab === 'uses' && <p>{product.uses || 'Thông tin công dụng đang được cập nhật.'}</p>}
            {activeTab === 'actives' && (
              <>
                {actives.length > 0 && <ul>{actives.map((item) => <li key={item}>{item}</li>)}</ul>}
                {product.fullIngredients && <p><strong>Bảng thành phần:</strong> {product.fullIngredients}</p>}
                {!actives.length && !product.fullIngredients && <p>Thành phần đang được cập nhật.</p>}
              </>
            )}
            {activeTab === 'usage' && <p>{product.usage || 'Hướng dẫn sử dụng đang được cập nhật; vui lòng liên hệ SkinID để được tư vấn.'}</p>}
            {activeTab === 'compliance' && (
              <dl className="mk-pdp__legal">
                <dt>Số phiếu công bố</dt><dd>{product.notificationNumber || 'Đang cập nhật'}</dd>
                {product.notificationNumber && <><dt>Cơ quan tiếp nhận</dt><dd>{product.approvingAuthority || (isRilastil ? 'Cục Quản lý Dược - Bộ Y Tế' : 'Sở Y tế')}</dd></>}
                {product.expiry && <><dt>Hạn sử dụng</dt><dd>{product.expiry}</dd></>}
                <dt>Xuất xứ</dt><dd>{product.origin || (isRilastil ? 'Ý (Instituto Ganassini S.p.A)' : 'Chính hãng')}</dd>
                {isRilastil && <><dt>Nhà sản xuất</dt><dd>Instituto Ganassini S.p.A (Ý)</dd></>}
                <dt>{isRilastil ? 'Nhập khẩu & chịu trách nhiệm' : 'Phân phối & chịu trách nhiệm'}</dt><dd>CÔNG TY TNHH FIELDMAN (MST: 0319200638)</dd>
                <dt>Tra cứu</dt><dd><Link to="/tra-cuu-cong-bo">Toàn văn phiếu công bố mỹ phẩm ›</Link></dd>
              </dl>
            )}
          </div>
        </section>

        {relatedProducts.length > 0 && (
          <section className="mk-section" aria-labelledby="pdp-related">
            <h2 id="pdp-related" className="mk-section__title">Sản phẩm liên quan</h2>
            <div className="mk-grid mk-grid--6">
              {relatedProducts.map((rel) => <ProductCard key={rel.id} product={rel} showActions={false} />)}
            </div>
          </section>
        )}
      </main>
    </Shell>
  );
}
