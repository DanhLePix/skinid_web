import Header from '../components/layout/Header.jsx';
import Footer from '../components/layout/Footer.jsx';
import OfferBar from '../components/layout/OfferBar.jsx';
import MobileNav from '../components/layout/MobileNav.jsx';
import ProductCatalog from '../features/catalog/ProductCatalog.jsx';
import StorefrontModals from '../components/dialogs/StorefrontModals.jsx';
import ProductDetailModal from '../features/catalog/ProductDetailModal.jsx';
import usePageMetadata from '../hooks/usePageMetadata.js';

export default function ProductsPage() {
  usePageMetadata({ title: 'Tất cả sản phẩm — SkinID.vn', description: 'Khám phá mỹ phẩm chính hãng. Tìm sản phẩm theo thương hiệu, danh mục và nhu cầu làn da tại SkinID.' });
  return <><OfferBar /><Header /><main className="products-page mk-page"><div className="mk-container mk-listing"><nav className="mk-breadcrumb" aria-label="Đường dẫn"><a href="/">Trang chủ</a> › <span aria-current="page">Sản phẩm</span></nav><h1 className="sr-only">Tất cả sản phẩm SkinID</h1><ProductCatalog /></div></main><Footer /><MobileNav /><StorefrontModals /><ProductDetailModal /></>;
}
