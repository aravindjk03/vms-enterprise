/**
 * "Type or pick" field: a text box that offers a dropdown of known values (from /api/v1/lookups/:kind
 * or a fixed list) and still accepts anything typed. Follows the WAI-ARIA combobox pattern: arrow keys
 * move through the list, Enter picks, Escape closes, the chevron shows the usual values.
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { apiRequest } from '../../../api/client.js';

export interface Suggestion {
  value: string;
  label: string;
  detail?: string;
  id?: string;
}

export interface SuggestInputProps {
  value: string;
  /** Called on every keystroke (picked = undefined) and when a suggestion is chosen. */
  onChange: (value: string, picked?: Suggestion) => void;
  /** A lookup kind (server list) or a fixed list of values. */
  source: string | Array<string | Suggestion>;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  maxLength?: number;
  required?: boolean;
  autoFocus?: boolean;
  style?: React.CSSProperties;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  /** Upper-case what is typed (vehicle numbers). */
  uppercase?: boolean;
  'aria-label'?: string;
  'aria-describedby'?: string;
}

const box: React.CSSProperties = {
  width: '100%', height: '40px', padding: '0 36px 0 12px', border: `1px solid ${colors.slate[300]}`, borderRadius: '8px', fontSize: '14px',
  background: '#fff', color: colors.slate[900], boxSizing: 'border-box',
};

const cache = new Map<string, { at: number; items: Suggestion[] }>();

export const SuggestInput: React.FC<SuggestInputProps> = props => {
  const { value, onChange, source, placeholder, disabled, maxLength = 255, required, autoFocus, style, inputMode, uppercase } = props;
  const autoId = useId();
  const inputId = props.id ?? `suggest-${autoId}`;
  const listId = `${inputId}-list`;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const fixed = Array.isArray(source) ? source.map(s => (typeof s === 'string' ? { value: s, label: s } : s)) : null;

  const load = (text: string) => {
    if (fixed) {
      const t = text.trim().toLowerCase();
      setItems(fixed.filter(s => !t || s.label.toLowerCase().includes(t) || s.value.toLowerCase().includes(t)).slice(0, 50));
      return;
    }
    const key = `${source}|${text.trim().toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 30_000) {
      setItems(hit.items);
      return;
    }
    const n = ++seq.current;
    setLoading(true);
    apiRequest<{ items: Suggestion[] }>(`/api/v1/lookups/${source}?q=${encodeURIComponent(text.trim())}`)
      .then(r => {
        cache.set(key, { at: Date.now(), items: r.items });
        if (n === seq.current) setItems(r.items);
      })
      .catch(() => n === seq.current && setItems([]))
      .finally(() => n === seq.current && setLoading(false));
  };

  // Suggestions follow what is typed (debounced), but only while the list is open.
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => load(value), fixed ? 0 : 200);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, open, typeof source === 'string' ? source : JSON.stringify(source)]);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const pick = (s: Suggestion) => {
    onChange(s.value, s);
    setOpen(false);
    setActive(-1);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) setOpen(true);
      setActive(a => Math.min(items.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(a => Math.max(-1, a - 1));
    } else if (e.key === 'Enter' && open && active >= 0 && items[active]) {
      e.preventDefault();
      pick(items[active]);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      setOpen(false);
    }
  };

  const showList = open && (items.length > 0 || loading);
  return (
    <div ref={wrap} style={{ position: 'relative', ...style }}>
      <input
        id={inputId}
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        aria-label={props['aria-label']}
        aria-describedby={props['aria-describedby']}
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={maxLength}
        required={required}
        autoFocus={autoFocus}
        inputMode={inputMode}
        onChange={e => {
          onChange(uppercase ? e.target.value.toUpperCase() : e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKey}
        style={box}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Show suggestions"
        disabled={disabled}
        onMouseDown={e => e.preventDefault()}
        onClick={() => setOpen(o => !o)}
        style={{ position: 'absolute', right: 4, top: 4, height: 32, width: 30, border: 'none', background: 'none', color: colors.slate[500], cursor: 'pointer', display: 'grid', placeItems: 'center' }}
      >
        {loading ? <Loader2 size={15} className="spin" /> : <ChevronDown size={16} />}
      </button>
      {showList && (
        <ul
          id={listId}
          role="listbox"
          style={{
            position: 'absolute', zIndex: 60, top: 'calc(100% + 4px)', left: 0, right: 0, maxHeight: 260, overflowY: 'auto', margin: 0, padding: 4, listStyle: 'none',
            background: '#fff', border: `1px solid ${colors.slate[200]}`, borderRadius: 10, boxShadow: '0 10px 30px rgba(15,23,42,.12)',
          }}
        >
          {items.map((s, i) => (
            <li
              key={`${s.id ?? ''}:${s.value}`}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={e => e.preventDefault()}
              onClick={() => pick(s)}
              onMouseEnter={() => setActive(i)}
              style={{ padding: '8px 10px', borderRadius: 7, cursor: 'pointer', background: i === active ? colors.primary[50] : 'transparent', fontSize: 14 }}
            >
              <div style={{ color: colors.slate[900] }}>{s.label}</div>
              {s.detail && <div style={{ fontSize: 12, color: colors.slate[500] }}>{s.detail}</div>}
            </li>
          ))}
          {loading && !items.length && <li style={{ padding: '8px 10px', fontSize: 13, color: colors.slate[500] }}>Looking…</li>}
        </ul>
      )}
    </div>
  );
};
