import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const DRIVE_ROOT_ID = process.env.DRIVE_ROOT_FOLDER_ID || '1xHnnPOs56ip3g2NI-QH_pWnW3PUfv6xE';
const PAGES_BASE_URL = (process.env.PAGES_BASE_URL || 'https://svvayam-media-cdn.pages.dev').replace(/\/+$/, '');
const DIST_DIR = path.resolve(process.env.PAGES_DIST_DIR || path.resolve(process.cwd(), '.pages-dist'));
const CACHE_DIR = path.resolve(process.env.PAGES_CACHE_DIR || path.resolve(process.cwd(), '.pages-cache'));
const CONCURRENCY = Number(process.env.SYNC_CONCURRENCY || '8');

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'avif', 'webp', 'gif', 'bmp', 'tiff', 'tif']);

function getFileExt(name) {
  const idx = (name || '').lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function isImageFile(name, mimeType) {
  if (IMAGE_EXTS.has(getFileExt(name))) return true;
  return Boolean(mimeType && mimeType.startsWith('image/'));
}

function computeVersionHash(file) {
  return crypto
    .createHash('sha256')
    .update(`${file.id}|${file.modifiedTime || ''}|${file.size || '0'}|${file.version || ''}`)
    .digest('hex')
    .slice(0, 8);
}

async function getGoogleAccessToken() {
  const directToken = (process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
  if (directToken) return directToken;

  let credsRaw = (process.env.DRIVE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!credsRaw && process.env.DRIVE_SERVICE_ACCOUNT_FILE) {
    credsRaw = fs.readFileSync(process.env.DRIVE_SERVICE_ACCOUNT_FILE, 'utf8').trim();
  }
  if (!credsRaw) {
    throw new Error('Missing GOOGLE_OAUTH_ACCESS_TOKEN or DRIVE_SERVICE_ACCOUNT_JSON.');
  }

  const creds = credsRaw.startsWith('{')
    ? JSON.parse(credsRaw)
    : JSON.parse(Buffer.from(credsRaw, 'base64').toString('utf8'));

  const now = Math.floor(Date.now() / 1000);
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  })}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  const jwt = `${unsigned}.${sign.sign(creds.private_key, 'base64url')}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token exchange failed: HTTP ${res.status}`);
  }
  const data = await res.json();
  return data.access_token;
}

async function scanDriveImages(token) {
  const queue = [DRIVE_ROOT_ID];
  const images = new Map();
  let foldersScanned = 0;
  let scanErrors = 0;

  while (queue.length > 0) {
    const batch = queue.splice(0, 10);
    await Promise.all(batch.map(async (folderId) => {
      foldersScanned++;
      let pageToken = null;
      try {
        do {
          const url = new URL('https://www.googleapis.com/drive/v3/files');
          url.searchParams.set('q', `'${folderId}' in parents and trashed = false`);
          url.searchParams.set('fields', 'nextPageToken, files(id, name, mimeType, size, version, modifiedTime)');
          url.searchParams.set('pageSize', '1000');
          url.searchParams.set('supportsAllDrives', 'true');
          url.searchParams.set('includeItemsFromAllDrives', 'true');
          if (pageToken) url.searchParams.set('pageToken', pageToken);

          const res = await fetch(url.toString(), {
            headers: { Authorization: `Bearer ${token}` }
          });
          if (!res.ok) {
            scanErrors++;
            break;
          }
          const data = await res.json();
          for (const item of data.files || []) {
            if (!item.id || !item.name) continue;
            if (item.mimeType === 'application/vnd.google-apps.folder') {
              queue.push(item.id);
              continue;
            }
            if (isImageFile(item.name, item.mimeType)) {
              images.set(item.id, {
                id: item.id,
                mimeType: item.mimeType || 'application/octet-stream',
                size: Number(item.size || 0),
                version: String(item.version || ''),
                modifiedTime: item.modifiedTime || ''
              });
            }
          }
          pageToken = data.nextPageToken || null;
        } while (pageToken);
      } catch {
        scanErrors++;
      }
    }));
  }

  return { files: Array.from(images.values()), foldersScanned, scanErrors };
}

