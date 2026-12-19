import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFolioStore } from '@/store/useFolioStore';

export const BOTTOM_HOVER_TRIGGER_PX = 84;
export const BOTTOM_HOVER_HIDE_DELAY_MS = 380;

/**
 * Pure helper computing whether a pointer position lies inside the bottom
 * viewport reveal strip.
 */
export function isPointerNearBottom(
  clientY: number,
  viewportHeight: number,
  triggerPx = BOTTOM_HOVER_TRIGGER_PX
): boolean {
  if (!Number.isFinite(clientY) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return false;
  }
  return viewportHeight - clientY <= triggerPx;
}

/**
 * Checks whether the current viewport supports hover-triggered auto-hide
 * (desktop width >= 768px on hover-capable pointer devices).
 */
export function supportsDesktopHoverAutoHide(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth < 768) return false;
  if (typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(hover: hover)').matches;
}

interface FloatingBottomTrayProps {
  children: React.ReactNode;
  className?: string;
  /** Keep tray revealed while an internal picker or menu is open */
  keepOpen?: boolean;
}

/**
 * Shared fixed bottom toolbar shell used by both StudyToolbar and EditToolbar.
 * Guarantees an identical vertical baseline across modes and handles desktop
 * hover-to-reveal auto-hide cleanly.
 */
export const FloatingBottomTray: React.FC<FloatingBottomTrayProps> = ({
  children,
  className = '',
  keepOpen = false,
}) => {
  const autoHideEnabled = useFolioStore((s) => s.preferences.autoHideBottomToolbar);
  const [desktopHover, setDesktopHover] = useState<boolean>(() =>
    supportsDesktopHoverAutoHide()
  );
  const [revealed, setRevealed] = useState(false);

  const inZoneRef = useRef(false);
  const overTrayRef = useRef(false);
  const trayRef = useRef<HTMLDivElement>(null);
  const keepOpenRef = useRef(keepOpen);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const revealNow = useCallback(() => {
    clearHideTimer();
    setRevealed(true);
  }, [clearHideTimer]);

  const scheduleHideIfIdle = useCallback(() => {
    clearHideTimer();
    if (inZoneRef.current || overTrayRef.current || keepOpenRef.current) {
      return;
    }
    hideTimerRef.current = setTimeout(() => {
      if (!inZoneRef.current && !overTrayRef.current && !keepOpenRef.current) {
        setRevealed(false);
      }
      hideTimerRef.current = null;
    }, BOTTOM_HOVER_HIDE_DELAY_MS);
  }, [clearHideTimer]);

  useEffect(() => {
    keepOpenRef.current = keepOpen;
    if (keepOpen) {
      revealNow();
    } else {
      scheduleHideIfIdle();
    }
  }, [keepOpen, revealNow, scheduleHideIfIdle]);

  useEffect(() => {
    const onResize = () => setDesktopHover(supportsDesktopHoverAutoHide());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const autoHideActive = autoHideEnabled && desktopHover;

  useEffect(() => {
    if (!autoHideActive) {
      clearHideTimer();
      return;
    }

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const near = isPointerNearBottom(e.clientY, window.innerHeight);
      const overTray =
        e.target instanceof Node && Boolean(trayRef.current?.contains(e.target));
      inZoneRef.current = near;
      overTrayRef.current = overTray;
      if (near || overTray || keepOpenRef.current) {
        revealNow();
      } else {
        scheduleHideIfIdle();
      }
    };

    const onDocumentLeave = () => {
      inZoneRef.current = false;
      scheduleHideIfIdle();
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('mouseleave', onDocumentLeave);
    return () => {
      clearHideTimer();
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('mouseleave', onDocumentLeave);
    };
  }, [autoHideActive, clearHideTimer, revealNow, scheduleHideIfIdle]);

  const isVisible = !autoHideActive || revealed || keepOpen;

  return (
    <>
      {/* Subtle bottom handle when auto-hidden on desktop */}
      {autoHideActive && !isVisible && (
        <div
          aria-hidden="true"
          onMouseEnter={() => {
            overTrayRef.current = false;
            inZoneRef.current = true;
            revealNow();
          }}
          className="hidden md:flex fixed bottom-0 left-1/2 -translate-x-1/2 w-56 h-7 z-20 items-end justify-center pb-1.5 cursor-pointer"
        >
          <div
            className="w-10 h-1 rounded-full opacity-35"
            style={{ backgroundColor: 'var(--text-muted)' }}
          />
        </div>
      )}

      <div
        ref={trayRef}
        data-bottom-toolbar-tray="true"
        data-visible={isVisible ? 'true' : 'false'}
        onMouseEnter={() => {
          overTrayRef.current = true;
          revealNow();
        }}
        onMouseLeave={() => {
          overTrayRef.current = false;
          scheduleHideIfIdle();
        }}
        className={`fixed left-1/2 -translate-x-1/2 z-30 max-w-[96vw] md:max-w-[calc(100vw-230px)] lg:max-w-[96vw] folio-bottom-tray transition-[transform,opacity] duration-200 ease-out ${
          isVisible
            ? 'translate-y-0 opacity-100'
            : 'translate-y-[calc(100%+28px)] opacity-0 pointer-events-none'
        } ${className}`}
      >
        {children}
      </div>
    </>
  );
};
