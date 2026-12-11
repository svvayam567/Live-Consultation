import { useEffect, useState } from 'react';
import { assetUrl } from './utils';

export const PAGES_MEDIA_CDN_BASE = 'https://svvayam-media-cdn.pages.dev';
const MANIFEST_URL = `${PAGES_MEDIA_CDN_BASE}/image-cache-manifest.json`;
const MANIFEST_REVALIDATE_MS = 60_000;

export interface MediaCdnEntry {
  v: string;
  mod?: string;
  thumb: string;
  webp: string;
}

export interface MediaCdnManifest {
  version: number;
  generatedAt: string;
  baseUrl?: string;
  totalFiles?: number;
  files: Record<string, MediaCdnEntry>;
}

let cachedManifest: MediaCdnManifest | null = null;
let lastFetchedAt = 0;
let inflightFetch: Promise<MediaCdnManifest | null> | null = null;
const listeners = new Set<(m: MediaCdnManifest | null) => void>();

function notifyListeners(manifest: MediaCdnManifest | null) {
  for (const listener of listeners) {
    listener(manifest);
  }
}

export async function fetchMediaCdnManifest(force = false): Promise<MediaCdnManifest | null> {
  const now = Date.now();
  if (!force && cachedManifest && now - lastFetchedAt < MANIFEST_REVALIDATE_MS) {
    return cachedManifest;
  }
  if (inflightFetch) {
    return inflightFetch;
  }

  inflightFetch = (async () => {
    try {
      const res = await fetch(MANIFEST_URL, {
        cache: 'no-cache',
        mode: 'cors',
      });
      if (!res.ok) {
        return cachedManifest;
      }
      const data = (await res.json()) as MediaCdnManifest;
      if (data && typeof data === 'object' && data.files && typeof data.files === 'object') {
        const changed =
          !cachedManifest ||
          cachedManifest.generatedAt !== data.generatedAt ||
          cachedManifest.totalFiles !== data.totalFiles;
        cachedManifest = data;
        lastFetchedAt = Date.now();
        if (changed) {
          notifyListeners(cachedManifest);
        }
      }
      return cachedManifest;
    } catch {
      return cachedManifest;
    } finally {
      inflightFetch = null;
    }
  })();

  return inflightFetch;
}

export function getCachedMediaCdnManifest(): MediaCdnManifest | null {
  return cachedManifest;
}

if (typeof window !== 'undefined') {
  void fetchMediaCdnManifest(false);
}

/**
 * Subscribe to the Cloudflare Pages media manifest and revalidate every 60s
 * and when the browser tab regains focus.
 */
export function useMediaCdnManifest(): MediaCdnManifest | null {
  const [manifest, setManifest] = useState<MediaCdnManifest | null>(() => cachedManifest);

  useEffect(() => {
    listeners.add(setManifest);
    void fetchMediaCdnManifest(false);

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void fetchMediaCdnManifest(false);
      }
    };
    const intervalId = window.setInterval(() => {
      void fetchMediaCdnManifest(false);
    }, MANIFEST_REVALIDATE_MS);

    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      listeners.delete(setManifest);
      window.clearInterval(intervalId);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return manifest;
}

function isUrlNewerThanManifest(rawVersion: string | null, entry: MediaCdnEntry): boolean {
  if (!rawVersion) return false;
  const trimmed = rawVersion.trim();
  if (!trimmed) return false;

  const numUrl = Number(trimmed);
  if (Number.isFinite(numUrl)) {
    // Timestamp version strings (ms since epoch)
    if (numUrl >= 1_000_000_000_000 && entry.mod) {
      const entryModMs = Date.parse(entry.mod);
      if (Number.isFinite(entryModMs)) {
        return numUrl > entryModMs + 2000;
      }
    }
    const numEntry = Number(entry.v);
    if (Number.isFinite(numEntry)) {
      return numUrl > numEntry;
    }
  }

  return trimmed !== String(entry.v ?? '');
}

function resolveCdnVariant(
  rawUrl: string | undefined,
  variant: 'thumb' | 'webp',
  manifest?: MediaCdnManifest | null
): string {
  if (!rawUrl) return '';
  const fallback = assetUrl(rawUrl);
  const activeManifest = manifest ?? cachedManifest;
  if (!activeManifest || !activeManifest.files) {
    return fallback;
  }

  try {
    const parsed = new URL(rawUrl, 'https://svvayam.local');
    if (!parsed.pathname.includes('/api/portfolio/image')) {
      return fallback;
    }
    const fileId = parsed.searchParams.get('fileId');
    if (!fileId) {
      return fallback;
    }

    const entry = activeManifest.files[fileId];
    if (!entry) {
      return fallback;
    }

    const urlVersion = parsed.searchParams.get('v');
    if (isUrlNewerThanManifest(urlVersion, entry)) {
      return fallback;
    }

    const relPath = variant === 'thumb' ? entry.thumb : entry.webp;
    if (!relPath) {
      return fallback;
    }

    const base = (activeManifest.baseUrl || PAGES_MEDIA_CDN_BASE).replace(/\/+$/, '');
    const normalizedRel = relPath.startsWith('/') ? relPath : `/${relPath}`;
    return `${base}${normalizedRel}`;
  } catch {
    return fallback;
  }
}

export function resolveThumbnailUrl(
  rawUrl: string | undefined,
  manifest?: MediaCdnManifest | null
): string {
  return resolveCdnVariant(rawUrl, 'thumb', manifest);
}

export function resolveFullImageUrl(
  rawUrl: string | undefined,
  manifest?: MediaCdnManifest | null
): string {
  return resolveCdnVariant(rawUrl, 'webp', manifest);
}

/**
 * Handles image loading failures cleanly:
 * 1) Fall back from CDN WebP to the authorized Worker Drive proxy URL once.
 * 2) Retry transient Worker/Drive errors with bounded backoff (600ms, 1500ms).
 * 3) Invoke onGiveUp only after fallback and retries are exhausted.
 */
export function handleImageRetryAndFallback(
  img: HTMLImageElement,
  fallbackWorkerUrl: string,
  onGiveUp?: (img: HTMLImageElement) => void
): void {
  if (!fallbackWorkerUrl) {
    onGiveUp?.(img);
    return;
  }

  if (img.dataset.fallbackUsed !== 'true' && img.src !== fallbackWorkerUrl) {
    img.dataset.fallbackUsed = 'true';
    img.dataset.retryCount = '0';
    img.src = fallbackWorkerUrl;
    return;
  }

  const retryCount = Number(img.dataset.retryCount || '0');
  if (retryCount < 2) {
    const nextRetry = retryCount + 1;
    img.dataset.retryCount = String(nextRetry);
    const delayMs = nextRetry === 1 ? 600 : 1500;
    window.setTimeout(() => {
      if (!img.isConnected) return;
      try {
        const u = new URL(fallbackWorkerUrl, window.location.origin);
        u.searchParams.set('_r', String(nextRetry));
        img.src = u.toString();
      } catch {
        const sep = fallbackWorkerUrl.includes('?') ? '&' : '?';
        img.src = `${fallbackWorkerUrl}${sep}_r=${nextRetry}`;
      }
    }, delayMs);
    return;
  }

  onGiveUp?.(img);
}
