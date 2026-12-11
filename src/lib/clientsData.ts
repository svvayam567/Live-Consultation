import { useState, useEffect, useCallback, useRef } from 'react';
import { PROJECT_COVER_MAP, type GalleryMediaItem } from './projectCoverSeed';
import { fetchMediaCdnManifest, getCachedMediaCdnManifest } from './mediaCdn';

const NAME_ALIASES: Record<string, string> = {
  'manasakunchum': 'manasakuncham',
  'yasashwini': 'yashaswini',
  'ranachandra': 'ramachandra',
  'athulmehrotra': 'atulmehotra'
};

function normalizeName(s: string) {
  const norm = (s || '').toLowerCase()
    .replace(/^(mr\.|mrs\.|ms\.|dr\.|mr|mrs|ms|dr)\s*/i, '')
    .replace(/\s+(chennai|anantapur|sanctuary|sanctum|thane|temple|pooja\s*room|mandir)$/i, '')
    .replace(/[^a-z0-9]/g, '');
  return NAME_ALIASES[norm] || norm;
}

function findFolderCoverSeed(project: ClientProject) {
  if (project.driveFolderId && PROJECT_COVER_MAP[project.driveFolderId]) {
    return PROJECT_COVER_MAP[project.driveFolderId];
  }
  const projectNorm = normalizeName(project.folder || project.name);
  for (const item of Object.values(PROJECT_COVER_MAP)) {
    if (normalizeName(item.folderName) === projectNorm) {
      return item;
    }
  }
  return null;
}

function formatIndianRupees(num: number): string {
  const rounded = Math.round(num);
  const str = String(rounded);
  if (str.length <= 3) return `₹${str}`;
  const lastThree = str.slice(-3);
  const rest = str.slice(0, -3);
  const formattedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `₹${formattedRest},${lastThree}`;
}

export function formatInrPriceDisplay(rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) return '';
  const trimmed = String(rawValue).trim();
  if (!trimmed) return '';

  // Pure numeric value (with optional commas/spaces): format as INR (e.g. "499107" -> "₹4,99,107")
  if (/^\d[\d,\s]*(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed.replace(/[\s,]/g, ''));
    if (!Number.isFinite(num) || num <= 0) return '';
    return formatIndianRupees(num);
  }

  // Hide explicit zero variants
  if (/^(₹|rs\.?|inr)?\s*0(\.0+)?$/i.test(trimmed)) {
    return '';
  }

  // Preserve Sheet wording and currency (e.g., ranges, "onwards", pre-formatted currency)
  return trimmed;
}

export function getProjectPriority(p: ClientProject): 1 | 2 | 3 {
  if (p.priority === 1 || p.priority === 2 || p.priority === 3) return p.priority;
  if (p.hasDedicatedOverview || p.hasOverview) return 1;
  const photoCount = p.photoCount !== undefined
    ? p.photoCount
    : (p.media?.filter(m => m.type === 'image').length ?? (p.images?.length ?? (p.heroImg ? 1 : 0)));
  if (photoCount > 0) return 2;
  return 3;
}

