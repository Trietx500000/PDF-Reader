import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Bookmark,
  Camera,
  ClipboardPaste,
  Copy,
  Download,
  FilePlus2,
  Highlighter,
  Loader2,
  Maximize2,
  Pencil,
  Pin,
  Redo2,
  RotateCw,
  ScanText,
  Search,
  Sigma,
  Sparkles,
  StickyNote,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import type { PageEntry, SelectedElement } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { pdfEngine } from '@/lib/pdfEngine';
import {
  prepareMixTexFromUrl,
  preparePageTextImagePayload,
  recognizeFormulaLatex,
  recognizePageText,
} from '@/lib/ocrModels';
import { saveOcrPage, saveSearchPages } from '@/lib/storage';
import { copyPngBlobToClipboard, saveScreenshotFile } from '@/lib/pdfScreenshot';

export type ContextMenuState =
  | {
      kind: 'selection';
      x: number;
      y: number;
      pageId: string;
      pdfPageIndex: number;
      visualPageNum: number;
      text: string;
      rects: { x: number; y: number; width: number; height: number }[];
    }
  | {
      kind: 'element';
      x: number;
      y: number;
      element: SelectedElement;
      pageId: string;
      visualPageNum: number;
    }
  | {
      kind: 'empty';
      x: number;
      y: number;
      pageId: string;
      pdfPageIndex: number;
      visualPageNum: number;
      entry: PageEntry;
      normX: number;
      normY: number;
    };

export function getContextMenuCategory(menu: ContextMenuState): string {
  if (menu.kind === 'selection') return 'selection';
  if (menu.kind === 'element') return `element:${menu.element.kind}`;
  return `empty:${menu.entry.kind}`;
}

interface CanvasContextMenuProps {
  docHash: string;
  menu: ContextMenuState | null;
  onClose: () => void;
  onEditElement?: (el: SelectedElement) => void;
  onPasteAt?: (pageId: string, normX: number, normY: number) => void;
  onQuickAddAt?: (kind: 'text' | 'math' | 'note', pageId: string, normX: number, normY: number) => void;
}

