import React, { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A sideways-scrolling area that shows a soft edge where more content is hidden, so a wide table on a
 * phone says "there is more to the right" instead of silently cutting columns off.
 */
export const HorizontalScroll: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges(e => (e.left === left && e.right === right ? e : { left, right }));
  }, []);
  useEffect(() => {
    measure();
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [measure]);
  const shade = (side: 'left' | 'right'): React.CSSProperties => ({
    position: 'absolute',
    top: 0,
    bottom: 0,
    [side]: 0,
    width: '28px',
    pointerEvents: 'none',
    background: `linear-gradient(to ${side === 'left' ? 'right' : 'left'}, rgba(15, 23, 42, 0.12), rgba(15, 23, 42, 0))`,
  });
  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <div ref={ref} onScroll={measure} style={{ overflowX: 'auto', width: '100%' }}>
        {children}
      </div>
      {edges.left && <div aria-hidden="true" style={shade('left')} />}
      {edges.right && <div aria-hidden="true" style={shade('right')} />}
    </div>
  );
};
