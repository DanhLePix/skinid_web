// new URL(..., import.meta.url): Vite đóng gói ảnh khi build, Node (test) vẫn nạp được file này.
const triAnDesktop = new URL('../assets/images/banners/tri-an-cuoi-nam-2400.webp', import.meta.url).pathname;
const triAnMobile = new URL('../assets/images/banners/tri-an-cuoi-nam-1200.webp', import.meta.url).pathname;

// Banner chính trang chủ (3 slide tự chuyển). Admin chỉnh trong tab CMS,
// lưu ở Firestore pages/home.heroSlides; file này là giá trị mặc định khi chưa cấu hình.
export const HERO_SLIDE_LIMIT = 6;
export const HERO_IMAGE_LIMIT = 3;
// Kích thước khuyến nghị (gấp đôi khung hiển thị 1208×316 và 343×406 cho màn hình nét).
export const HERO_DESKTOP_SIZE = { width: 2416, height: 632 };
export const HERO_MOBILE_SIZE = { width: 1080, height: 1280 };

export const HERO_BG_PRESETS = [
  ['#FFF2F4', 'Hồng'],
  ['#F1F6F3', 'Xanh lá nhạt'],
  ['#F6F0FA', 'Tím nhạt'],
  ['#FFF6EC', 'Cam nhạt'],
  ['#EEF4FB', 'Xanh dương nhạt'],
  ['#F5F3F0', 'Be']
];

export const DEFAULT_HERO_SLIDES = [
  {
    id: 'hero_tri_an_cuoi_nam',
    active: true,
    kicker: 'FIELDMAN GROUP × SKINID',
    title: 'Tri ân cuối năm: bình luận SKINID50 giảm 50% 1 sản phẩm cho đơn đầu tiên',
    text: 'Bình luận số điện thoại dưới bài viết trên Fanpage SkinID, like bài viết và follow fanpage để dùng mã SKINID50.',
    ctaText: 'Mua ngay',
    link: '/products',
    bg: '#FFF2F4',
    images: [],
    desktopImage: triAnDesktop,
    mobileImage: triAnMobile,
    // Ảnh 2400×1030 khác tỉ lệ khung banner: hiện đủ, không cắt chữ.
    imageFit: 'full'
  },
  {
    id: 'hero_rilastil',
    active: true,
    kicker: 'DƯỢC MỸ PHẨM Ý · RILASTIL',
    title: 'Chăm da theo cách của bạn',
    text: 'Giá đã gồm VAT, giao miễn phí toàn quốc, thanh toán khi nhận hàng.',
    ctaText: 'Mua ngay',
    link: '/products?brand=rilastil',
    bg: '#FFF2F4',
    images: ['rilastil-2067', 'rilastil-2103', 'rilastil-1856']
  },
  {
    id: 'hero_twon',
    active: true,
    kicker: 'CHĂM SÓC CƠ THỂ · TWON',
    title: 'Da mịn thơm hương nước hoa',
    text: 'Sữa tắm, kem body và kem ủ trắng dưỡng sáng da mỗi ngày.',
    ctaText: 'Mua ngay',
    link: '/products?brand=twon',
    bg: '#F1F6F3',
    images: ['twon-sua-tam', 'twon-body-lotion', 'twon-kem-u-trang']
  },
  {
    id: 'hero_dvah',
    active: true,
    kicker: "NƯỚC HOA 10ML · D'VAH",
    title: 'Mùi hương riêng, nhỏ gọn mang theo',
    text: '5 mùi hương an toàn cho da, lưu hương lâu, giao miễn phí.',
    ctaText: 'Mua ngay',
    link: '/products?brand=dvah',
    bg: '#F6F0FA',
    images: ['dvah-tanmaya', 'dvah-rakta', 'dvah-sarika']
  }
];

const text = (value, max) => String(value ?? '').trim().slice(0, max);

// Link chỉ nhận đường dẫn nội bộ ("/...") để banner không dẫn ra trang lạ.
const safeLink = (value) => {
  const link = text(value, 300);
  return link.startsWith('/') && !link.startsWith('//') ? link : '/products';
};

// Ảnh banner thiết kế sẵn (admin upload): chỉ nhận https:// hoặc đường dẫn nội bộ.
const safeImage = (value) => {
  const url = text(value, 500);
  if (url.startsWith('https://')) return url;
  return url.startsWith('/') && !url.startsWith('//') ? url : '';
};

const safeColor = (value) => (/^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#FFF2F4');

export function normalizeHeroSlide(slide, index = 0) {
  const images = Array.isArray(slide?.images) ? slide.images.map((id) => text(id, 120)).filter(Boolean) : [];
  return {
    id: text(slide?.id, 60) || `hero_${index + 1}`,
    active: slide?.active !== false,
    kicker: text(slide?.kicker, 80),
    title: text(slide?.title, 120),
    text: text(slide?.text, 240),
    ctaText: text(slide?.ctaText, 40) || 'Mua ngay',
    link: safeLink(slide?.link),
    bg: safeColor(slide?.bg),
    images: [...new Set(images)].slice(0, HERO_IMAGE_LIMIT),
    // Có ảnh desktop thì slide hiện nguyên tấm ảnh thay cho chữ + ảnh sản phẩm.
    desktopImage: safeImage(slide?.desktopImage),
    mobileImage: safeImage(slide?.mobileImage),
    // 'full': hiện trọn ảnh theo tỉ lệ thật (banner khác tỉ lệ khuyến nghị); 'cover': cắt vừa khung.
    imageFit: slide?.imageFit === 'full' ? 'full' : 'cover'
  };
}

export function normalizeHeroSlides(slides) {
  if (!Array.isArray(slides) || slides.length === 0) return DEFAULT_HERO_SLIDES.map(normalizeHeroSlide);
  return slides.slice(0, HERO_SLIDE_LIMIT).map(normalizeHeroSlide);
}
