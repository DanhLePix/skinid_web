import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { filterOptions } from './searchText.js';
import './SearchableSelect.css';

/**
 * Ô chọn có gõ để tìm (thay cho <select> khi danh sách dài như tỉnh/phường).
 * options: [{ value, label }]; onChange nhận value đã chọn.
 * Gõ chữ chưa chọn thì khi rời ô sẽ trả về lựa chọn cũ, nên value luôn là một mục hợp lệ.
 */
export default function SearchableSelect({
  id,
  options,
  value,
  onChange,
  placeholder = 'Chọn…',
  disabled = false,
  required = false,
  ariaLabel,
  emptyText = 'Không tìm thấy kết quả'
}) {
  const listId = useId();
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  const selected = options.find((option) => String(option.value) === String(value));
  const filtered = useMemo(() => filterOptions(options, query), [options, query]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    listRef.current.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const openList = () => {
    if (disabled) return;
    setQuery('');
    const index = selected ? options.indexOf(selected) : 0;
    setActive(Math.max(0, index));
    setOpen(true);
  };

  const choose = (option) => {
    if (!option) return;
    onChange(String(option.value));
    setOpen(false);
    setQuery('');
  };

  const onKeyDown = (event) => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      event.preventDefault();
      openList();
      return;
    }
    if (!open) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => Math.min(filtered.length - 1, index + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(filtered[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setQuery('');
    } else if (event.key === 'Tab') {
      setOpen(false);
      setQuery('');
    }
  };

  return (
    <div className={`searchable-select ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''}`}>
      <input
        ref={inputRef}
        id={id}
        className="searchable-select-input"
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        required={required}
        disabled={disabled}
        placeholder={open && selected ? selected.label : placeholder}
        value={open ? query : selected?.label || ''}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          if (!open) setOpen(true);
        }}
        onFocus={openList}
        onClick={() => { if (!open) openList(); }}
        onBlur={() => { setOpen(false); setQuery(''); }}
        onKeyDown={onKeyDown}
      />
      <span className="searchable-select-chevron" aria-hidden="true" />
      {open && (
        <ul ref={listRef} id={listId} role="listbox" className="searchable-select-list">
          {filtered.length ? filtered.map((option, index) => (
            <li
              key={option.value}
              data-index={index}
              role="option"
              aria-selected={String(option.value) === String(value)}
              className={`${index === active ? 'is-active' : ''} ${String(option.value) === String(value) ? 'is-selected' : ''}`}
              // mousedown, not click: the input's blur would close the list before a click lands.
              onMouseDown={(event) => { event.preventDefault(); choose(option); }}
              onMouseEnter={() => setActive(index)}
            >
              {option.label}
            </li>
          )) : <li className="searchable-select-empty">{emptyText}</li>}
        </ul>
      )}
    </div>
  );
}
