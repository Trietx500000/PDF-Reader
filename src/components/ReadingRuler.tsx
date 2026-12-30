import React, { useEffect, useRef } from 'react';
import { useFolioStore } from '@/store/useFolioStore';

interface ReadingRulerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export const ReadingRuler: React.FC<ReadingRulerProps> = ({ containerRef }) => {
  const mode = useFolioStore((s) => s.mode);
  const readingRuler = useFolioStore((s) => s.preferences.readingRuler);
  const lines = useFolioStore((s) => s.preferences.readingRulerLines);
  const epubFontSizePx = useFolioStore((s) => s.preferences.epubFontSizePx);
  const epubLineHeight = useFolioStore((s) => s.preferences.epubLineHeight);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const isEpub = useFolioStore((s) =>
    Boolean(
      s.activeDocHash &&
        s.library.find((d) => d.docHash === s.activeDocHash)?.format === 'epub'
    )
  );
  const zoom = useFolioStore((s) =>
    activeDocHash ? (s.sidecars[activeDocHash]?.zoom ?? 1) : 1
  );

  const rulerRef = useRef<HTMLDivElement>(null);
  const linePx = isEpub ? epubFontSizePx * epubLineHeight : 24 * Math.max(0.75, Math.min(2, zoom));
  const bandHeight = Math.round(lines * linePx);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mode !== 'read' || !readingRuler) return;

    let cachedTop = el.getBoundingClientRect().top;
    let rafId = 0;
    let pendingY = 280 - bandHeight / 2;

    const applyTransform = () => {
      rafId = 0;
      const ruler = rulerRef.current;
      if (ruler) {
        ruler.style.transform = `translate3d(0, ${Math.max(0, pendingY)}px, 0)`;
      }
    };

    const scheduleY = (clientY: number) => {
      pendingY = clientY - cachedTop - bandHeight / 2;
      if (!rafId) rafId = requestAnimationFrame(applyTransform);
    };

    const measureTop = () => {
      cachedTop = el.getBoundingClientRect().top;
    };

    const handleEnter = (e: PointerEvent) => {
      measureTop();
      scheduleY(e.clientY);
    };
    const handleMove = (e: PointerEvent) => scheduleY(e.clientY);

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measureTop) : null;
    ro?.observe(el);
    window.addEventListener('resize', measureTop, { passive: true });
    el.addEventListener('pointerenter', handleEnter, { passive: true });
    el.addEventListener('pointermove', handleMove, { passive: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', measureTop);
      el.removeEventListener('pointerenter', handleEnter);
      el.removeEventListener('pointermove', handleMove);
    };
  }, [containerRef, mode, readingRuler, bandHeight]);

  if (mode !== 'read' || !readingRuler) return null;

  return (
    <div
      ref={rulerRef}
      aria-hidden="true"
      className="pointer-events-none absolute top-0 left-0 right-0 z-20 will-change-transform"
      style={{
        transform: `translate3d(0, ${Math.max(0, 280 - bandHeight / 2)}px, 0)`,
        height: bandHeight,
        backgroundColor: 'color-mix(in srgb, var(--accent) 9%, transparent)',
        borderTop: '1px solid color-mix(in srgb, var(--accent) 22%, transparent)',
        borderBottom: '1px solid color-mix(in srgb, var(--accent) 22%, transparent)',
      }}
    />
  );
};