async function fetchLiveManifest() {
  try {
    const res = await fetch(`${PAGES_BASE_URL}/image-cache-manifest.json?_t=${Date.now()}`, {
      headers: { 'Cache-Control': 'no-cache' }
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json && typeof json.files === 'object') return json;
    return null;
  } catch {
    return null;
  }
}

async function downloadFileBuffer(url, headers = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr;
}

function setGitHubOutput(key, val) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    fs.appendFileSync(outPath, `${key}=${val}\n`, 'utf8');
  }
}

async function main() {
  const startedAt = Date.now();
  const token = await getGoogleAccessToken();
  const liveManifest = await fetchLiveManifest();
  const liveFiles = liveManifest?.files || {};

  const { files: driveImages, foldersScanned, scanErrors } = await scanDriveImages(token);

  // Prepare clean .pages-dist directory and ensure .pages-cache exists
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIST_DIR, 'img'), { recursive: true });
  fs.mkdirSync(path.join(CACHE_DIR, 'img'), { recursive: true });

  const manifestFiles = {};
  const expectedFilesSet = new Set();
  let reusedFromCache = 0;
  let reusedFromLive = 0;
  let newlyConverted = 0;
  let failed = 0;
  let totalBytesOut = 0;
  let maxSingleFileBytes = 0;

  let cursor = 0;
  async function worker() {
    while (cursor < driveImages.length) {
      const file = driveImages[cursor++];
      const hash = computeVersionHash(file);
      const thumbName = `${file.id}-${hash}-400.webp`;
      const webpName = `${file.id}-${hash}-1600.webp`;
      const thumbRel = `/img/${thumbName}`;
      const webpRel = `/img/${webpName}`;

      const cacheThumb = path.join(CACHE_DIR, 'img', thumbName);
      const cacheWebp = path.join(CACHE_DIR, 'img', webpName);
      const distThumb = path.join(DIST_DIR, 'img', thumbName);
      const distWebp = path.join(DIST_DIR, 'img', webpName);

      try {
        let thumbBuf;
        let webpBuf;

        // 1. Optional acceleration: reuse from GitHub Actions cache
        if (fs.existsSync(cacheThumb) && fs.existsSync(cacheWebp)) {
          thumbBuf = fs.readFileSync(cacheThumb);
          webpBuf = fs.readFileSync(cacheWebp);
          fs.writeFileSync(distThumb, thumbBuf);
          fs.writeFileSync(distWebp, webpBuf);
          reusedFromCache++;
        } else if (
          // 2. Fallback recovery if Actions cache is missing: reuse exact hashed WebPs from live Pages CDN
          liveFiles[file.id]?.thumb === thumbRel &&
          liveFiles[file.id]?.webp === webpRel
        ) {
          try {
            [thumbBuf, webpBuf] = await Promise.all([
              downloadFileBuffer(`${PAGES_BASE_URL}${thumbRel}`),
              downloadFileBuffer(`${PAGES_BASE_URL}${webpRel}`)
            ]);
            fs.writeFileSync(cacheThumb, thumbBuf);
            fs.writeFileSync(cacheWebp, webpBuf);
            fs.writeFileSync(distThumb, thumbBuf);
            fs.writeFileSync(distWebp, webpBuf);
            reusedFromLive++;
          } catch {
            // Live recovery missed; convert fresh from Drive below
            thumbBuf = null;
          }
        }

        // 3. New or modified Drive image: download read-only from Drive and generate 400px + 1600px WebPs
        if (!thumbBuf || !webpBuf) {
          const origBuf = await downloadFileBuffer(
            `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media&supportsAllDrives=true`,
            { Authorization: `Bearer ${token}` }
          );
          [webpBuf, thumbBuf] = await Promise.all([
            sharp(origBuf, { failOn: 'none' })
              .rotate()
              .resize({ width: 1600, withoutEnlargement: true })
              .webp({ quality: 82 })
              .toBuffer(),
            sharp(origBuf, { failOn: 'none' })
              .rotate()
              .resize({ width: 400, withoutEnlargement: true })
              .webp({ quality: 78 })
              .toBuffer()
          ]);

          fs.writeFileSync(cacheThumb, thumbBuf);
          fs.writeFileSync(cacheWebp, webpBuf);
          fs.writeFileSync(distThumb, thumbBuf);
          fs.writeFileSync(distWebp, webpBuf);
          newlyConverted++;
        }

        totalBytesOut += thumbBuf.length + webpBuf.length;
        maxSingleFileBytes = Math.max(maxSingleFileBytes, thumbBuf.length, webpBuf.length);
        expectedFilesSet.add(thumbName);
        expectedFilesSet.add(webpName);

        manifestFiles[file.id] = {
          v: file.version || '1',
          mod: file.modifiedTime,
          thumb: thumbRel,
          webp: webpRel
        };
      } catch {
        // Keep failed count aggregate-only so zero filenames/project names leak into public logs
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, driveImages.length)) }, () => worker()));

  // Prune stale WebP files from local cache dir so cache remains compact
  for (const cachedFile of fs.readdirSync(path.join(CACHE_DIR, 'img'))) {
    if (!expectedFilesSet.has(cachedFile)) {
      fs.unlinkSync(path.join(CACHE_DIR, 'img', cachedFile));
    }
  }

  // Sort manifest keys deterministically for clean comparison
  const sortedFiles = {};
  for (const k of Object.keys(manifestFiles).sort()) {
    sortedFiles[k] = manifestFiles[k];
  }

  const nextManifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    baseUrl: PAGES_BASE_URL,
    totalFiles: Object.keys(sortedFiles).length,
    files: sortedFiles
  };

  fs.writeFileSync(
    path.join(DIST_DIR, 'image-cache-manifest.json'),
    JSON.stringify(nextManifest),
    'utf8'
  );

  // Write Cloudflare Pages _headers (avoid repeating Access-Control-Allow-Origin across overlapping rules)
  const headersContent = `/*
  Access-Control-Allow-Origin: *
  Access-Control-Allow-Methods: GET, HEAD, OPTIONS
  Access-Control-Max-Age: 86400

/img/*
  Cache-Control: public, max-age=31536000, immutable

/image-cache-manifest.json
  Cache-Control: public, max-age=60, must-revalidate
`;
  fs.writeFileSync(path.join(DIST_DIR, '_headers'), headersContent, 'utf8');

  // Minimal root index.html (no filenames or client data)
  fs.writeFileSync(
    path.join(DIST_DIR, 'index.html'),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Svvayam Media CDN</title></head><body><p>Svvayam Media Optimization CDN active.</p></body></html>\n`,
    'utf8'
  );

  // Detect whether deployment collection actually changed compared to currently live manifest
  let added = 0;
  let updated = 0;
  let removed = 0;

  for (const [id, entry] of Object.entries(sortedFiles)) {
    const prev = liveFiles[id];
    if (!prev) {
      added++;
    } else if (prev.thumb !== entry.thumb || prev.webp !== entry.webp || prev.v !== entry.v) {
      updated++;
    }
  }
  for (const id of Object.keys(liveFiles)) {
    if (!sortedFiles[id]) removed++;
  }

  // Note: If any image failed or folder scan errored while live manifest existed, only deploy if new items added
  const hasChanges = !liveManifest || (added > 0 || updated > 0 || (removed > 0 && scanErrors === 0 && failed === 0));
  const totalPagesFiles = Object.keys(sortedFiles).length * 2 + 3; // thumbs + webps + manifest + _headers + index.html

  setGitHubOutput('CHANGES_DETECTED', hasChanges ? 'true' : 'false');
  setGitHubOutput('TOTAL_IMAGES', String(Object.keys(sortedFiles).length));
  setGitHubOutput('TOTAL_PAGES_FILES', String(totalPagesFiles));

  // Strictly aggregate summary log (zero customer/folder/file names!)
  console.log(JSON.stringify({
    foldersScanned,
    scanErrors,
    totalDriveImages: driveImages.length,
    manifestEntries: Object.keys(sortedFiles).length,
    totalPagesFiles,
    reusedFromCache,
    reusedFromLive,
    newlyConverted,
    failed,
    diffVsLive: { added, updated, removed },
    hasChanges,
    totalWebpMB: (totalBytesOut / 1024 / 1024).toFixed(2),
    maxSingleFileKB: (maxSingleFileBytes / 1024).toFixed(1),
    durationMs: Date.now() - startedAt
  }, null, 2));

  if (Object.keys(sortedFiles).length === 0) {
    throw new Error('Zero images processed; aborting to protect live CDN.');
  }
}

main().catch((err) => {
  console.error('Media sync failed:', err.message);
  process.exit(1);
});
