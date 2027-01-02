import express from 'express';
import dns from 'dns/promises';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import { createServer as createViteServer } from 'vite';
import {
  BOUNTY_CHARM_CREATORS,
  classifyRobloxPresence,
  isValidRobloxUsername,
  normalizeRobloxHandle,
  sortBcsCreators,
  type BcsCreatorState,
  type RawRobloxPresence,
} from './src/utils/bountyCharms';
import {
  isBlockedHostname,
  isPrivateOrReservedIp,
  normalizeExternalFetchUrl,
  parseAssetSourceInput,
} from './src/utils/externalAsset';

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = process.cwd();
const TAURI_DIR = path.join(ROOT_DIR, 'src-tauri');
const RIVALS_PLACE_ID = '17625359962';

interface ExportBundlePayload {
  manifest: Record<string, unknown>;
  fflags: Record<string, unknown>;
  customFflags?: {
    enabled?: boolean;
    warningAccepted?: boolean;
    flags?: Record<string, string>;
  };
  skyboxFramesBase64: Array<{ filename: string; dataBase64: string }>;
  arenaTextureBase64: string;
  soundsBase64: Array<{ filename: string; dataBase64: string }>;
  clearCache?: boolean;
  patchPlatformContent?: boolean;
}

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'target',
  '.git',
  '.playwright-cli',
  '.aistudio',
  '.agents',
  '.venv',
]);

function addDirToZip(zip: JSZip, dirPath: string, zipPrefix: string) {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    const rel = zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      addDirToZip(zip, full, rel);
    } else {
      zip.file(rel, fs.readFileSync(full));
    }
  }
}

function stripDataUrlPrefix(b64: string): string {
  const idx = b64.indexOf('base64,');
  return idx >= 0 ? b64.slice(idx + 7) : b64;
}

function detectRobloxInstallation(): {
  detected: boolean;
  platform: string;
  robloxDir: string | null;
  versionDirs: string[];
  hasStorageDb: boolean;
  hasHttpCache: boolean;
} {
  const candidates: string[] = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Roblox'));
  }
  const home = os.homedir();
  candidates.push(
    path.join(home, 'AppData', 'Local', 'Roblox'),
    path.join(home, 'Library', 'Roblox'),
    path.join(home, '.local', 'share', 'Roblox'),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const versionsRoot = path.join(candidate, 'Versions');
      const versionDirs: string[] = [];
      if (fs.existsSync(versionsRoot)) {
        for (const entry of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const full = path.join(versionsRoot, entry.name);
            if (fs.existsSync(path.join(full, 'PlatformContent'))) {
              versionDirs.push(full);
            }
          }
        }
      }
      return {
        detected: true,
        platform: process.platform,
        robloxDir: candidate,
        versionDirs,
        hasStorageDb: fs.existsSync(path.join(candidate, 'rbx-storage.db')),
        hasHttpCache: fs.existsSync(path.join(candidate, 'http')),
      };
    }
  }

  return {
    detected: false,
    platform: process.platform,
    robloxDir: null,
    versionDirs: [],
    hasStorageDb: false,
    hasHttpCache: false,
  };
}

function sanitizeRegionParam(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return '';
  return /^[A-Za-z0-9 ,.-]+$/.test(trimmed) ? trimmed : '';
}

