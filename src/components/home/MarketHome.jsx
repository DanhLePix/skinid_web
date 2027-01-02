import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { assetUrl } from '../../assets/index.js';
import ProductCard from '../../features/catalog/ProductCard.jsx';
import { useCatalog } from '../../features/catalog/index.js';
import { fetchHeroSlides } from '../../features/content/services/contentRepository.js';
import { normalizeHeroSlides } from '../../data/heroSlides.js';

// Lối tắt dưới banner (bố cục kiểu sàn TMĐT). Nhãn ngắn trong vòng tròn, không dùng emoji.
const SHORTCUTS = [
  ['NEW', 'Còn hàng', '/products?stock=in'],
  ['ALL', 'Tất cả', '/products'],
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

// Banner chính: các slide tự chuyển, mỗi slide tối đa 3 ảnh sản phẩm chuyển động.
// Nội dung chỉnh trong admin (tab CMS), mặc định ở src/data/heroSlides.js.
const HERO_INTERVAL = 5000;
const DEFAULT_ACTIVE_SLIDES = normalizeHeroSlides(null);

function useHeroSlides() {
  const [slides, setSlides] = useState(DEFAULT_ACTIVE_SLIDES);
  useEffect(() => {
    let alive = true;
    const apply = (list) => {
      const visible = normalizeHeroSlides(list).filter((slide) => slide.active);
      if (alive && visible.length) setSlides(visible);
    };
    fetchHeroSlides().then(apply).catch(() => undefined);
    const onUpdated = (event) => apply(event.detail?.heroSlides);
    window.addEventListener('skinid:hero-slides-updated', onUpdated);
    return () => {
      alive = false;
      window.removeEventListener('skinid:hero-slides-updated', onUpdated);
    };
  }, []);
  return slides;
}

function HeroCarousel({ imageOf }) {
  const slides = useHeroSlides();
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const current = active < slides.length ? active : 0;
  const reduceMotion = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    []
  );

  useEffect(() => {
    if (paused || reduceMotion || slides.length < 2) return undefined;
    const timer = setTimeout(() => setActive((current + 1) % slides.length), HERO_INTERVAL);
    return () => clearTimeout(timer);
  }, [current, paused, reduceMotion, slides.length]);

  return (
    <div
      className="mk-hero__carousel"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      {slides.map((slide, index) => {
        const isActive = index === current;
        const Heading = index === 0 ? 'h1' : 'h2';
        if (slide.desktopImage) {
          return (
            <Link
              key={slide.id}
              to={slide.link}
              className={`mk-hero__slide mk-hero__slide--image${slide.imageFit === 'full' ? ' mk-hero__slide--full' : ''}${isActive ? ' is-active' : ''}`}
              aria-hidden={!isActive}
              tabIndex={isActive ? 0 : -1}
            >
              <Heading className="mk-visually-hidden">{slide.title}</Heading>
              <picture>
                {slide.mobileImage && <source media="(max-width: 720px)" srcSet={slide.mobileImage} />}
                <img
                  src={slide.desktopImage}
                  alt={slide.title}
                  loading={index === 0 ? 'eager' : 'lazy'}
                  fetchPriority={index === 0 ? 'high' : 'auto'}
                  decoding="async"
                />
              </picture>
            </Link>
          );
        }
        return (
          <Link
            key={slide.id}
            to={slide.link}
            className={`mk-hero__main mk-hero__slide${isActive ? ' is-active' : ''}`}
            style={{ background: slide.bg }}
            aria-hidden={!isActive}
            tabIndex={isActive ? 0 : -1}
          >
            <span className="mk-hero__copy">
              {slide.kicker && <span className="mk-hero__kicker">{slide.kicker}</span>}
              <Heading className="mk-hero__title">{slide.title}</Heading>
              {slide.text && <span className="mk-hero__text">{slide.text}</span>}
              <span className="mk-btn">{slide.ctaText}</span>
            </span>
            <span className="mk-hero__art" aria-hidden="true">
              {slide.images.map((id, i) => imageOf(id) && (
                <span key={id} className={`mk-hero__float mk-hero__float--${i}`}><img src={imageOf(id)} alt="" /></span>
              ))}
            </span>
          </Link>
        );
      })}
      {slides.length > 1 && (
        <div className="mk-hero__dots" role="tablist" aria-label="Chọn banner">
          {slides.map((slide, index) => (
            <button
              key={slide.id}
              type="button"
              role="tab"
              aria-selected={index === current}
              aria-label={slide.kicker || slide.title}
              className={index === current ? 'is-active' : ''}
              onClick={() => setActive(index)}
            />
          ))}
        </div>
      )}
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
