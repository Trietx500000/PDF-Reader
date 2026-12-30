import { describe, expect, test } from 'bun:test';
import {
  SHORTCUT_GROUPS,
  cycleTabHash,
  isHelpShortcutKey,
  rotatePageQuarterTurn,
} from '@/lib/shortcuts';

describe('keyboard shortcuts registry & helpers', () => {
  test('SHORTCUT_GROUPS covers all core standard bindings with non-empty labels', () => {
    const allEntries = SHORTCUT_GROUPS.flatMap((g) => g.items);
    expect(allEntries.length).toBeGreaterThanOrEqual(28);
    for (const entry of allEntries) {
      expect(entry.keys.trim().length).toBeGreaterThan(0);
      expect(entry.desc.trim().length).toBeGreaterThan(0);
    }
    const keysBlob = allEntries.map((e) => e.keys).join(' | ');
    for (const expected of [
      'Ctrl+F',
      'Ctrl+O',
      'Ctrl+W',
      'Ctrl+Tab',
      'Ctrl+G',
      'Ctrl+P',
      'Ctrl+B',
      'F11',
      'Ctrl+1 / 2 / 3',
      'Ctrl+]',
      '?',
      'Ctrl+D',
    ]) {
      expect(keysBlob).toContain(expected);
    }
  });

  test('cycleTabHash wraps cleanly forward and backward', () => {
    const tabs = ['a', 'b', 'c'];
    expect(cycleTabHash([], null, 1)).toBeNull();
    expect(cycleTabHash(['a'], 'a', 1)).toBeNull();
    expect(cycleTabHash(tabs, 'a', 1)).toBe('b');
    expect(cycleTabHash(tabs, 'c', 1)).toBe('a');
    expect(cycleTabHash(tabs, 'a', -1)).toBe('c');
    expect(cycleTabHash(tabs, 'b', -1)).toBe('a');
    expect(cycleTabHash(tabs, 'missing', -1)).toBe('c');
  });

  test('rotatePageQuarterTurn wraps cleanly CW and CCW', () => {
    expect(rotatePageQuarterTurn(0, 90)).toBe(90);
    expect(rotatePageQuarterTurn(270, 90)).toBe(0);
    expect(rotatePageQuarterTurn(0, -90)).toBe(270);
    expect(rotatePageQuarterTurn(90, -90)).toBe(0);
  });

  test('isHelpShortcutKey matches unmodified ? only', () => {
    expect(
      isHelpShortcutKey({ key: '?', ctrlKey: false, metaKey: false, altKey: false })
    ).toBe(true);
    expect(
      isHelpShortcutKey({ key: '?', ctrlKey: true, metaKey: false, altKey: false })
    ).toBe(false);
    expect(
      isHelpShortcutKey({ key: '?', ctrlKey: false, metaKey: false, altKey: true })
    ).toBe(false);
    expect(
      isHelpShortcutKey({ key: '/', ctrlKey: false, metaKey: false, altKey: false })
    ).toBe(false);
  });
});