function analyzeRobloxLogSession(): {
  found: boolean;
  placeId: string;
  jobId?: string;
  accessCode?: string;
  lastReservedAccessCode?: string;
  isReserved: boolean;
  sessionState: 'idle' | 'public' | 'reserved';
  message: string;
} {
  const status = detectRobloxInstallation();
  if (!status.robloxDir) {
    return {
      found: false,
      placeId: RIVALS_PLACE_ID,
      isReserved: false,
      sessionState: 'idle',
      message: 'Idle — launch ROBLOX RIVALS on Windows to track Public or Reserved servers live.',
    };
  }
  const logsDir = path.join(status.robloxDir, 'logs');
  if (!fs.existsSync(logsDir)) {
    return {
      found: false,
      placeId: RIVALS_PLACE_ID,
      isReserved: false,
      sessionState: 'idle',
      message: 'No Roblox logs found yet.',
    };
  }

  const logFiles = fs
    .readdirSync(logsDir)
    .filter((n) => n.endsWith('.log'))
    .map((n) => {
      const full = path.join(logsDir, n);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 6);

  let currentPlaceId = '';
  let currentJobId = '';
  let activeInSession = false;
  let currentJoinTypeId = 0;
  let lastReservedAccessCode = '';
  let lastReservedPlaceId = '';
  let lastReservedJobId = '';

  for (const lf of logFiles) {
    try {
      const text = fs.readFileSync(lf.full, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const joinMatch = /! Joining game '([0-9a-f-]+)' place (\d+) at ([0-9.]+)/i.exec(line);
        if (joinMatch) {
          currentJobId = joinMatch[1];
          currentPlaceId = joinMatch[2];
          activeInSession = true;
          currentJoinTypeId = 0;
        }
        if (line.includes('doTeleport:') && line.includes('joinScriptUrl')) {
          const jtMatch = /JoinTypeId(?:=|%3D)(\d+)/i.exec(line);
          if (jtMatch) currentJoinTypeId = Number(jtMatch[1]);
          const placeMatch = /placeId(?:=|%3D)(\d+)/i.exec(line);
          if (placeMatch) lastReservedPlaceId = placeMatch[1];
          const codeMatch = /accessCode(?:=|%3D)([a-zA-Z0-9_-]+)/i.exec(line);
          if (codeMatch) {
            lastReservedAccessCode = codeMatch[1];
            if (currentJobId) lastReservedJobId = currentJobId;
          }
        }
        const jsonCodeMatch = /"(?:accessCode|reservedServerAccessCode)"\s*:\s*"([a-zA-Z0-9_-]+)"/.exec(line);
        if (jsonCodeMatch) {
          lastReservedAccessCode = jsonCodeMatch[1];
          lastReservedPlaceId = currentPlaceId || lastReservedPlaceId || RIVALS_PLACE_ID;
          if (currentJobId) lastReservedJobId = currentJobId;
          currentJoinTypeId = currentJoinTypeId || 5;
        }
        if (
          line.includes('Client:Disconnect') ||
          line.includes('Disconnect from') ||
          line.includes('SingleSurfaceApp::leaveGame') ||
          line.includes('Shutting down')
        ) {
          activeInSession = false;
        }
      }
      if (lastReservedAccessCode || currentJobId) break;
    } catch {
      // ignore unreadable log
    }
  }

  const targetPlaceId = lastReservedPlaceId || currentPlaceId || RIVALS_PLACE_ID;
  const isReserved =
    Boolean(lastReservedAccessCode) || currentJoinTypeId === 5 || currentJoinTypeId === 6;
  const sessionState = !activeInSession ? 'idle' : isReserved ? 'reserved' : 'public';

  if (lastReservedAccessCode) {
    return {
      found: true,
      placeId: targetPlaceId,
      jobId: lastReservedJobId || currentJobId || undefined,
      accessCode: lastReservedAccessCode,
      lastReservedAccessCode,
      isReserved: true,
      sessionState,
      message:
        sessionState === 'reserved'
          ? `In Reserved RIVALS server (${targetPlaceId}). One-click rejoin ready.`
          : `Saved last Reserved RIVALS server (${targetPlaceId}). Ready for 1-click rejoin.`,
    };
  }

  if (activeInSession && currentJobId) {
    return {
      found: true,
      placeId: targetPlaceId,
      jobId: currentJobId,
      isReserved: false,
      sessionState: 'public',
      message: `In Public RIVALS server (${currentJobId}).`,
    };
  }

  return {
    found: Boolean(currentJobId),
    placeId: targetPlaceId,
    jobId: currentJobId || undefined,
    isReserved: false,
    sessionState: 'idle',
    message: 'Idle — launch ROBLOX RIVALS to track Public or Reserved servers live.',
  };
}

let cachedRivalsMeta: {
  expiresAt: number;
  data: {
    placeId: string;
    universeId: string;
    name: string;
    iconUrl: string | null;
    thumbnailUrl: string | null;
  };
} | null = null;

const MAX_EXTERNAL_ASSET_BYTES = 25 * 1024 * 1024;

function detectAssetMimeAndExt(bytes: Uint8Array, contentType?: string | null): { mimeType: string; ext: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return { mimeType: 'audio/wav', ext: 'wav' };
  }
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { mimeType: 'audio/ogg', ext: 'ogg' };
  }
  if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return { mimeType: 'audio/flac', ext: 'flac' };
  }
  if (
    (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return { mimeType: 'audio/mpeg', ext: 'mp3' };
  }
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return { mimeType: 'image/png', ext: 'png' };
  if (ct.includes('jpeg') || ct.includes('jpg')) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (ct.includes('webp')) return { mimeType: 'image/webp', ext: 'webp' };
  if (ct.includes('wav')) return { mimeType: 'audio/wav', ext: 'wav' };
  if (ct.includes('ogg')) return { mimeType: 'audio/ogg', ext: 'ogg' };
  if (ct.includes('mpeg') || ct.includes('mp3')) return { mimeType: 'audio/mpeg', ext: 'mp3' };
  return { mimeType: 'application/octet-stream', ext: 'bin' };
}