function hydrateCatalogProjects(projects: ClientProject[], apiBase: string): ClientProject[] {
  const hydrated = projects.map((p) => {
    const seed = findFolderCoverSeed(p);

    const priority = p.priority || seed?.priority || ((p.hasDedicatedOverview || p.hasOverview || seed?.hasDedicatedOverview) ? 1 : (((p.photoCount ?? p.imageCount ?? seed?.photoCount ?? seed?.imageCount ?? 0) > 0) ? 2 : 3));
    const hasDedicatedOverview = priority === 1;

    const driveFolderId = p.driveFolderId || seed?.folderId;

    let heroImg = p.heroImg || seed?.coverUrl || '';
    if (heroImg && heroImg.startsWith('/api/portfolio/')) {
      heroImg = `${apiBase}${heroImg}`;
    }

    let overviewImg = p.overviewImg || (priority === 1 ? heroImg : null);
    if (overviewImg && overviewImg.startsWith('/api/portfolio/')) {
      overviewImg = `${apiBase}${overviewImg}`;
    }

    if (priority === 3) {
      heroImg = '';
      overviewImg = null;
    }

    let media = (Array.isArray(p.media) && p.media.length > 0) ? p.media : (seed?.media || []);
    media = media.map(m => ({
      ...m,
      url: m.url.startsWith('/api/portfolio/') ? `${apiBase}${m.url}` : m.url
    }));

    const images = (Array.isArray(p.images) && p.images.length > 0)
      ? p.images.map(img => img.startsWith('/api/portfolio/') ? `${apiBase}${img}` : img)
      : (media.filter(m => m.type === 'image').map(m => m.url));

    const photoCount = p.photoCount !== undefined ? p.photoCount : (seed?.photoCount ?? images.length);
    const videoCount = p.videoCount !== undefined ? p.videoCount : (seed?.videoCount ?? media.filter(m => m.type === 'video').length);
    const totalMediaCount = p.totalMediaCount !== undefined ? p.totalMediaCount : (seed?.totalMediaCount ?? media.length);
    const displayPrice = formatInrPriceDisplay(p.displayPrice ?? p.rawPrice ?? '');

    return {
      ...p,
      driveFolderId,
      displayPrice,
      priority,
      hasDedicatedOverview,
      hasOverview: hasDedicatedOverview,
      heroImg: priority === 3 ? '' : heroImg,
      overviewImg: priority === 1 ? overviewImg : null,
      images,
      media,
      photoCount: priority === 3 ? 0 : photoCount,
      videoCount,
      totalMediaCount,
      youtubeUrl: p.youtubeUrl || '',
      youtubeVideoId: p.youtubeVideoId || '',
      accessError: p.accessError || seed?.accessError || null
    };
  });

  hydrated.sort((a, b) => {
    const pA = getProjectPriority(a);
    const pB = getProjectPriority(b);
    if (pA !== pB) return pA - pB;
    if (pA === 3) {
      const aHasVid = (a.videoCount ?? (a.media?.filter(m => m.type === 'video').length ?? 0)) > 0;
      const bHasVid = (b.videoCount ?? (b.media?.filter(m => m.type === 'video').length ?? 0)) > 0;
      if (aHasVid && !bHasVid) return -1;
      if (!aHasVid && bHasVid) return 1;
    }
    return (a.order_index ?? 9999) - (b.order_index ?? 9999);
  });

  return hydrated;
}

export interface ProjectStage {
  stage_key: string;
  title: string;
  dir_name: string;
  images: string[];
  count: number;
}

export interface ClientProject {
  id: string;
  order_index?: number;
  name: string;
  folder: string;
  sizeLabel: 'Compact' | 'Medium' | 'Grand' | string;
  size: string;
  dimensions?: string;
  widthFt?: number;
  depthFt?: number;
  heightFt?: number;
  designDetail?: 'Minimal' | 'Moderate' | 'Heavy' | string;
  structureType?: string;
  sheetProjectId?: string;
  widthCategory?: string;
  material: string;
  location: string;
  displayPrice?: string;
  rawPrice?: string;
  type: string;
  desc: string;
  status: string;
  statusCode: string;
  hasGreenDot?: boolean;
  hasOverview?: boolean;
  hasDedicatedOverview?: boolean;
  priority?: 1 | 2 | 3;
  overviewImg?: string | null;
  heroImg: string;
  images: string[];
  media?: GalleryMediaItem[];
  photoCount?: number;
  imageCount?: number;
  videoCount?: number;
  totalMediaCount?: number;
  accessError?: string | null;
  stages: ProjectStage[];
  driveFolderId?: string;
  youtubeUrl?: string;
  youtubeVideoId?: string;
  is_published?: boolean;
}

export interface PendingFolder {
  folderId: string;
  folderName: string;
  reason: string;
}

export interface CatalogApiResponse {
  timestamp: string;
  source: 'live_federated' | 'cache';
  cacheAgeMs: number;
  totalProjects: number;
  projects: ClientProject[];
  pendingFolders?: PendingFolder[];
  warnings?: string[];
}

let cachedClients: ClientProject[] | null = null;
let lastFetchTimestamp = 0;
const REVALIDATION_INTERVAL_MS = 30 * 1000;

