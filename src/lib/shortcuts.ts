export interface ShortcutEntry {
  keys: string;
  desc: string;
  scope?: 'all' | 'pdf' | 'epub';
}

export interface ShortcutGroup {
  title: string;
  items: readonly ShortcutEntry[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'Global & Files',
    items: [
      { keys: 'Ctrl+K', desc: 'Open Command Palette' },
      { keys: 'Ctrl+O', desc: 'Open PDF or EPUB file' },
      { keys: 'Ctrl+W', desc: 'Close active tab' },
      { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', desc: 'Next / previous open tab' },
      { keys: 'Ctrl+,', desc: 'Toggle Settings' },
      { keys: 'F11', desc: 'Toggle fullscreen & Zen mode' },
      { keys: '?', desc: 'Show keyboard shortcuts' },
      { keys: 'Esc', desc: 'Close overlay, cancel tool, or deselect' },
    ],
  },
  {
    title: 'Navigation & Search',
    items: [
      { keys: 'Ctrl+F or /', desc: 'Search in document (or library on desk)' },
      { keys: 'Ctrl+Shift+F', desc: 'Cross-lecture search across all files' },
      { keys: 'Ctrl+G / Ctrl+Shift+N', desc: 'Jump to page / chapter' },
      { keys: 'j / k', desc: 'Next / previous page or chapter' },
      { keys: 'PageDown / PageUp', desc: 'Scroll viewport or turn page' },
      { keys: 'Space / Shift+Space', desc: 'Advance / go back a screen or page' },
      { keys: 'Home / End', desc: 'Jump to first / last page (chapter in EPUB)' },
      { keys: 'Ctrl+B / F4', desc: 'Toggle Contents & Thumbnails sidebar' },
      { keys: 'b / Ctrl+Shift+D', desc: 'Toggle bookmark on current page / chapter' },
    ],
  },
  {
    title: 'Zoom, Layout & Page',
    items: [
      { keys: 'Ctrl++ / Ctrl+-', desc: 'Zoom PDF in / out (EPUB font size ±1px)' },
      { keys: 'Ctrl+0', desc: 'Reset PDF zoom (EPUB font size 18px)' },
      { keys: 'Ctrl+Wheel', desc: 'Smooth pinch/wheel zoom', scope: 'pdf' },
      { keys: 'Ctrl+1 / 2 / 3', desc: 'Single / Continuous Scroll / Spread layout' },
      { keys: 'Ctrl+] / Ctrl+[', desc: 'Rotate current PDF page CW / CCW', scope: 'pdf' },
      { keys: 'Ctrl+L / z', desc: 'Toggle Book Zen mode' },
      { keys: 'Ctrl+P', desc: 'Open Export Studio (PDF) / Print (EPUB)' },
    ],
  },
  {
    title: 'Reader Tools',
    items: [
      { keys: 's', desc: 'Toggle Notes & Scratchpad drawer' },
      { keys: 'i', desc: 'Insert grid solution page below', scope: 'pdf' },
      { keys: 'Ctrl+E', desc: 'Open Export Studio', scope: 'pdf' },
      { keys: 'Ctrl+Shift+X', desc: 'Region screenshot snip mode', scope: 'pdf' },
      { keys: '1 – 4', desc: 'Study: fine pen / coral / highlighter / blue pen', scope: 'pdf' },
      { keys: 'e', desc: 'Eraser tool (Study & Edit)', scope: 'pdf' },
      { keys: 't / m / p', desc: 'Edit: Text / Math / Pen tool', scope: 'pdf' },
      { keys: 'v', desc: 'Switch to Select tool', scope: 'pdf' },
    ],
  },
  {
    title: 'Canvas Editing',
    items: [
      { keys: 'Ctrl+Z', desc: 'Undo' },
      { keys: 'Ctrl+Shift+Z / Ctrl+Y', desc: 'Redo' },
      { keys: 'Ctrl+D', desc: 'Duplicate selected item (or bookmark if none)' },
      { keys: 'Delete / Backspace', desc: 'Delete selected element' },
      { keys: 'Arrows / Shift+Arrows', desc: 'Nudge selected element 2px / 10px' },
    ],
  },
  {
    title: 'EPUB Reading',
    items: [
      { keys: 'ArrowLeft / ArrowRight', desc: 'Turn page (respects RTL direction)', scope: 'epub' },
      { keys: 'Ctrl++ / - / 0', desc: 'Adjust / reset font size (14–28px)', scope: 'epub' },
    ],
  },
];

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.isContentEditable
  );
}

export function cycleTabHash(
  openTabs: readonly string[],
  activeDocHash: string | null,
  delta: 1 | -1
): string | null {
  if (openTabs.length <= 1) return null;
  const idx = activeDocHash ? openTabs.indexOf(activeDocHash) : -1;
  const base = idx >= 0 ? idx : 0;
  const nextIdx = (base + delta + openTabs.length) % openTabs.length;
  return openTabs[nextIdx] ?? null;
}

export function rotatePageQuarterTurn(
  rotation: 0 | 90 | 180 | 270,
  delta: 90 | -90
): 0 | 90 | 180 | 270 {
  return (((rotation + delta) % 360) + 360) % 360 as 0 | 90 | 180 | 270;
}

export function isHelpShortcutKey(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>
): boolean {
  return e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey;
}