async function readResponseBytesWithLimit(res: Response, limitBytes = MAX_EXTERNAL_ASSET_BYTES): Promise<Uint8Array> {
  const lenHeader = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(lenHeader) && lenHeader > limitBytes) {
    throw new Error('Remote file exceeds 25 MB limit.');
  }
  if (!res.body) {
    return new Uint8Array(0);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('Remote file exceeds 25 MB limit.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing credentials are not permitted.');
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new Error('Local or internal hostnames cannot be fetched.');
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  try {
    const resolved = await dns.lookup(cleanHost, { all: true });
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new Error('Hostname did not resolve to any address.');
    }
    for (const addr of resolved) {
      if (isPrivateOrReservedIp(addr.address)) {
        throw new Error('Resolved IP address belongs to a restricted or internal network.');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('restricted')) throw err;
    throw new Error(`Could not resolve remote hostname ${cleanHost}.`);
  }
  return parsed;
}

async function fetchRobloxAssetById(id: string): Promise<{ bytes: Uint8Array; resolvedUrl: string; contentType: string | null }> {
  const directUrl = `https://assetdelivery.roblox.com/v1/asset/?id=${encodeURIComponent(id)}`;
  const res = await fetch(directUrl, {
    headers: {
      'User-Agent': 'Roblox/WinInet',
      'Roblox-Place-Id': RIVALS_PLACE_ID,
    },
    signal: AbortSignal.timeout(15000),
  });

  if (res.ok) {
    const bytes = await readResponseBytesWithLimit(res);
    return { bytes, resolvedUrl: directUrl, contentType: res.headers.get('content-type') };
  }

  if (res.status === 401 || res.status === 403) {
    const batchRes = await fetch('https://assetdelivery.roblox.com/v1/assets/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Roblox/WinInet',
        'Roblox-Place-Id': RIVALS_PLACE_ID,
      },
      body: JSON.stringify([{ requestId: id, assetId: Number(id) }]),
      signal: AbortSignal.timeout(15000),
    });
    if (batchRes.ok) {
      const json = (await batchRes.json()) as Array<{
        location?: string;
        locations?: Array<{ location?: string }>;
      }>;
      const entry = Array.isArray(json) ? json[0] : undefined;
      const loc = entry?.location || entry?.locations?.[0]?.location;
      if (loc) {
        await assertSafePublicUrl(loc);
        const cdnRes = await fetch(loc, { signal: AbortSignal.timeout(15000) });
        if (cdnRes.ok) {
          const bytes = await readResponseBytesWithLimit(cdnRes);
          return { bytes, resolvedUrl: loc, contentType: cdnRes.headers.get('content-type') };
        }
      }
    }
    throw new Error(`Roblox returned HTTP ${res.status} for asset ${id} (may be private/off-sale).`);
  }

  throw new Error(`Roblox returned HTTP ${res.status} for asset ${id}.`);
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 6000): Promise<unknown> {
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Flint/1.0',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '30mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      tauriReady: fs.existsSync(path.join(TAURI_DIR, 'Cargo.toml')),
    });
  });

  app.get('/api/roblox-status', (_req, res) => {
    res.json(detectRobloxInstallation());
  });

  // RIVALS (17625359962) server finder endpoints
  app.get('/api/servers/geo', async (_req, res) => {
    try {
      const data = (await fetchJsonWithTimeout('https://ipinfo.io/json', 5000)) as {
        city?: string;
        country?: string;
        loc?: string;
      };
      let lat: number | undefined;
      let lng: number | undefined;
      if (typeof data.loc === 'string' && data.loc.includes(',')) {
        const [a, b] = data.loc.split(',').map(Number);
        if (Number.isFinite(a) && Number.isFinite(b)) {
          lat = a;
          lng = b;
        }
      }
      res.json({ city: data.city, country: data.country, lat, lng });
    } catch {
      res.status(200).json({});
    }
  });

  app.get('/api/servers/datacenters', async (_req, res) => {
    try {
      const data = await fetchJsonWithTimeout('https://apis.rovalra.com/v1/datacenters/list', 6000);
      res.json(data);
    } catch {
      res.status(200).json([]);
    }
  });

  app.get('/api/servers/rivals-meta', async (_req, res) => {
    if (cachedRivalsMeta && Date.now() < cachedRivalsMeta.expiresAt) {
      res.json(cachedRivalsMeta.data);
      return;
    }

    let universeId = '6035872082';
    let iconUrl: string | null = null;
    let thumbnailUrl: string | null = null;

    try {
      const uData = (await fetchJsonWithTimeout(
        `https://apis.roblox.com/universes/v1/places/${RIVALS_PLACE_ID}/universe`,
        5000,
      )) as { universeId?: number };
      if (uData?.universeId) {
        universeId = String(uData.universeId);
      }
    } catch {
      // keep known universeId fallback
    }

    const [iconData, thumbData] = await Promise.all([
      fetchJsonWithTimeout(
        `https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&returnPolicy=PlaceHolder&size=512x512&format=Png&isCircular=false`,
        6000,
      ).catch(() => null) as Promise<{ data?: Array<{ imageUrl?: string }> } | null>,
      fetchJsonWithTimeout(
        `https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${universeId}&countPerUniverse=1&defaults=true&size=768x432&format=Png&isCircular=false`,
        6000,
      ).catch(() => null) as Promise<{
        data?: Array<{ thumbnails?: Array<{ imageUrl?: string }> }>;
      } | null>,
    ]);

    iconUrl = iconData?.data?.[0]?.imageUrl ?? null;
    thumbnailUrl = thumbData?.data?.[0]?.thumbnails?.[0]?.imageUrl ?? null;

    const payload = {
      placeId: RIVALS_PLACE_ID,
      universeId,
      name: 'RIVALS',
      iconUrl,
      thumbnailUrl,
    };
    if (iconUrl || thumbnailUrl) {
      cachedRivalsMeta = { expiresAt: Date.now() + 10 * 60_000, data: payload };
    }
    res.json(payload);
  });

  app.get('/api/servers/rovalra', async (req, res) => {
    try {
      const city = sanitizeRegionParam(req.query.city);
      const country = sanitizeRegionParam(req.query.country);
      const countriesRaw = sanitizeRegionParam(req.query.countries);

      if (city || country) {
        const qs = new URLSearchParams({ place_id: RIVALS_PLACE_ID, cursor: '0' });
        if (city) qs.set('city', city);
        if (country) qs.set('country', country);
        const url = `https://apis.rovalra.com/v1/servers/region?${qs.toString()}`;
        const data = (await fetchJsonWithTimeout(url, 6500)) as { servers?: unknown[] };
        let list = Array.isArray(data?.servers) ? data.servers : [];

        // If exact city + country had 0 indexed instances right now, try country-wide fallback
        if (list.length === 0 && city && country) {
          const qsCountry = new URLSearchParams({
            place_id: RIVALS_PLACE_ID,
            country,
            cursor: '0',
          });
          const countryData = (await fetchJsonWithTimeout(
            `https://apis.rovalra.com/v1/servers/region?${qsCountry.toString()}`,
            6500,
          ).catch(() => ({ servers: [] }))) as { servers?: unknown[] };
          list = Array.isArray(countryData?.servers) ? countryData.servers : [];
        }

        res.json({ servers: list });
        return;
      }

      // Unfiltered query: RoValra requires at least one location parameter, so fan out concurrently across nearest countries
      const countryCodes = (countriesRaw ? countriesRaw.split(',') : ['PL', 'DE', 'NL', 'GB', 'FR', 'US'])
        .map((c) => c.trim().toUpperCase())
        .filter((c) => /^[A-Z]{2}$/.test(c))
        .slice(0, 6);

      const results = await Promise.all(
        countryCodes.map((cc) => {
          const qs = new URLSearchParams({
            place_id: RIVALS_PLACE_ID,
            country: cc,
            cursor: '0',
          });
          return fetchJsonWithTimeout(
            `https://apis.rovalra.com/v1/servers/region?${qs.toString()}`,
            6000,
          )
            .then((d) => ((d as { servers?: unknown[] })?.servers ?? []))
            .catch(() => []);
        }),
      );

      res.json({ servers: results.flat() });
    } catch {
      res.status(200).json({ servers: [] });
    }
  });

  app.get('/api/servers/public', async (_req, res) => {
    try {
      const url = `https://games.roblox.com/v1/games/${RIVALS_PLACE_ID}/servers/Public?sortOrder=Asc&limit=100`;
      const data = await fetchJsonWithTimeout(url, 6500);
      res.json(data);
    } catch {
      res.status(200).json({ data: [] });
    }
  });

  app.get('/api/servers/reserved-last', (_req, res) => {
    const info = analyzeRobloxLogSession();
    res.json({
      ...info,
      launched: Boolean(info.accessCode),
      joinUri: info.accessCode
        ? `roblox://experiences/start?placeId=${info.placeId}&accessCode=${info.accessCode}`
        : undefined,
    });
  });

  interface CachedBcsIdentity {
    userId: number;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    expiresAt: number;
  }
  const bcsIdentityCache = new Map<string, CachedBcsIdentity>();

  app.post('/api/bcs/scan', async (req, res) => {
    try {
      const customRaw: unknown[] = Array.isArray(req.body?.customUsernames)
        ? req.body.customUsernames
        : [];
      const customUsernames: string[] = [];
      for (const item of customRaw) {
        if (typeof item !== 'string') continue;
        const clean = normalizeRobloxHandle(item);
        if (isValidRobloxUsername(clean)) {
          customUsernames.push(clean);
        }
      }

      const seedList: Array<{
        charmName: string;
        username: string;
        role: 'Content Creator' | 'Developer' | 'Custom';
      }> = BOUNTY_CHARM_CREATORS.map((c) => ({ ...c }));

      const seenSeed = new Set(seedList.map((s) => s.username.toLowerCase()));
      for (const handle of customUsernames) {
        const key = handle.toLowerCase();
        if (seenSeed.has(key)) continue;
        seenSeed.add(key);
        seedList.push({ charmName: handle, username: handle, role: 'Custom' });
      }

      const now = Date.now();
      const missingUsernames = seedList
        .map((s) => s.username)
        .filter((u) => {
          const cached = bcsIdentityCache.get(u.toLowerCase());
          return !cached || cached.expiresAt <= now;
        });

      // 1. Resolve missing Roblox usernames in batches of 50
      for (let i = 0; i < missingUsernames.length; i += 50) {
        const batch = missingUsernames.slice(i, i + 50);
        try {
          const uResp = await fetch('https://users.roblox.com/v1/usernames/users', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'User-Agent': 'Flint/2.0',
            },
            body: JSON.stringify({ usernames: batch, excludeBannedUsers: false }),
            signal: AbortSignal.timeout(7000),
          });
          if (uResp.ok) {
            const uJson = (await uResp.json()) as {
              data?: Array<{
                requestedUsername?: string;
                id?: number;
                name?: string;
                displayName?: string;
              }>;
            };
            const rows = Array.isArray(uJson?.data) ? uJson.data : [];
            for (const row of rows) {
              if (!row.id || !row.name) continue;
              const reqKey = (row.requestedUsername || row.name).toLowerCase();
              bcsIdentityCache.set(reqKey, {
                userId: row.id,
                username: row.name,
                displayName: row.displayName || row.name,
                avatarUrl: bcsIdentityCache.get(reqKey)?.avatarUrl ?? null,
                expiresAt: now + 30 * 60_000,
              });
            }
          }
        } catch {
          // Ignore transient lookup failures; stale cache or offline fallback handles it
        }
      }

      // 2. Fetch avatar headshots for resolved IDs that don't yet have one
      const needAvatarIds: number[] = [];
      for (const s of seedList) {
        const cached = bcsIdentityCache.get(s.username.toLowerCase());
        if (cached && cached.userId > 0 && !cached.avatarUrl) {
          needAvatarIds.push(cached.userId);
        }
      }
      if (needAvatarIds.length > 0) {
        for (let i = 0; i < needAvatarIds.length; i += 50) {
          const idChunk = needAvatarIds.slice(i, i + 50);
          try {
            const thumbData = (await fetchJsonWithTimeout(
              `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${idChunk.join(',')}&size=150x150&format=Png&isCircular=false`,
              7000,
            )) as { data?: Array<{ targetId?: number; imageUrl?: string }> };
            const items = Array.isArray(thumbData?.data) ? thumbData.data : [];
            for (const item of items) {
              if (!item.targetId || !item.imageUrl) continue;
              for (const [k, v] of bcsIdentityCache.entries()) {
                if (v.userId === item.targetId) {
                  bcsIdentityCache.set(k, { ...v, avatarUrl: item.imageUrl });
                }
              }
            }
          } catch {
            // Non-blocking
          }
        }
      }

      // 3. Batch-query live Roblox presence (presence.roblox.com/v1/presence/users)
      const allIds: number[] = [];
      for (const s of seedList) {
        const cached = bcsIdentityCache.get(s.username.toLowerCase());
        if (cached?.userId) allIds.push(cached.userId);
      }

      const presenceByUserId = new Map<number, RawRobloxPresence>();
      let presenceError: string | null = null;
      if (allIds.length > 0) {
        for (let i = 0; i < allIds.length; i += 50) {
          const chunk = allIds.slice(i, i + 50);
          try {
            const pResp = await fetch('https://presence.roblox.com/v1/presence/users', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'User-Agent': 'Flint/2.0',
              },
              body: JSON.stringify({ userIds: chunk }),
              signal: AbortSignal.timeout(7000),
            });
            if (pResp.ok) {
              const pJson = (await pResp.json()) as { userPresences?: RawRobloxPresence[] };
              const arr = Array.isArray(pJson?.userPresences) ? pJson.userPresences : [];
              for (const entry of arr) {
                if (entry.userId) {
                  presenceByUserId.set(entry.userId, entry);
                }
              }
            } else if (pResp.status === 401) {
              presenceError = 'Roblox Presence API requires a logged-in session (HTTP 401) — live status & server IDs are unavailable without authentication.';
            } else {
              presenceError = `Roblox Presence API returned HTTP ${pResp.status}`;
            }
          } catch {
            presenceError = 'Timed out querying Roblox Presence API.';
          }
        }
      }

      const checkedAt = new Date().toISOString();
      const creatorsRaw: BcsCreatorState[] = seedList.map((seed) => {
        const identity = bcsIdentityCache.get(seed.username.toLowerCase()) ?? null;
        const rawPresence = identity ? presenceByUserId.get(identity.userId) : undefined;
        const classified = classifyRobloxPresence(rawPresence);
        return {
          charmName: seed.charmName,
          username: identity?.username || seed.username,
          role: seed.role,
          userId: identity?.userId ?? null,
          displayName: identity?.displayName || seed.username,
          avatarUrl: identity?.avatarUrl ?? null,
          status: classified.status,
          statusLabel: classified.statusLabel,
          gameName: classified.gameName,
          placeId: classified.placeId,
          jobId: classified.jobId,
          joinable: classified.joinable,
          lastUpdatedAt: checkedAt,
        };
      });

      const creators = sortBcsCreators(creatorsRaw);
      let inRivals = 0;
      let inOtherGame = 0;
      let online = 0;
      let offline = 0;
      for (const c of creators) {
        if (c.status === 'in_rivals') inRivals++;
        else if (c.status === 'in_other_game') inOtherGame++;
        else if (c.status === 'online') online++;
        else offline++;
      }

      res.json({
        creators,
        checkedAt,
        counts: { inRivals, inOtherGame, online, offline },
        error: presenceError,
      });
    } catch {
      res.status(500).json({ error: 'BCS scan failed while querying Roblox.' });
    }
  });

  app.post('/api/fetch-external-asset', async (req, res) => {
    try {
      const rawInput = typeof req.body?.input === 'string' ? req.body.input : '';
      const parsedSource = parseAssetSourceInput(rawInput);
      if (parsedSource.kind === 'invalid') {
        res.status(400).json({ error: parsedSource.error });
        return;
      }

      if (parsedSource.kind === 'roblox') {
        let fetched = await fetchRobloxAssetById(parsedSource.id);
        const headText = new TextDecoder().decode(fetched.bytes.slice(0, 4096));
        if (headText.trimStart().startsWith('<roblox')) {
          const embeddedMatch = /rbxassetid:\/\/(\d+)|[?&]id=(\d+)/i.exec(headText);
          const embeddedId = embeddedMatch?.[1] || embeddedMatch?.[2];
          if (embeddedId && embeddedId !== parsedSource.id) {
            fetched = await fetchRobloxAssetById(embeddedId);
          }
        }
        const { mimeType, ext } = detectAssetMimeAndExt(fetched.bytes, fetched.contentType);
        res.json({
          filename: `roblox_${parsedSource.id}.${ext}`,
          mimeType,
          dataBase64: Buffer.from(fetched.bytes).toString('base64'),
          resolvedUrl: fetched.resolvedUrl,
        });
        return;
      }

      let currentUrl = parsedSource.url;
      for (let hop = 0; hop <= 4; hop++) {
        const safeUrl = await assertSafePublicUrl(currentUrl);
        const remoteRes = await fetch(safeUrl.toString(), {
          redirect: 'manual',
          headers: { 'User-Agent': 'Flint/2.0' },
          signal: AbortSignal.timeout(15000),
        });

        if (remoteRes.status >= 300 && remoteRes.status < 400) {
          if (hop === 4) {
            res.status(400).json({ error: 'Too many redirects while downloading file.' });
            return;
          }
          const location = remoteRes.headers.get('location');
          if (!location) {
            res.status(400).json({ error: 'Redirect missing Location header.' });
            return;
          }
          currentUrl = normalizeExternalFetchUrl(new URL(location, safeUrl).toString());
          continue;
        }

        if (!remoteRes.ok) {
          res.status(400).json({ error: `Remote server returned HTTP ${remoteRes.status}.` });
          return;
        }

        const bytes = await readResponseBytesWithLimit(remoteRes);
        const { mimeType, ext } = detectAssetMimeAndExt(bytes, remoteRes.headers.get('content-type'));
        const tailName = path.basename(safeUrl.pathname).trim();
        const filename = tailName && tailName !== '/' ? tailName : `imported.${ext}`;
        res.json({
          filename,
          mimeType,
          dataBase64: Buffer.from(bytes).toString('base64'),
          resolvedUrl: safeUrl.toString(),
        });
        return;
      }
      res.status(400).json({ error: 'Failed to download remote asset.' });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to fetch asset from ID or URL.',
      });
    }
  });

  app.post('/api/apply-local', (req, res) => {
    try {
      const body = req.body as Partial<ExportBundlePayload>;
      if (!body || !body.manifest) {
        res.status(400).json({ error: 'Missing required client profile payload.' });
        return;
      }

      const status = detectRobloxInstallation();
      if (!status.detected || !status.robloxDir) {
        res.status(404).json({
          patched: false,
          error: 'Roblox was not detected on this host.',
          platform: status.platform,
          hint: 'Download the Desktop App Project (.zip) and run build.bat on Windows to build and launch Flint.exe.',
        });
        return;
      }

      let clearedEntries = 0;
      if (body.clearCache !== false) {
        for (const folder of ['http', 'Downloads']) {
          const dir = path.join(status.robloxDir, folder);
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
            fs.mkdirSync(dir, { recursive: true });
            clearedEntries++;
          }
        }
      }

      const stagingDir = path.join(status.robloxDir, 'Flint_Assets');
      fs.mkdirSync(path.join(stagingDir, 'textures'), { recursive: true });
      fs.mkdirSync(path.join(stagingDir, 'skybox'), { recursive: true });
      fs.mkdirSync(path.join(stagingDir, 'sounds'), { recursive: true });

      fs.writeFileSync(path.join(stagingDir, 'rivals_profile.json'), JSON.stringify(body.manifest, null, 2));
      if (body.arenaTextureBase64 && body.arenaTextureBase64.trim().length > 0) {
        const texBuf = Buffer.from(stripDataUrlPrefix(body.arenaTextureBase64), 'base64');
        fs.writeFileSync(path.join(stagingDir, 'textures', 'arena_texture.png'), texBuf);
        fs.writeFileSync(path.join(stagingDir, 'textures', 'arena_64x64.png'), texBuf);
      }

      if (Array.isArray(body.skyboxFramesBase64)) {
        for (const frame of body.skyboxFramesBase64) {
          fs.writeFileSync(
            path.join(stagingDir, 'skybox', path.basename(frame.filename)),
            Buffer.from(stripDataUrlPrefix(frame.dataBase64), 'base64'),
          );
        }
      }
      if (Array.isArray(body.soundsBase64)) {
        for (const snd of body.soundsBase64) {
          fs.writeFileSync(
            path.join(stagingDir, 'sounds', path.basename(snd.filename)),
            Buffer.from(stripDataUrlPrefix(snd.dataBase64), 'base64'),
          );
        }
      }

      let patchedVersionCount = 0;
      const effectiveFflags: Record<string, unknown> = { ...(body.fflags ?? {}) };
      const customOn = Boolean(body.customFflags?.enabled && body.customFflags?.warningAccepted);
      if (customOn && body.customFflags?.flags) {
        for (const [k, v] of Object.entries(body.customFflags.flags)) {
          const t = String(v).trim();
          effectiveFflags[k] =
            t.toLowerCase() === 'true'
              ? true
              : t.toLowerCase() === 'false'
                ? false
                : /^-?\d+$/.test(t)
                  ? Number(t)
                  : t;
        }
        effectiveFflags.DFIntSecondsBetweenDynamicVariableReloading = 2;
      }
      const fflagsJson = JSON.stringify(effectiveFflags, null, 2);
      for (const verDir of status.versionDirs) {
        const settingsDir = path.join(verDir, 'ClientSettings');
        fs.mkdirSync(settingsDir, { recursive: true });
        fs.writeFileSync(path.join(settingsDir, 'ClientAppSettings.json'), fflagsJson);
        patchedVersionCount++;

        if (body.patchPlatformContent !== false && Array.isArray(body.skyboxFramesBase64) && body.skyboxFramesBase64.length > 0) {
          const skyDir = path.join(verDir, 'PlatformContent', 'pc', 'textures', 'sky');
          if (fs.existsSync(skyDir)) {
            const firstFrameBuf = Buffer.from(stripDataUrlPrefix(body.skyboxFramesBase64[0].dataBase64), 'base64');
            for (const face of ['bk', 'dn', 'ft', 'lf', 'rt', 'up']) {
              const specific = body.skyboxFramesBase64.find((f) => f.filename.includes(`_${face}.`));
              const buf = specific
                ? Buffer.from(stripDataUrlPrefix(specific.dataBase64), 'base64')
                : firstFrameBuf;
              fs.writeFileSync(path.join(skyDir, `sky512_${face}.tex`), buf);
            }
          }
        }
      }

      res.json({
        patched: true,
        robloxDir: status.robloxDir,
        patchedVersionCount,
        clearedEntries,
        stagingDir,
      });
    } catch (err) {
      console.error('Local patch error:', err);
      res.status(500).json({ error: 'Failed to write client overrides to local Roblox directory.' });
    }
  });

  const handleExportDesktopProject = async (req: express.Request, res: express.Response) => {
    try {
      const body = req.body as Partial<ExportBundlePayload>;
      if (!body || !body.manifest) {
        res.status(400).json({ error: 'Missing required profile manifest payload.' });
        return;
      }

      const zip = new JSZip();

      const rootFiles = [
        'README.md',
        'package.json',
        'index.html',
        'tsconfig.json',
        'vite.config.ts',
        'metadata.json',
        '.gitignore',
        'build.bat',
      ];
      for (const fileName of rootFiles) {
        const full = path.join(ROOT_DIR, fileName);
        if (fs.existsSync(full)) {
          zip.file(fileName, fs.readFileSync(full));
        }
      }

      addDirToZip(zip, path.join(ROOT_DIR, 'src'), 'src');
      addDirToZip(zip, path.join(ROOT_DIR, 'public'), 'public');
      addDirToZip(zip, TAURI_DIR, 'src-tauri');
      addDirToZip(zip, path.join(ROOT_DIR, 'engine'), 'engine');

      const exportFflags: Record<string, unknown> = { ...(body.fflags ?? {}) };
      if (body.customFflags?.enabled && body.customFflags?.warningAccepted && body.customFflags?.flags) {
        for (const [k, v] of Object.entries(body.customFflags.flags)) {
          exportFflags[k] = v;
        }
      }

      zip.file('profile/rivals_profile.json', JSON.stringify(body.manifest, null, 2));
      zip.file('profile/ClientAppSettings.json', JSON.stringify(exportFflags, null, 2));
      if (body.arenaTextureBase64 && body.arenaTextureBase64.trim().length > 0) {
        const texBuf = Buffer.from(stripDataUrlPrefix(body.arenaTextureBase64), 'base64');
        zip.file('profile/assets/textures/arena_texture.png', texBuf);
        zip.file('profile/assets/textures/arena_64x64.png', texBuf);
      }

      if (Array.isArray(body.skyboxFramesBase64)) {
        for (const frame of body.skyboxFramesBase64) {
          zip.file(
            `profile/assets/skybox/${path.basename(frame.filename)}`,
            Buffer.from(stripDataUrlPrefix(frame.dataBase64), 'base64'),
          );
        }
      }
      if (Array.isArray(body.soundsBase64)) {
        for (const snd of body.soundsBase64) {
          zip.file(
            `profile/assets/sounds/${path.basename(snd.filename)}`,
            Buffer.from(stripDataUrlPrefix(snd.dataBase64), 'base64'),
          );
        }
      }

      const archive = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="Flint-Desktop.zip"');
      res.send(archive);
    } catch (err) {
      console.error('Export desktop project error:', err);
      res.status(500).json({ error: 'Failed to package desktop project.' });
    }
  };

  app.post('/api/export-desktop-project', handleExportDesktopProject);
  app.post('/api/export-rust-bundle', handleExportDesktopProject);

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Flint server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error(err);
  process.exit(1);
});
