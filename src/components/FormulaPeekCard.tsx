import React, { useRef } from 'react';
import { ChevronDown, ChevronUp, GripHorizontal, Pin, X } from 'lucide-react';
import type { FormulaPeekItem } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';

interface FormulaPeekCardProps {
  docHash: string;
  peek: FormulaPeekItem;
}

export const FormulaPeekCard: React.FC<FormulaPeekCardProps> = ({ docHash, peek }) => {
  const updateFormulaPeek = useFolioStore((s) => s.updateFormulaPeek);
  const removeFormulaPeek = useFolioStore((s) => s.removeFormulaPeek);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  return (
    <div
      className="fixed z-40 border folio-tray-shadow folio-radius-ui overflow-hidden select-none"
      style={{
        left: peek.xPx,
        top: peek.yPx,
        width: peek.widthPx,
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 94%, transparent)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        backdropFilter: 'blur(6px)',
      }}
    >
      <div
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            sx: e.clientX,
            sy: e.clientY,
            ox: peek.xPx,
            oy: peek.yPx,
          };
        }}
        onPointerMove={(e) => {
          if (!dragRef.current) return;
          updateFormulaPeek(docHash, peek.id, {
            xPx: Math.max(8, dragRef.current.ox + (e.clientX - dragRef.current.sx)),
            yPx: Math.max(48, dragRef.current.oy + (e.clientY - dragRef.current.sy)),
          });
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        className="px-2.5 py-1.5 flex items-center justify-between gap-2 border-b cursor-grab active:cursor-grabbing"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <div className="flex items-center gap-1.5 text-[11px] font-medium truncate">
          <Pin size={11} style={{ color: 'var(--accent)' }} />
          <GripHorizontal size={12} className="opacity-45" />
          <span className="truncate">{peek.title}</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => updateFormulaPeek(docHash, peek.id, { collapsed: !peek.collapsed })}
            className="w-5 h-5 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            {peek.collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </button>
          <button
            type="button"
            onClick={() => removeFormulaPeek(docHash, peek.id)}
            className="w-5 h-5 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {!peek.collapsed && (
        <div className="p-2 bg-white/80 max-h-[210px] overflow-auto">
          <img
            src={peek.dataUrl}
            alt={peek.title}
            className="w-full h-auto object-contain folio-radius-paper"
            draggable={false}
          />
        </div>
      )}
    </div>
  );
};
