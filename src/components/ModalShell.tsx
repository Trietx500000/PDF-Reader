import React, { useEffect, useRef } from 'react';

interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  align?: 'center' | 'top';
  maxWidthClass?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Zero-dependency accessible modal wrapper using native HTML <dialog>.
 * Provides automatic focus trapping, Escape handling, focus restoration,
 * and Folio's warm theme-matched scrim backdrop.
 */
export const ModalShell: React.FC<ModalShellProps> = ({
  open,
  onClose,
  ariaLabel,
  align = 'center',
  maxWidthClass = 'max-w-xl',
  className = '',
  children,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-label={ariaLabel}
      onCancel={(e) => {
        e.preventDefault();
        onCloseRef.current();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onCloseRef.current();
        }
      }}
      className={`fixed inset-0 m-0 max-h-none max-w-none w-full h-full bg-transparent p-3 sm:p-4 pt-[max(0.75rem,var(--safe-top))] pb-[max(0.75rem,var(--safe-bottom))] flex justify-center backdrop:bg-[var(--surface-scrim)] ${
        align === 'top' ? 'items-start pt-[max(3.5rem,var(--safe-top))] sm:pt-20' : 'items-center'
      }`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-full ${maxWidthClass} max-h-[88dvh] flex flex-col border folio-tray-shadow folio-radius-ui overflow-hidden ${className}`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        {children}
      </div>
    </dialog>
  );
};
