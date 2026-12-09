import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/index.css';
import { App } from '@/App';

const inTauriShell =
  typeof window !== 'undefined' &&
  (Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) ||
    window.location.hostname === 'tauri.localhost' ||
    window.location.protocol === 'tauri:');

if (typeof document !== 'undefined') {
  const fontsLink = document.getElementById('folio-google-fonts') as HTMLLinkElement | null;
  if (fontsLink && fontsLink.media === 'print') {
    if (fontsLink.sheet) {
      fontsLink.media = 'all';
    } else {
      fontsLink.addEventListener(
        'load',
        () => {
          fontsLink.media = 'all';
        },
        { once: true }
      );
    }
  }
}

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  if (inTauriShell) {
    // Tauri serves local bundled assets natively; remove any legacy Workbox SW so rebuilds apply immediately.
    const clearCachesAndReloadOnce = () => {
      const cleanup =
        typeof caches !== 'undefined'
          ? caches
              .keys()
              .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
              .catch(() => {})
          : Promise.resolve();
      void cleanup.finally(() => {
        try {
          if (!sessionStorage.getItem('folio_sw_purged')) {
            sessionStorage.setItem('folio_sw_purged', '1');
            window.location.reload();
          }
        } catch {}
      });
    };

    navigator.serviceWorker.addEventListener('message', (event) => {
      if ((event.data as { type?: string } | null)?.type === 'FOLIO_SW_CLEARED') {
        clearCachesAndReloadOnce();
      }
    });

    void navigator.serviceWorker
      .getRegistrations()
      .then((regs) => {
        if (regs.length === 0) return;
        return Promise.all(regs.map((r) => r.unregister())).then(() => {
          clearCachesAndReloadOnce();
        });
      })
      .catch(() => {});
  } else {
    window.addEventListener('load', () => {
      void navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
