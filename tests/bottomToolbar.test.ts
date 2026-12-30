import { describe, expect, test } from 'bun:test';
import {
  BOTTOM_HOVER_TRIGGER_PX,
  isPointerNearBottom,
  supportsDesktopHoverAutoHide,
} from '@/components/FloatingBottomTray';
import { DEFAULT_PREFERENCES } from '@/lib/themes';

describe('bottom toolbar alignment and hover reveal', () => {
  test('autoHideBottomToolbar defaults to false in DEFAULT_PREFERENCES', () => {
    expect(DEFAULT_PREFERENCES.autoHideBottomToolbar).toBe(false);
  });

  test('isPointerNearBottom detects cursor inside bottom reveal strip', () => {
    const vh = 900;
    expect(isPointerNearBottom(vh - 10, vh)).toBe(true);
    expect(isPointerNearBottom(vh - BOTTOM_HOVER_TRIGGER_PX, vh)).toBe(true);
    expect(isPointerNearBottom(vh - BOTTOM_HOVER_TRIGGER_PX - 1, vh)).toBe(false);
    expect(isPointerNearBottom(200, vh)).toBe(false);
    expect(isPointerNearBottom(NaN, vh)).toBe(false);
    expect(isPointerNearBottom(100, 0)).toBe(false);
  });

  test('supportsDesktopHoverAutoHide returns false safely without window', () => {
    expect(supportsDesktopHoverAutoHide()).toBe(false);
  });
});
