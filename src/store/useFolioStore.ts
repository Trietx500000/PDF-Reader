import { create } from 'zustand';
import { createLibrarySlice } from '@/store/librarySlice';
import {
  flushPendingSaves,
  registerSaveSchedulerState,
} from '@/store/saveScheduler';
import { createSecuritySlice } from '@/store/securitySlice';
import { createSidecarSlice } from '@/store/sidecarSlice';
import type { FolioState, ScreenshotDraft } from '@/store/types';
import { createUiSlice } from '@/store/uiSlice';

export { flushPendingSaves, type ScreenshotDraft };

export const useFolioStore = create<FolioState>()((...a) => ({
  ...createLibrarySlice(...a),
  ...createSidecarSlice(...a),
  ...createUiSlice(...a),
  ...createSecuritySlice(...a),
}));

registerSaveSchedulerState(() => useFolioStore.getState());