export const CanvasContextMenu: React.FC<CanvasContextMenuProps> = ({
  docHash,
  menu,
  onClose,
  onEditElement,
  onPasteAt,
  onQuickAddAt,
}) => {
  const duplicateElement = useFolioStore((s) => s.duplicateElement);
  const reorderElement = useFolioStore((s) => s.reorderElement);
  const deleteElement = useFolioStore((s) => s.deleteElement);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());
  const insertScratchPage = useFolioStore((s) => s.insertScratchPage);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);
  const preferences = useFolioStore((s) => s.preferences);
  const addHighlight = useFolioStore((s) => s.addHighlight);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const addFormulaPeek = useFolioStore((s) => s.addFormulaPeek);
  const addMathNode = useFolioStore((s) => s.addMathNode);
  const toggleBookmark = useFolioStore((s) => s.toggleBookmark);
  const mutateSidecar = useFolioStore((s) => s.mutateSidecar);
  const setMode = useFolioStore((s) => s.setMode);
  const setEditTool = useFolioStore((s) => s.setEditTool);
  const openSearch = useFolioStore((s) => s.openSearch);
  const openExportModal = useFolioStore((s) => s.openExportModal);
  const setScreenshotMode = useFolioStore((s) => s.setScreenshotMode);
  const setScreenshotDraft = useFolioStore((s) => s.setScreenshotDraft);
  const setSelectedElement = useFolioStore((s) => s.setSelectedElement);
  const showToast = useFolioStore((s) => s.showToast);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!menu) return;
    setBusyAction(null);
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (
        menuRef.current &&
        e.target instanceof Node &&
        menuRef.current.contains(e.target)
      ) {
        return;
      }
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    const onBlurOrResize = () => onCloseRef.current();

    window.addEventListener('pointerdown', onOutsidePointerDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlurOrResize);
    window.addEventListener('resize', onBlurOrResize);
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlurOrResize);
      window.removeEventListener('resize', onBlurOrResize);
    };
  }, [menu]);

  if (!menu) return null;

  const left = Math.min(menu.x, Math.max(8, window.innerWidth - 236));
  const top = Math.min(menu.y, Math.max(8, window.innerHeight - 360));

  const Divider = () => (
    <div
      className="my-1 border-t"
      style={{ borderColor: 'var(--divider-hairline)' }}
    />
  );

  const itemBtn = (
    key: string,
    label: string,
    icon: React.ReactNode,
    onClick: () => void,
    opts?: { shortcut?: string; danger?: boolean; disabled?: boolean }
  ) => (
    <button
      key={key}
      type="button"
      role="menuitem"
      disabled={opts?.disabled}
      onClick={onClick}
      className="folio-menu-item w-full px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 disabled:opacity-35 cursor-pointer"
      style={opts?.danger ? { color: 'var(--status-danger)' } : undefined}
    >
      <span className="flex items-center gap-2 min-w-0 truncate">
        {icon}
        <span className="truncate">{label}</span>
      </span>
      {opts?.shortcut && <span className="text-[10px] opacity-55 shrink-0">{opts.shortcut}</span>}
    </button>
  );

  const renderSelectionMenu = () => {
    if (menu.kind !== 'selection') return null;
    return (
      <>
        {itemBtn(
          'copy-sel',
          'Copy Selected Text',
          <Copy size={13} />,
          () => {
            void navigator.clipboard?.writeText(menu.text).catch(() => {});
            showToast('Copied text to clipboard');
            onClose();
          },
          { shortcut: 'Ctrl+C' }
        )}
        {itemBtn(
          'hl-amber',
          'Highlight Amber',
          <Highlighter size={13} style={{ color: '#D9A73E' }} />,
          () => {
            if (menu.rects.length > 0) {
              addHighlight(docHash, {
                id: `hl-${Date.now()}`,
                pageIndex: menu.pdfPageIndex,
                pageId: menu.pageId,
                rects: menu.rects,
                color: 'amber',
                text: menu.text,
                createdAt: Date.now(),
              });
              window.getSelection()?.removeAllRanges();
            }
            onClose();
          }
        )}
        {itemBtn(
          'hl-coral',
          'Highlight Coral',
          <Highlighter size={13} style={{ color: '#E07A5F' }} />,
          () => {
            if (menu.rects.length > 0) {
              addHighlight(docHash, {
                id: `hl-${Date.now()}`,
                pageIndex: menu.pdfPageIndex,
                pageId: menu.pageId,
                rects: menu.rects,
                color: 'coral',
                text: menu.text,
                createdAt: Date.now(),
              });
              window.getSelection()?.removeAllRanges();
            }
            onClose();
          }
        )}
        {itemBtn(
          'note-quote',
          'Create Note from Quote',
          <StickyNote size={13} style={{ color: 'var(--accent)' }} />,
          () => {
            const r = menu.rects[0];
            addNoteBox(docHash, {
              id: `note-${Date.now()}`,
              pageId: menu.pageId,
              x: r ? Math.min(0.65, r.x) : 0.14,
              y: r ? Math.min(0.8, r.y + r.height + 0.02) : 0.18,
              width: 0.36,
              content: `> ${menu.text}`,
              createdAt: Date.now(),
            });
            window.getSelection()?.removeAllRanges();
            onClose();
          }
        )}
        {itemBtn(
          'search-sel',
          'Search in Document',
          <Search size={13} />,
          () => {
            openSearch(false, menu.text.trim().slice(0, 80));
            onClose();
          }
        )}
        <Divider />
        {itemBtn(
          'snip-sel',
          'Screenshot Region…',
          <Camera size={13} style={{ color: 'var(--accent)' }} />,
          () => {
            setScreenshotMode(true);
            showToast('Drag a box on any page to screenshot');
            onClose();
          },
          { shortcut: 'Ctrl+Shift+X' }
        )}
      </>
    );
  };

  const renderElementMenu = () => {
    if (menu.kind !== 'element') return null;
    const el = menu.element;

    const pastedImg =
      el.kind === 'image' ? sidecar?.images.find((i) => i.id === el.id) : undefined;
    const textBox =
      el.kind === 'text' ? sidecar?.textBoxes.find((t) => t.id === el.id) : undefined;
    const mathNode =
      el.kind === 'math' ? sidecar?.mathNodes.find((m) => m.id === el.id) : undefined;
    const highlightItem =
      el.kind === 'highlight' ? sidecar?.highlights.find((h) => h.id === el.id) : undefined;

    return (
      <>
        {(el.kind === 'text' || el.kind === 'math') &&
          itemBtn('edit', 'Edit', <Pencil size={13} />, () => {
            onEditElement?.(el);
            onClose();
          })}

        {textBox &&
          itemBtn('copy-tb', 'Copy Text', <Copy size={13} />, () => {
            void navigator.clipboard?.writeText(textBox.text).catch(() => {});
            showToast('Copied text box');
            onClose();
          })}

        {mathNode &&
          itemBtn('copy-math', 'Copy LaTeX', <Copy size={13} />, () => {
            void navigator.clipboard?.writeText(mathNode.latex).catch(() => {});
            showToast('Copied LaTeX');
            onClose();
          })}

        {highlightItem &&
          itemBtn(
            'swap-hl',
            highlightItem.color === 'amber' ? 'Switch to Coral' : 'Switch to Amber',
            <Highlighter size={13} style={{ color: highlightItem.color === 'amber' ? '#E07A5F' : '#D9A73E' }} />,
            () => {
              mutateSidecar(
                docHash,
                (prev) => ({
                  ...prev,
                  highlights: prev.highlights.map((h) =>
                    h.id === highlightItem.id
                      ? { ...h, color: h.color === 'amber' ? 'coral' : 'amber' }
                      : h
                  ),
                }),
                true
              );
              onClose();
            }
          )}

        {pastedImg && (
          <>
            {itemBtn('copy-img', 'Copy Image', <Copy size={13} />, () => {
              void fetch(pastedImg.dataUrl)
                .then((r) => r.blob())
                .then((blob) => copyPngBlobToClipboard(blob))
                .then(() => showToast('Image copied to clipboard'))
                .catch((err) => showToast(err instanceof Error ? err.message : 'Copy failed'))
                .finally(() => onClose());
            })}
            {itemBtn('save-img', 'Save Image as PNG…', <Download size={13} />, () => {
              void fetch(pastedImg.dataUrl)
                .then((r) => r.arrayBuffer())
                .then((buf) =>
                  saveScreenshotFile(
                    new Uint8Array(buf),
                    `image_p${menu.visualPageNum}.png`,
                    'png'
                  )
                )
                .then(() => showToast('Saved PNG image'))
                .catch((err) => showToast(err instanceof Error ? err.message : 'Save failed'))
                .finally(() => onClose());
            })}
            {itemBtn('pin-img', 'Pin as Floating Peek', <Pin size={13} />, () => {
              addFormulaPeek(docHash, {
                id: `peek-${Date.now()}`,
                sourcePageIndex: Math.max(0, menu.visualPageNum - 1),
                title: `Pinned Image · p.${menu.visualPageNum}`,
                dataUrl: pastedImg.dataUrl,
                xPx: Math.max(24, window.innerWidth - 340),
                yPx: 76,
                widthPx: 300,
                heightPx: 180,
                collapsed: false,
              });
              showToast('Pinned image');
              onClose();
            })}
            {itemBtn(
              'ocr-math-img',
              busyAction === 'math' ? 'Scanning LaTeX…' : 'Scan Math (LaTeX)',
              busyAction === 'math' ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />,
              () => {
                setBusyAction('math');
                void prepareMixTexFromUrl(pastedImg.dataUrl)
                  .then((prepared) =>
                    recognizeFormulaLatex({
                      prepared,
                      modelId: preferences.activeOcrModelId ?? 'mixtex-onnx',
                      customModelDir: preferences.ocrCustomModelPath,
                      customRuntimePath: preferences.ocrCustomRuntimePath,
                      endpointUrl: preferences.ocrLocalEndpointUrl,
                      maxTokens: preferences.ocrMaxTokens,
                    })
                  )
                  .then((res) => {
                    const id = `math-${Date.now()}`;
                    addMathNode(docHash, {
                      id,
                      pageId: menu.pageId,
                      x: pastedImg.x,
                      y: Math.min(0.9, pastedImg.y + pastedImg.height + 0.01),
                      latex: res.latex,
                      fontSizePt: 16,
                      color: useFolioStore.getState().getActiveInkColor('pen'),
                      createdAt: Date.now(),
                    });
                    setSelectedElement({ kind: 'math', id, pageId: menu.pageId });
                    void navigator.clipboard?.writeText(res.latex).catch(() => {});
                    showToast('Formula extracted & copied');
                    onClose();
                  })
                  .catch((err) => {
                    showToast(err instanceof Error ? err.message : 'Math OCR failed');
                    setBusyAction(null);
                  });
              },
              { disabled: busyAction !== null }
            )}
            {itemBtn(
              'ocr-text-img',
              busyAction === 'text' ? 'Scanning Text…' : 'Scan Text (OCR)',
              busyAction === 'text' ? <Loader2 size={13} className="animate-spin" /> : <ScanText size={13} />,
              () => {
                setBusyAction('text');
                const img = new Image();
                img.onload = () => {
                  const c = document.createElement('canvas');
                  c.width = img.naturalWidth || img.width;
                  c.height = img.naturalHeight || img.height;
                  const ctx = c.getContext('2d');
                  if (!ctx) {
                    setBusyAction(null);
                    return;
                  }
                  ctx.drawImage(img, 0, 0);
                  let prepared;
                  try {
                    prepared = preparePageTextImagePayload(c, 1280);
                  } finally {
                    c.width = 0;
                    c.height = 0;
                  }
                  void recognizePageText({
                    prepared,
                    modelId: preferences.activeTextOcrModelId ?? 'ppocr-en-lite',
                    customModelDir: preferences.ocrCustomModelPath,
                    customRuntimePath: preferences.ocrCustomRuntimePath,
                    endpointUrl: preferences.ocrLocalEndpointUrl,
                  })
                    .then((res) => {
                      if (!res.plainText.trim()) {
                        showToast('No text detected in image');
                      } else {
                        void navigator.clipboard?.writeText(res.plainText).catch(() => {});
                        showToast('Extracted text copied');
                      }
                      onClose();
                    })
                    .catch((err) => {
                      showToast(err instanceof Error ? err.message : 'Text OCR failed');
                      setBusyAction(null);
                    });
                };
                img.onerror = () => {
                  showToast('Failed decoding image');
                  setBusyAction(null);
                };
                img.src = pastedImg.dataUrl;
              },
              { disabled: busyAction !== null }
            )}
            <Divider />
          </>
        )}

        {itemBtn(
          'dup',
          'Duplicate',
          <Copy size={13} />,
          () => {
            duplicateElement(docHash, el);
            onClose();
          },
          { shortcut: 'Ctrl+D' }
        )}
        {itemBtn('front', 'Bring to Front', <ArrowUpToLine size={13} />, () => {
          reorderElement(docHash, el, 'front');
          onClose();
        })}
        {itemBtn('back', 'Send to Back', <ArrowDownToLine size={13} />, () => {
          reorderElement(docHash, el, 'back');
          onClose();
        })}

        <Divider />

        {itemBtn(
          'del',
          'Delete',
          <Trash2 size={13} />,
          () => {
            deleteElement(docHash, el);
            onClose();
          },
          { shortcut: 'Del', danger: true }
        )}
      </>
    );
  };

  const renderEmptyMenu = () => {
    if (menu.kind !== 'empty') return null;
    const isBookmarked = (sidecar?.bookmarks ?? []).includes(menu.visualPageNum);

    return (
      <>
        {itemBtn(
          'snip-region',
          'Screenshot Region…',
          <Camera size={13} style={{ color: 'var(--accent)' }} />,
          () => {
            setScreenshotMode(true);
            showToast('Drag a box on any page to screenshot');
            onClose();
          },
          { shortcut: 'Ctrl+Shift+X' }
        )}
        {itemBtn(
          'snip-full',
          'Capture Full Page…',
          <Maximize2 size={13} />,
          () => {
            setScreenshotDraft({
              docHash,
              pageId: menu.pageId,
              visualNum: menu.visualPageNum,
              entry: menu.entry,
              rectNorm: { x: 0, y: 0, width: 1, height: 1 },
            });
            onClose();
          }
        )}

        {menu.entry.kind === 'pdf' && (
          <>
            {itemBtn(
              'scan-page-text',
              busyAction === 'page-ocr' ? 'Scanning Page…' : 'Scan This Page Text (OCR)',
              busyAction === 'page-ocr' ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <ScanText size={13} style={{ color: 'var(--accent)' }} />
              ),
              () => {
                setBusyAction('page-ocr');
                const pageNum = (menu.entry.pdfPageIndex ?? 0) + 1;
                const offscreen = document.createElement('canvas');
                void pdfEngine
                  .renderPageToCanvas(docHash, pageNum, offscreen, 1280, menu.entry.rotation)
                  .then(() => {
                    const prepared = preparePageTextImagePayload(offscreen, 1280);
                    offscreen.width = 0;
                    offscreen.height = 0;
                    return recognizePageText({
                      prepared,
                      modelId: preferences.activeTextOcrModelId ?? 'ppocr-en-lite',
                      customModelDir: preferences.ocrCustomModelPath,
                      customRuntimePath: preferences.ocrCustomRuntimePath,
                      endpointUrl: preferences.ocrLocalEndpointUrl,
                    });
                  })
                  .then(async (res) => {
                    await saveOcrPage(docHash, pageNum, res.spans, res.plainText);
                    if (res.plainText.trim()) {
                      const docMeta = useFolioStore
                        .getState()
                        .library.find((d) => d.docHash === docHash);
                      await saveSearchPages(
                        docHash,
                        docMeta?.title || 'Document',
                        [
                          {
                            docHash,
                            title: docMeta?.title || 'Document',
                            collection: docMeta?.collection || 'All',
                            pageNum,
                            body: res.plainText,
                          },
                        ],
                        { replaceExisting: false }
                      );
                    }
                    window.dispatchEvent(
                      new CustomEvent('folio://ocr-page-updated', {
                        detail: { docHash, pageNum },
                      })
                    );
                    showToast(`Scanned ${res.spans.length} text lines on page ${menu.visualPageNum}`);
                    onClose();
                  })
                  .catch((err) => {
                    showToast(err instanceof Error ? err.message : 'Page OCR failed');
                    setBusyAction(null);
                  })
                  .finally(() => {
                    offscreen.width = 0;
                    offscreen.height = 0;
                  });
              },
              { disabled: busyAction !== null }
            )}
            {itemBtn(
              'scan-math-mode',
              'Scan Math Formula…',
              <Sparkles size={13} />,
              () => {
                setMode('edit');
                setEditTool('ocr-math');
                showToast('Drag a box around any formula');
                onClose();
              }
            )}
          </>
        )}

        <Divider />

        {itemBtn('add-text', 'Add Text Box Here', <Type size={13} />, () => {
          onQuickAddAt?.('text', menu.pageId, menu.normX, menu.normY);
          onClose();
        })}
        {itemBtn('add-math', 'Add Math Note Here', <Sigma size={13} />, () => {
          onQuickAddAt?.('math', menu.pageId, menu.normX, menu.normY);
          onClose();
        })}
        {itemBtn('add-note', 'Add Sticky Note Here', <StickyNote size={13} />, () => {
          onQuickAddAt?.('note', menu.pageId, menu.normX, menu.normY);
          onClose();
        })}
        {itemBtn('paste', 'Paste', <ClipboardPaste size={13} />, () => {
          onPasteAt?.(menu.pageId, menu.normX, menu.normY);
          onClose();
        })}

        <Divider />

        {itemBtn(
          'bookmark',
          isBookmarked ? 'Remove Bookmark' : 'Bookmark Page',
          <Bookmark size={13} fill={isBookmarked ? 'currentColor' : 'none'} />,
          () => {
            toggleBookmark(docHash, menu.visualPageNum);
            onClose();
          }
        )}
        {itemBtn('rotate', 'Rotate Page 90°', <RotateCw size={13} />, () => {
          mutateSidecar(
            docHash,
            (prev) => ({
              ...prev,
              pageOrder: (prev.pageOrder ?? []).map((p) =>
                p.key === menu.pageId
                  ? {
                      ...p,
                      rotation: (((p.rotation || 0) + 90) % 360) as 0 | 90 | 180 | 270,
                    }
                  : p
              ),
            }),
            true
          );
          onClose();
        })}
        {itemBtn('insert-sheet', 'Insert Study Sheet Below', <FilePlus2 size={13} />, () => {
          insertScratchPage(docHash, menu.pdfPageIndex);
          onClose();
        })}
        {itemBtn('export-page', 'Export This Page…', <Download size={13} />, () => {
          openExportModal([menu.pageId]);
          onClose();
        })}

        {(canUndo || canRedo) && (
          <>
            <Divider />
            {itemBtn(
              'undo',
              'Undo',
              <Undo2 size={13} />,
              () => {
                undo();
                onClose();
              },
              { shortcut: 'Ctrl+Z', disabled: !canUndo }
            )}
            {itemBtn(
              'redo',
              'Redo',
              <Redo2 size={13} />,
              () => {
                redo();
                onClose();
              },
              { shortcut: 'Ctrl+Y', disabled: !canRedo }
            )}
          </>
        )}
      </>
    );
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 w-56 max-h-[75vh] overflow-y-auto py-1.5 border folio-radius-ui select-none"
      style={{
        left: Math.max(8, left),
        top: Math.max(8, Math.min(top, window.innerHeight - 440)),
        backgroundColor: 'var(--bg-chrome)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        boxShadow: 'var(--shadow-float)',
      }}
    >
      {renderSelectionMenu()}
      {renderElementMenu()}
      {renderEmptyMenu()}
    </div>
  );
};
