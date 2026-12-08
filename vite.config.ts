import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Ensures the Workbox service worker is strictly for web browser PWA hosting.
 * Inside Tauri desktop/mobile (`tauri.localhost` or `tauri:` protocol), bundled
 * assets already live inside the binary; any previously registered SW from older
 * builds automatically unregisters itself, clears stale caches, and reloads once.
 */
function tauriSwCleanupPlugin(): Plugin {
  return {
    name: 'folio-tauri-sw-cleanup',
    apply: 'build',
    enforce: 'post',
    closeBundle: {
      sequential: true,
      order: 'post',
      handler() {
        const swPath = path.resolve(__dirname, 'dist', 'sw.js');
        if (!fs.existsSync(swPath)) return;
        const original = fs.readFileSync(swPath, 'utf8');
        if (original.includes('folio-tauri-sw-cleanup')) return;
        const wrapped = `/* folio-tauri-sw-cleanup */
if (typeof self !== 'undefined' && (self.location.hostname === 'tauri.localhost' || self.location.protocol === 'tauri:')) {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });
  self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      } catch {}
      try {
        await self.registration.unregister();
      } catch {}
      try {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const c of clients) {
          c.postMessage({ type: 'FOLIO_SW_CLEARED' });
        }
      } catch {}
    })());
  });
} else {
${original}
}
`;
        fs.writeFileSync(swPath, wrapped, 'utf8');
      },
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: null,
      includeAssets: [
        'favicon.svg',
        'icons/apple-touch-icon.png',
        'icons/pwa-192x192.png',
        'icons/pwa-512x512.png',
        'icons/pwa-maskable-512x512.png',
      ],
      manifest: {
        name: 'Folio — Warm Tactile Academic PDF Studio',
        short_name: 'Folio',
        description:
          'Warm tactile academic PDF reader, lecture study workspace, and homework editor.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        background_color: '#F5F2EA',
        theme_color: '#F5F2EA',
        categories: ['education', 'productivity', 'books'],
        icons: [
          {
            src: '/icons/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,woff,woff2}'],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'google-fonts-stylesheets',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-webfonts',
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
    tauriSwCleanupPlugin(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  build: {
    target: ['es2021', 'chrome105', 'safari15'],
    chunkSizeWarningLimit: 750,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('pdfjs-dist')) return 'vendor-pdfjs';
          if (id.includes('@pdf-lib/fontkit')) return 'vendor-fontkit';
          if (id.includes('pdf-lib') || id.includes('pako')) {
            return 'vendor-pdf-lib';
          }
          if (id.includes('katex')) return 'vendor-katex';
          if (
            id.includes('react-dom') ||
            id.includes('/react/') ||
            id.includes('\\react\\') ||
            id.includes('scheduler')
          ) {
            return 'vendor-react';
          }
          if (
            id.includes('lucide-react') ||
            id.includes('zustand') ||
            id.includes('perfect-freehand')
          ) {
            return 'vendor-ui';
          }
          return undefined;
        },
      },
    },
  },
});
