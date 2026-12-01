import React, { useEffect, useState } from 'react';
import { useFolioStore } from '@/store/useFolioStore';

interface ReadingRulerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export const ReadingRuler: React.FC<ReadingRulerProps> = ({ containerRef }) => {
  const mode = useFolioStore((s) => s.mode);
  const readingRuler = useFolioStore((s) => s.preferences.readingRuler);
  const lines = useFolioStore((s) => s.preferences.readingRulerLines);

  const [yPos, setYPos] = useState<number>(280);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mode !== 'read' || !readingRuler) return;

    const handleMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      setYPos(e.clientY - rect.top);
    };
    el.addEventListener('pointermove', handleMove, { passive: true });
    return () => el.removeEventListener('pointermove', handleMove);
  }, [containerRef, mode, readingRuler]);

  if (mode !== 'read' || !readingRuler) return null;

  const bandHeight = lines * 24;

  return (
    <div
      className="pointer-events-none absolute left-0 right-0 z-20 transition-[top] duration-75"
      style={{
        top: Math.max(0, yPos - bandHeight / 2),
        height: bandHeight,
        backgroundColor: 'color-mix(in srgb, var(--accent) 9%, transparent)',
        borderTop: '1px solid color-mix(in srgb, var(--accent) 22%, transparent)',
        borderBottom: '1px solid color-mix(in srgb, var(--accent) 22%, transparent)',
      }}
    />
  );
};
