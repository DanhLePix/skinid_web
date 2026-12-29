import test from 'node:test';
import assert from 'node:assert/strict';
import { foldSearchText, filterOptions } from '../src/shared/ui/searchText.js';

const wards = [
  { value: '1', label: 'Phường Tân Bình' },
  { value: '2', label: 'Phường Tân Sơn Nhất' },
  { value: '3', label: 'Phường Bình Thạnh' },
  { value: '4', label: 'Xã Đông Thạnh' }
];

test('bỏ dấu và chữ đ khi so khớp', () => {
  assert.equal(foldSearchText('  Phường  Tân Bình '), 'phuong tan binh');
  assert.equal(foldSearchText('Đông'), 'dong');
});

test('gõ có dấu hoặc không dấu đều tìm được', () => {
  assert.deepEqual(filterOptions(wards, 'tan binh').map(o => o.value), ['1']);
  assert.deepEqual(filterOptions(wards, 'Tân Bình').map(o => o.value), ['1']);
  assert.deepEqual(filterOptions(wards, 'dong').map(o => o.value), ['4']);
});

test('nhiều từ không cần liền nhau, ô trống trả về tất cả', () => {
  assert.deepEqual(filterOptions(wards, 'binh phuong').map(o => o.value), ['1', '3']);
  assert.equal(filterOptions(wards, '').length, 4);
  assert.equal(filterOptions(wards, 'khong co').length, 0);
});
