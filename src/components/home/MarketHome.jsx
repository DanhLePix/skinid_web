import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { assetUrl } from '../../assets/index.js';
import ProductCard from '../../features/catalog/ProductCard.jsx';
import { useCatalog } from '../../features/catalog/index.js';

// Lối tắt dưới banner (bố cục kiểu sàn TMĐT). Nhãn ngắn trong vòng tròn, không dùng emoji.
const SHORTCUTS = [
  ['NEW', 'Còn hàng', '/products?stock=in'],
  ['ALL', 'Tất cả', '/products'],
  ['AI', 'Soi da AI', '/skin-analysis'],
  ['M', 'Da mụn', '/products?benefit=tri-mun-kiem-dau'],
  ['H₂O', 'Cấp ẩm', '/products?benefit=cap-am-chuyen-sau'],
  ['SPF', 'Chống nắng', '/products?step=sunscreen'],
  ['EDP', 'Nước hoa', '/products?brand=dvah'],
  ['BODY', 'TWON', '/products?brand=twon']
];

// Ô danh mục: ảnh lấy từ một sản phẩm tiêu biểu của từng bước chăm sóc.
const CATEGORIES = [
  ['Làm sạch & tẩy trang', 'cleanser', 'rilastil-2089'],
  ['Tinh chất & serum', 'treatment', 'rilastil-2101'],
  ['Kem dưỡng ẩm', 'moisturizer', 'rilastil-2067'],
  ['Chống nắng', 'sunscreen', 'rilastil-1856'],
  ['Toner', 'toner', 'rilastil-2098'],
  ['Cơ thể & nước hoa', 'special', 'twon-sua-tam']
];

const BRANDS = [
  ['rilastil', 'Rilastil', 'Dược mỹ phẩm Ý', 'rilastil-2103'],
  ['twon', 'TWON', 'Chăm sóc cơ thể', 'twon-body-lotion'],
  ['dvah', "D'VAH", 'Nước hoa 10ml', 'dvah-rakta']
];

const TRUST = [
  ['Chính hãng 100%', 'Tra cứu phiếu công bố'],
  ['Miễn phí giao hàng', 'Mọi đơn, toàn quốc'],
  ['Thanh toán khi nhận', 'COD hoặc chuyển khoản'],
  ['Tư vấn da miễn phí', 'Soi da AI & chuyên viên']
];

// Banner chính: 3 slide tự chuyển, mỗi slide một thương hiệu với 3 ảnh sản phẩm chuyển động.
const HERO_SLIDES = [
  {
    brand: 'rilastil',
    kicker: 'DƯỢC MỸ PHẨM Ý · RILASTIL',
    title: 'Chăm da theo cách của bạn',
    text: 'Giá đã gồm VAT, giao miễn phí toàn quốc, thanh toán khi nhận hàng.',
    images: ['rilastil-2067', 'rilastil-2103', 'rilastil-1856']
  },
  {
    brand: 'twon',
    kicker: 'CHĂM SÓC CƠ THỂ · TWON',
    title: 'Da mịn thơm hương nước hoa',
    text: 'Sữa tắm, kem body và kem ủ trắng dưỡng sáng da mỗi ngày.',
    images: ['twon-sua-tam', 'twon-body-lotion', 'twon-kem-u-trang']
  },
  {
    brand: 'dvah',
    kicker: "NƯỚC HOA 10ML · D'VAH",
    title: 'Mùi hương riêng, nhỏ gọn mang theo',
    text: '5 mùi hương an toàn cho da, lưu hương lâu, giao miễn phí.',
    images: ['dvah-tanmaya', 'dvah-rakta', 'dvah-sarika']
  }
];
const HERO_INTERVAL = 5000;

function HeroCarousel({ imageOf }) {
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    []
  );

  useEffect(() => {
    if (paused || reduceMotion) return undefined;
    const timer = setTimeout(() => setActive((i) => (i + 1) % HERO_SLIDES.length), HERO_INTERVAL);
    return () => clearTimeout(timer);
  }, [active, paused, reduceMotion]);

  return (
    <div
      className="mk-hero__carousel"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      {HERO_SLIDES.map((slide, index) => {
        const isActive = index === active;
        const Heading = index === 0 ? 'h1' : 'h2';
        return (
          <Link
            key={slide.brand}
            to={`/products?brand=${slide.brand}`}
            className={`mk-hero__main mk-hero__slide mk-hero__slide--${slide.brand}${isActive ? ' is-active' : ''}`}
            aria-hidden={!isActive}
            tabIndex={isActive ? 0 : -1}
          >
            <span className="mk-hero__copy">
              <span className="mk-hero__kicker">{slide.kicker}</span>
              <Heading className="mk-hero__title">{slide.title}</Heading>
              <span className="mk-hero__text">{slide.text}</span>
              <span className="mk-btn">Mua ngay</span>
            </span>
            <span className="mk-hero__art" aria-hidden="true">
              {slide.images.map((id, i) => imageOf(id) && (
                <span key={id} className={`mk-hero__float mk-hero__float--${i}`}><img src={imageOf(id)} alt="" /></span>
              ))}
            </span>
          </Link>
        );
      })}
      <div className="mk-hero__dots" role="tablist" aria-label="Chọn banner">
        {HERO_SLIDES.map((slide, index) => (
          <button
            key={slide.brand}
            type="button"
            role="tab"
            aria-selected={index === active}
            aria-label={slide.kicker}
            className={index === active ? 'is-active' : ''}
            onClick={() => setActive(index)}
          />
        ))}
      </div>
    </div>
  );
}

function CheckIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m5 12 4 4 10-10" /></svg>;
}

const brandKey = (product) => String(product.brandSlug || product.brand || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const discountOf = (product) => (product.originalPrice > product.price ? 1 - product.price / product.originalPrice : 0);

export default function MarketHome() {
  const { products, isReady } = useCatalog();
  const byId = useMemo(() => new Map(products.map((product) => [product.id, product])), [products]);
  const imageOf = (id) => {
    const product = byId.get(id);
    return product ? assetUrl(product.image, product.brandSlug) : '';
  };

  // Ưu đãi: hàng còn bán, giảm nhiều nhất trước; gợi ý: còn hàng trước, hết hàng sau.
  const deals = useMemo(() => products.filter((p) => p.inStock !== false).sort((a, b) => discountOf(b) - discountOf(a)).slice(0, 6), [products]);
  const picks = useMemo(() => {
    const available = products.filter((p) => p.inStock !== false);
    const rest = products.filter((p) => p.inStock === false && p.stockLabel !== 'Ngừng bán');
    return [...available, ...rest].slice(0, 12);
  }, [products]);
  const brandCount = (slug) => products.filter((p) => brandKey(p) === slug).length;

  return (
    <div className="mk-container mk-home">
      <section className="mk-hero" aria-label="Nổi bật">
        <HeroCarousel imageOf={imageOf} />
        <div className="mk-hero__side">
          <Link to="/skin-analysis" className="mk-hero__tile mk-hero__tile--dark"><small>MIỄN PHÍ</small><strong>Soi da AI 3 góc</strong><span>Gợi ý routine phù hợp làn da</span></Link>
          <Link to="/products?brand=dvah" className="mk-hero__tile mk-hero__tile--light">
            {imageOf('dvah-tanmaya') && <img src={imageOf('dvah-tanmaya')} alt="" />}
            <span><small>NƯỚC HOA</small><strong>D'VAH 10ml</strong><span>5 mùi hương, giao miễn phí</span></span>
          </Link>
        </div>
      </section>

      <nav className="mk-shortcuts" aria-label="Lối tắt">
        {SHORTCUTS.map(([mark, label, href]) => <Link key={label} to={href} className="mk-shortcut"><span aria-hidden="true">{mark}</span>{label}</Link>)}
      </nav>

      <section id="featured-products" className="mk-section" aria-labelledby="mk-deals-title">
        <div className="mk-section__head">
          <h2 id="mk-deals-title" className="mk-section__title mk-section__title--hot">Ưu đãi hôm nay</h2>
          <span className="mk-chip-dark">Giá Always On đã gồm VAT</span>
          <Link to="/products" className="mk-section__more">Xem tất cả ›</Link>
        </div>
        <div className="mk-grid mk-grid--6" aria-busy={!isReady}>
          {deals.map((product) => <ProductCard key={product.id} product={product} showActions={false} showStockBar />)}
        </div>
      </section>

      <section className="mk-section mk-section--bare" aria-labelledby="mk-cats-title">
        <h2 id="mk-cats-title" className="mk-section__title">Danh mục</h2>
        <div className="mk-grid mk-grid--6">
          {CATEGORIES.map(([label, step, imageId]) => (
            <Link key={step} to={`/products?step=${step}`} className="mk-cat"><span>{imageOf(imageId) && <img src={imageOf(imageId)} alt="" />}</span>{label}</Link>
          ))}
        </div>
      </section>

      <section id="brands" className="mk-section mk-section--bare" aria-labelledby="mk-brands-title">
        <h2 id="mk-brands-title" className="mk-section__title">Thương hiệu</h2>
        <div className="mk-grid mk-grid--3">
          {BRANDS.map(([slug, name, note, imageId]) => (
            <Link key={slug} to={`/products?brand=${slug}`} className="mk-brand">
              {imageOf(imageId) && <img src={imageOf(imageId)} alt="" />}
              <span><strong>{name}</strong><small>{note}{isReady ? ` · ${brandCount(slug)} sản phẩm` : ''}</small><em>Xem gian hàng ›</em></span>
            </Link>
          ))}
        </div>
      </section>

      <section className="mk-section" aria-labelledby="mk-picks-title">
        <div className="mk-section__head">
          <h2 id="mk-picks-title" className="mk-section__title">Gợi ý cho bạn</h2>
          <Link to="/products" className="mk-section__more">Xem tất cả ›</Link>
        </div>
        <div className="mk-grid mk-grid--6" aria-busy={!isReady}>
          {picks.map((product) => <ProductCard key={product.id} product={product} />)}
        </div>
      </section>
    </div>
  );
}

export function MarketTrust() {
  return (
    <section className="mk-trust" aria-label="Cam kết của SkinID">
      <div className="mk-container mk-trust__row">
        {TRUST.map(([title, sub]) => (
          <div key={title} className="mk-trust__item"><span className="mk-trust__icon"><CheckIcon /></span><span><strong>{title}</strong><small>{sub}</small></span></div>
        ))}
      </div>
    </section>
  );
}
