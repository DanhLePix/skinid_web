/** "Phường Tân Bình" → "phuong tan binh": gõ không dấu vẫn tìm được. */
export function foldSearchText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function filterOptions(options, query) {
  const needle = foldSearchText(query);
  if (!needle) return options;
  const words = needle.split(' ');
  return options.filter((option) => {
    const haystack = foldSearchText(option.label);
    return words.every((word) => haystack.includes(word));
  });
}
