import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import ProductCard from './ProductCard.jsx';
import { filterProducts, useCatalog } from './index.js';
import { CATALOG_OPTIONS, normalizeCatalogQuery, readCatalogQuery, updateCatalogQuery } from './catalog.query.mjs';

const PRICE_OPTIONS = [
  { value: 'all', label: 'Tất cả mức giá' },
  { value: 'under-500k', label: 'Dưới 500.000đ' },
  { value: '500k-1000k', label: '500.000đ – 1 triệu' },
  { value: 'over-1000k', label: 'Trên 1 triệu' }
];

function inPriceRange(product, range) {
  const price = Number(product.price);
  if (range === 'under-500k') return price < 500000;
  if (range === '500k-1000k') return price >= 500000 && price <= 1000000;
  if (range === 'over-1000k') return price > 1000000;
  return true;
}

function FilterGroup({ title, name, options, value, onChange, counts }) {
  return (
    <fieldset className="mk-filter">
      <legend>{title}</legend>
      {options.map(option => (
        <label key={option.value} className={option.value === value ? 'is-active' : ''}>
          <input type="radio" name={name} value={option.value} checked={option.value === value} onChange={() => onChange(option.value)} />
          <span>{option.label}</span>
          {counts && option.value !== 'all' && <small>{counts[option.value] ?? 0}</small>}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Trang danh sách kiểu sàn TMĐT: bộ lọc bên trái, thanh sắp xếp, lưới thẻ sản phẩm.
 * Bộ lọc đọc/ghi tham số URL (brand, step, benefit, price, stock, sort, search) như trước.
 */
export default function ProductList() {
  const { products, isReady } = useCatalog();
  const [searchParams, setSearchParams] = useSearchParams();
  const { brand, step, benefit, sort, query } = readCatalogQuery(searchParams);
  const priceRange = searchParams.get('price') || 'all';
  const inStockOnly = searchParams.get('stock') === 'in';
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => {
    const normalized = normalizeCatalogQuery(searchParams);
    if (normalized.changed) setSearchParams(normalized.searchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const setParam = (key, value, fallback = 'all') => {
    const next = key in CATALOG_OPTIONS ? updateCatalogQuery(searchParams, key, value) : new URLSearchParams(searchParams);
    if (!(key in CATALOG_OPTIONS)) {
      if (!value || value === fallback) next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next, { replace: true });
  };

  const brandCounts = useMemo(() => Object.fromEntries(CATALOG_OPTIONS.brand.map(option => [option.value, filterProducts(products, { brand: option.value }).length])), [products]);

  const visibleProducts = useMemo(() => {
    let list = filterProducts(products, { brand, step, benefit, query }).filter(product => inPriceRange(product, priceRange));
    if (inStockOnly) list = list.filter(product => product.inStock !== false);
    if (sort === 'price-asc') return [...list].sort((a, b) => a.price - b.price);
    if (sort === 'price-desc') return [...list].sort((a, b) => b.price - a.price);
    // Nổi bật: hàng còn bán trước, giữ thứ tự catalog trong từng nhóm.
    return [...list].sort((a, b) => Number(a.inStock === false) - Number(b.inStock === false));
  }, [products, brand, step, benefit, query, sort, priceRange, inStockOnly]);

  const activeFilters = [brand, step, benefit, priceRange].filter(value => value !== 'all').length + (inStockOnly ? 1 : 0);
  const reset = () => setSearchParams(query ? { search: query } : {}, { replace: true });
  const title = query ? `Kết quả cho “${query}”` : (CATALOG_OPTIONS.brand.find(o => o.value === brand && brand !== 'all')?.label || 'Tất cả sản phẩm');

  return (
    <section id="catalog" className="mk-catalog" aria-label="Danh sách sản phẩm">
      <div className="mk-catalog__brands" aria-label="Thương hiệu">
        <span>Thương hiệu:</span>
        {CATALOG_OPTIONS.brand.filter(o => o.value !== 'all').map(option => (
          <button key={option.value} type="button" className={brand === option.value ? 'is-active' : ''} aria-pressed={brand === option.value} onClick={() => setParam('brand', brand === option.value ? 'all' : option.value)}>{option.label}</button>
        ))}
      </div>

      <div className="mk-catalog__body">
        <aside className={`mk-catalog__filters${filtersOpen ? ' is-open' : ''}`} aria-label="Bộ lọc sản phẩm">
          <button type="button" className="mk-catalog__filters-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(open => !open)}>
            Bộ lọc{activeFilters ? ` (${activeFilters})` : ''}
          </button>
          <div className="mk-catalog__filters-body">
            <FilterGroup title="Danh mục" name="step" options={CATALOG_OPTIONS.step} value={step} onChange={value => setParam('step', value)} />
            <FilterGroup title="Khoảng giá" name="price" options={PRICE_OPTIONS} value={priceRange} onChange={value => setParam('price', value)} />
            <FilterGroup title="Thương hiệu" name="brand" options={CATALOG_OPTIONS.brand} value={brand} onChange={value => setParam('brand', value)} counts={brandCounts} />
            <FilterGroup title="Nhu cầu làn da" name="benefit" options={CATALOG_OPTIONS.benefit} value={benefit} onChange={value => setParam('benefit', value)} />
            <label className="mk-filter__toggle"><input type="checkbox" checked={inStockOnly} onChange={() => setParam('stock', inStockOnly ? '' : 'in', '')} /> Chỉ hiện còn hàng</label>
            {activeFilters > 0 && <button type="button" className="mk-filter__reset" onClick={reset}>Xóa bộ lọc</button>}
          </div>
        </aside>

        <div className="mk-catalog__main">
          <div className="mk-catalog__toolbar">
            <h2>{title} <small id="filter-result-count">{isReady ? `(${visibleProducts.length})` : ''}</small></h2>
            <div className="mk-catalog__sort" role="group" aria-label="Sắp xếp">
              {CATALOG_OPTIONS.sort.map(option => (
                <button key={option.value} type="button" className={sort === option.value ? 'is-active' : ''} aria-pressed={sort === option.value} onClick={() => setParam('sort', option.value)}>{option.label}</button>
              ))}
            </div>
          </div>
          <div id="product-grid" className="mk-grid" aria-live="polite" aria-busy={!isReady}>
            {isReady && visibleProducts.map(product => <ProductCard key={product.id} product={product} />)}
          </div>
          {isReady && visibleProducts.length === 0 && (
            <div className="mk-catalog__empty">
              <h3>Không tìm thấy sản phẩm phù hợp</h3>
              <p>Hãy bỏ bớt bộ lọc để xem thêm sản phẩm.</p>
              <button type="button" className="mk-btn" onClick={reset}>Xóa bộ lọc</button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