export const PORTFOLIO_API_BASE = import.meta.env.VITE_PORTFOLIO_API_URL || 'https://svvayam-project-explorer-api.ringed-thief.workers.dev';

export const useClientsData = () => {
  const [clients, setClients] = useState<ClientProject[]>(cachedClients || []);
  const [loading, setLoading] = useState<boolean>(!cachedClients || cachedClients.length === 0);
  const [error, setError] = useState<string | null>(null);
  const [pendingFolders, setPendingFolders] = useState<PendingFolder[]>([]);
  const isFetchingRef = useRef<boolean>(false);

  const fetchLiveCatalog = useCallback(async (isMounted: boolean, force = false) => {
    if (isFetchingRef.current) return;
    const now = Date.now();
    if (!force && now - lastFetchTimestamp < 10000 && cachedClients && cachedClients.length > 0) {
      return;
    }

    isFetchingRef.current = true;
    if (force && (!cachedClients || cachedClients.length === 0)) {
      setLoading(true);
      setError(null);
    }

    try {
      const apiEndpoint = `${PORTFOLIO_API_BASE}/api/portfolio/catalog${force ? '?refresh=true' : ''}`;
      let lastErr: Error | null = null;
      let data: CatalogApiResponse | null = null;

      for (let attempt = 1; attempt <= 3; attempt++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 20000);
        try {
          const res = await fetch(apiEndpoint, {
            signal: controller.signal,
            cache: 'no-cache'
          });
          clearTimeout(timeoutId);

          if (!res.ok) {
            const err = new Error(`API returned status ${res.status}`);
            if (res.status >= 500 && attempt < 3) {
              lastErr = err;
              await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1500));
              continue;
            }
            throw err;
          }

          data = await res.json();
          break;
        } catch (attemptErr: any) {
          clearTimeout(timeoutId);
          lastErr = attemptErr;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1500));
            continue;
          }
          throw attemptErr;
        }
      }

      if (!data) {
        throw lastErr || new Error('Catalog fetch failed');
      }

      // Ensure CDN manifest has a brief window to resolve before initial card paint
      if (!getCachedMediaCdnManifest()) {
        await Promise.race([
          fetchMediaCdnManifest(false),
          new Promise((r) => setTimeout(r, 250))
        ]);
      }

      if (isMounted) {
        if (Array.isArray(data.projects) && data.projects.length > 0) {
          const hydratedProjects = hydrateCatalogProjects(data.projects, PORTFOLIO_API_BASE);
          cachedClients = hydratedProjects;
          lastFetchTimestamp = Date.now();
          setClients(hydratedProjects);
          if (data.pendingFolders) {
            setPendingFolders(data.pendingFolders);
          }
          setLoading(false);
          setError(null);
        } else {
          if (!cachedClients || cachedClients.length === 0) {
            setClients([]);
            setLoading(false);
          }
        }
      }
    } catch (err: any) {
      if (isMounted) {
        console.warn('[ProjectExplorer] Catalog fetch note:', err.message);
        setError(err.name === 'AbortError' ? 'Request timed out' : err.message);
        if (!cachedClients || cachedClients.length === 0) {
          setLoading(false);
        }
      }
    } finally {
      isFetchingRef.current = false;
    }
  }, []);

  useEffect(() => {
    let isMounted = true;

    if (cachedClients && cachedClients.length > 0) {
      setClients(cachedClients);
      setLoading(false);
    }

    fetchLiveCatalog(isMounted);

    const intervalId = setInterval(() => {
      if (isMounted) {
        fetchLiveCatalog(isMounted);
      }
    }, REVALIDATION_INTERVAL_MS);

    const handleFocus = () => {
      if (isMounted) fetchLiveCatalog(isMounted);
    };

    const handleVisibilityChange = () => {
      if (isMounted && document.visibilityState === 'visible') {
        fetchLiveCatalog(isMounted);
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isMounted = false;
      clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [fetchLiveCatalog]);

  const refresh = useCallback(() => {
    setError(null);
    setLoading(true);
    return fetchLiveCatalog(true, true);
  }, [fetchLiveCatalog]);

  return { clients, loading, error, pendingFolders, refresh };
};
