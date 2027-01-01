import { useEffect, useState } from 'react';

export type RuntimeOs = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'web';

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

export interface PlatformInfo {
  isTauri: boolean;
  os: RuntimeOs;
  isMobile: boolean;
  isDesktopTauri: boolean;
}

export function detectMobileUserAgent(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

function guessOsFromUa(): RuntimeOs {
  if (!isTauriRuntime()) return 'web';
  if (typeof navigator === 'undefined') return 'windows';
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Mac/i.test(ua)) return 'macos';
  if (/Linux/i.test(ua)) return 'linux';
  return 'windows';
}

let cachedOs: RuntimeOs | null = null;
let resolvingOs: Promise<RuntimeOs> | null = null;

export async function resolveRuntimeOs(): Promise<RuntimeOs> {
  if (!isTauriRuntime()) return 'web';
  if (cachedOs) return cachedOs;
  if (!resolvingOs) {
    resolvingOs = (async () => {
      try {
        const { platform } = await import('@tauri-apps/plugin-os');
        const p = platform();
        if (
          p === 'android' ||
          p === 'ios' ||
          p === 'windows' ||
          p === 'macos' ||
          p === 'linux'
        ) {
          cachedOs = p;
          return p;
        }
      } catch {
        // fallback to UA
      }
      cachedOs = guessOsFromUa();
      return cachedOs;
    })();
  }
  return resolvingOs;
}

export function getPlatformInfoSync(): PlatformInfo {
  const inTauri = isTauriRuntime();
  const os = cachedOs ?? guessOsFromUa();
  const isMobile = os === 'android' || os === 'ios' || detectMobileUserAgent();
  return {
    isTauri: inTauri,
    os,
    isMobile,
    isDesktopTauri: inTauri && !isMobile,
  };
}

export function usePlatform(): PlatformInfo {
  const [info, setInfo] = useState<PlatformInfo>(() => getPlatformInfoSync());

  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime()) return;
    void resolveRuntimeOs().then((os) => {
      if (cancelled) return;
      const isMobile = os === 'android' || os === 'ios' || detectMobileUserAgent();
      setInfo({
        isTauri: true,
        os,
        isMobile,
        isDesktopTauri: !isMobile,
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return info;
}
