import { useEffect, useMemo, useRef, useState } from 'react';
import { assetUrl } from '../../../assets/index.js';
import { useCatalog } from '../../catalog/index.js';
import { fetchHeroSlides, saveHeroSlides } from '../../content/services/contentRepository.js';
import { uploadBannerImage } from '../services/bannerImageUpload.js';
import {
  DEFAULT_HERO_SLIDES,
  HERO_BG_PRESETS,
  HERO_DESKTOP_SIZE,
  HERO_IMAGE_LIMIT,
  HERO_MOBILE_SIZE,
  HERO_SLIDE_LIMIT,
  normalizeHeroSlides
} from '../../../data/heroSlides.js';

const inputClass = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 focus:border-[#E06D81] focus:outline-none';
const labelClass = 'block text-[11px] font-semibold text-slate-600 mb-1';

const newSlide = () => ({
  id: `hero_${Date.now()}`,
  active: true,
  kicker: 'THƯƠNG HIỆU',
  title: 'Tiêu đề banner',
  text: '',
  ctaText: 'Mua ngay',
  link: '/products',
  bg: '#FFF2F4',
  images: [],
  desktopImage: '',
  mobileImage: '',
  imageFit: 'cover'
});

// Một ô upload ảnh banner: chọn file → nén WebP → upload → lưu link vào slide.
function BannerImageField({ label, hint, value, maxWidth, onChange }) {
  const inputRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const handleFile = async (file) => {
    if (!file) return;
    setError('');
    setInfo('');
    setUploading(true);
    try {
      const { url, width, height } = await uploadBannerImage(file, maxWidth);
      onChange(url);
      setInfo(`Đã tải lên (${width}×${height}).`);
    } catch (err) {
      setError(err.message || 'Upload thất bại.');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
      <div>
        <span className="block text-[11px] font-semibold text-slate-700">{label}</span>
        <span className="block text-[10px] text-slate-500">{hint}</span>
      </div>
      {value ? (
        <img src={value} alt="" className="w-full max-h-40 object-contain rounded-lg border border-slate-100 bg-slate-50" />
      ) : (
        <div className="flex h-20 items-center justify-center rounded-lg border border-dashed border-slate-300 text-[11px] text-slate-400">Chưa có ảnh</div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/avif"
          className="hidden"
          onChange={(e) => handleFile(e.target.files?.[0])}
        />
        <button type="button" onClick={() => inputRef.current?.click()} disabled={uploading} className="btn-luxury-secondary text-xs">
          {uploading ? 'Đang tải lên…' : value ? 'Đổi ảnh' : 'Tải ảnh lên'}
        </button>
        {value && !uploading && (
          <button type="button" onClick={() => { onChange(''); setInfo(''); }} className="px-2 py-1 text-xs font-semibold text-rose-600 rounded-lg hover:bg-rose-50">Xóa ảnh</button>
        )}
      </div>
      {info && <p className="text-[11px] text-emerald-600">{info}</p>}
      {error && <p className="text-[11px] font-semibold text-rose-600" role="alert">{error}</p>}
    </div>
  );
}

// Chỉnh banner chính trang chủ (các slide tự chuyển, mỗi slide tối đa 3 ảnh sản phẩm).
export default function AdminHeroSlidesEditor({ onNotify }) {
  const { products, isReady } = useCatalog();
  const [slides, setSlides] = useState(() => normalizeHeroSlides(null));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    fetchHeroSlides()
      .then((list) => { if (alive) setSlides(list); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const productOptions = useMemo(
    () => [...products].sort((a, b) => String(a.brand || '').localeCompare(String(b.brand || '')) || String(a.name).localeCompare(String(b.name))),
    [products]
  );
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const imageOf = (id) => {
    const product = byId.get(id);
    return product ? assetUrl(product.image, product.brandSlug) : '';
  };

  const update = (index, patch) => {
    setSlides((list) => list.map((slide, i) => (i === index ? { ...slide, ...patch } : slide)));
    setDirty(true);
  };
  const move = (index, step) => {
    setSlides((list) => {
      const next = [...list];
      const target = index + step;
      if (target < 0 || target >= next.length) return list;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setDirty(true);
  };
  const remove = (index) => {
    if (slides.length <= 1) return;
    if (typeof window !== 'undefined' && !window.confirm('Xóa slide này?')) return;
    setSlides((list) => list.filter((_, i) => i !== index));
    setDirty(true);
  };
  const add = () => {
    if (slides.length >= HERO_SLIDE_LIMIT) return;
    setSlides((list) => [...list, newSlide()]);
    setDirty(true);
  };
  const setImage = (index, slot, productId) => {
    const images = [...(slides[index].images || [])];
    images[slot] = productId;
    update(index, { images: images.filter(Boolean) });
  };
  const resetDefaults = () => {
    if (typeof window !== 'undefined' && !window.confirm('Khôi phục 3 slide mặc định (Rilastil, TWON, D\'VAH)? Thay đổi chưa lưu sẽ mất.')) return;
    setSlides(normalizeHeroSlides(DEFAULT_HERO_SLIDES));
    setDirty(true);
  };

  const handleSave = async () => {
    setError('');
    if (!slides.some((slide) => slide.active)) {
      setError('Cần bật ít nhất 1 slide.');
      return;
    }
    if (slides.some((slide) => slide.active && !String(slide.title).trim())) {
      setError('Slide đang bật phải có tiêu đề.');
      return;
    }
    setSaving(true);
    try {
      const saved = await saveHeroSlides(slides);
      setSlides(saved);
      setDirty(false);
      onNotify?.('Đã lưu banner trang chủ. Khách tải lại trang sẽ thấy ngay.');
    } catch (err) {
      setError(`Lưu thất bại: ${err.message || err}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card-luxury p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-slate-100 gap-3">
        <div>
          <h4 className="font-bold text-sm text-slate-900 tracking-tight">
            Banner trang chủ ({slides.length} slide)
          </h4>
          <p className="text-xs text-slate-500">
            Banner lớn đầu trang chủ, tự chuyển mỗi 5 giây. Mỗi slide dùng ảnh thiết kế sẵn, hoặc chọn tối đa {HERO_IMAGE_LIMIT} sản phẩm để hiện ảnh chuyển động.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={resetDefaults} className="btn-luxury-secondary text-xs">Khôi phục mặc định</button>
          <button type="button" onClick={add} disabled={slides.length >= HERO_SLIDE_LIMIT} className="btn-luxury-secondary text-xs">+ Thêm slide</button>
          <button type="button" onClick={handleSave} disabled={saving || loading} className="btn-luxury-primary text-xs">
            {saving ? 'Đang lưu…' : dirty ? 'Lưu banner' : 'Đã lưu'}
          </button>
        </div>
      </div>

      {error && <p className="text-xs font-semibold text-rose-600" role="alert">{error}</p>}
      {loading && <p className="text-xs text-slate-500">Đang tải cấu hình banner…</p>}

      <div className="space-y-4">
        {slides.map((slide, index) => (
          <div key={slide.id} className={`rounded-2xl border p-4 space-y-3 ${slide.active ? 'border-slate-200 bg-slate-50/70' : 'border-dashed border-slate-300 bg-white opacity-70'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-900/80 text-white">Slide #{index + 1}</span>
                <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                  <input type="checkbox" checked={slide.active} onChange={(e) => update(index, { active: e.target.checked })} />
                  {slide.active ? 'Đang hiển thị' : 'Đã ẩn'}
                </label>
              </div>
              <div className="flex items-center gap-1">
                <button type="button" onClick={() => move(index, -1)} disabled={index === 0} className="px-2 py-1 text-xs rounded-lg hover:bg-slate-200 disabled:opacity-30" aria-label="Lên">↑</button>
                <button type="button" onClick={() => move(index, 1)} disabled={index === slides.length - 1} className="px-2 py-1 text-xs rounded-lg hover:bg-slate-200 disabled:opacity-30" aria-label="Xuống">↓</button>
                <button type="button" onClick={() => remove(index)} disabled={slides.length <= 1} className="px-2 py-1 text-xs font-semibold text-rose-600 rounded-lg hover:bg-rose-50 disabled:opacity-30">Xóa</button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-[1fr_280px] gap-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className={labelClass}>Dòng nhỏ phía trên (thương hiệu)</label>
                  <input className={inputClass} value={slide.kicker} maxLength={80} onChange={(e) => update(index, { kicker: e.target.value })} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelClass}>Tiêu đề lớn</label>
                  <input className={inputClass} value={slide.title} maxLength={120} onChange={(e) => update(index, { title: e.target.value })} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelClass}>Mô tả ngắn</label>
                  <textarea className={inputClass} rows={2} value={slide.text} maxLength={240} onChange={(e) => update(index, { text: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass}>Chữ trên nút</label>
                  <input className={inputClass} value={slide.ctaText} maxLength={40} onChange={(e) => update(index, { ctaText: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass}>Link khi bấm (bắt đầu bằng /)</label>
                  <input className={inputClass} value={slide.link} placeholder="/products?brand=rilastil" onChange={(e) => update(index, { link: e.target.value })} />
                </div>
                <div className="sm:col-span-2">
                  <label className={labelClass}>Màu nền</label>
                  <div className="flex flex-wrap items-center gap-2">
                    {HERO_BG_PRESETS.map(([color, name]) => (
                      <button
                        key={color}
                        type="button"
                        title={name}
                        aria-label={name}
                        onClick={() => update(index, { bg: color })}
                        className={`h-7 w-7 rounded-full border-2 ${slide.bg.toLowerCase() === color.toLowerCase() ? 'border-[#DC3E63]' : 'border-slate-200'}`}
                        style={{ background: color }}
                      />
                    ))}
                    <input type="color" value={slide.bg} onChange={(e) => update(index, { bg: e.target.value.toUpperCase() })} className="h-7 w-10 cursor-pointer rounded border border-slate-200" aria-label="Chọn màu khác" />
                  </div>
                </div>
                <div className="sm:col-span-2 space-y-2">
                  <label className={labelClass}>Ảnh banner thiết kế sẵn (không bắt buộc)</label>
                  <p className="text-[11px] text-slate-500">
                    Có ảnh Desktop thì slide hiện nguyên tấm ảnh, bỏ qua chữ, màu nền và sản phẩm bên dưới. Tiêu đề vẫn dùng làm mô tả ảnh (SEO). Chữ quan trọng nên đặt giữa ảnh.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <BannerImageField
                      label="Ảnh Desktop"
                      hint={`Khuyến nghị ${HERO_DESKTOP_SIZE.width}×${HERO_DESKTOP_SIZE.height} px (tỉ lệ ~3,8:1)`}
                      value={slide.desktopImage}
                      maxWidth={HERO_DESKTOP_SIZE.width}
                      onChange={(url) => update(index, { desktopImage: url })}
                    />
                    <BannerImageField
                      label="Ảnh Mobile"
                      hint={`Khuyến nghị ${HERO_MOBILE_SIZE.width}×${HERO_MOBILE_SIZE.height} px. Bỏ trống thì điện thoại dùng ảnh Desktop.`}
                      value={slide.mobileImage}
                      maxWidth={HERO_MOBILE_SIZE.width}
                      onChange={(url) => update(index, { mobileImage: url })}
                    />
                  </div>
                  <label className="flex items-center gap-2 text-[12px] text-slate-600">
                    <input
                      type="checkbox"
                      checked={slide.imageFit === 'full'}
                      onChange={(e) => update(index, { imageFit: e.target.checked ? 'full' : 'cover' })}
                    />
                    Hiện đủ ảnh, không cắt (cho ảnh khác tỉ lệ khuyến nghị; khung banner cao theo ảnh)
                  </label>
                </div>
                {Array.from({ length: HERO_IMAGE_LIMIT }, (_, slot) => (
                  <div key={slot} className={slot === 0 ? 'sm:col-span-2' : ''}>
                    <label className={labelClass}>{slot === 0 ? 'Sản phẩm chính (ảnh lớn ở giữa)' : `Sản phẩm phụ ${slot}`}</label>
                    <select className={inputClass} value={slide.images[slot] || ''} onChange={(e) => setImage(index, slot, e.target.value)} disabled={!isReady}>
                      <option value="">— Không chọn —</option>
                      {productOptions.map((p) => <option key={p.id} value={p.id}>{p.brand ? `[${p.brand}] ` : ''}{p.name}</option>)}
                    </select>
                  </div>
                ))}
              </div>

              {slide.desktopImage ? (
              <div className="rounded-xl border border-slate-200 overflow-hidden self-start" aria-label="Xem trước">
                <img src={slide.desktopImage} alt={slide.title} className="w-full h-auto block" />
              </div>
              ) : (
              <div className="rounded-xl p-4 flex flex-col justify-between gap-3 border border-slate-200" style={{ background: slide.bg }} aria-label="Xem trước">
                <div className="space-y-1">
                  <span className="block text-[10px] font-extrabold tracking-wider text-[#BD3F5B]">{slide.kicker}</span>
                  <strong className="block text-base leading-tight text-[#282326]">{slide.title || 'Chưa có tiêu đề'}</strong>
                  {slide.text && <span className="block text-[11px] text-slate-600 line-clamp-2">{slide.text}</span>}
                </div>
                <div className="flex items-end justify-center gap-2 h-24">
                  {slide.images.length === 0 && <span className="text-[11px] text-slate-400 self-center">Chưa chọn sản phẩm</span>}
                  {slide.images.map((id, i) => imageOf(id) && (
                    <img key={id} src={imageOf(id)} alt="" className={`object-contain rounded-lg ${i === 0 ? 'h-24 w-20' : 'h-16 w-14'}`} />
                  ))}
                </div>
                <span className="self-start rounded-lg bg-[#DC3E63] px-3 py-1.5 text-[11px] font-bold text-white">{slide.ctaText}</span>
              </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
