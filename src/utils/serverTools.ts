import type {
  ReservedServerInfo,
  RivalsDatacenter,
  RivalsServerInfo,
  UserGeoInfo,
} from '../types/studio';

export const RIVALS_PLACE_ID = '17625359962';

const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimates round-trip ping in ms over terrestrial fiber paths from geographic distance.
 */
export function estimatePingMs(distanceKm: number): number {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return 999;
  return Math.max(6, Math.round(8 + distanceKm * 0.0185));
}

export interface RawRoValraDatacenter {
  dataCenterIds?: number[];
  location?: {
    city?: string;
    country?: string;
    latLong?: [string | number, string | number];
  };
}

export function normalizeAndRankDatacenters(
  rawList: RawRoValraDatacenter[],
  userGeo: UserGeoInfo | null,
): RivalsDatacenter[] {
  const byCityKey = new Map<string, RivalsDatacenter>();

  for (const item of rawList) {
    const city = item.location?.city?.trim();
    const country = item.location?.country?.trim();
    const latRaw = item.location?.latLong?.[0];
    const lonRaw = item.location?.latLong?.[1];
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    const ids = Array.isArray(item.dataCenterIds) ? item.dataCenterIds.filter((n) => Number.isFinite(n)) : [];
    if (!city || !country || !Number.isFinite(lat) || !Number.isFinite(lon) || ids.length === 0) {
      continue;
    }

    const key = `${city.toLowerCase()}|${country.toLowerCase()}`;
    const existing = byCityKey.get(key);
    const distanceKm = userGeo ? Math.round(haversineKm(userGeo.lat, userGeo.lon, lat, lon)) : undefined;
    const estimatedPingMs = distanceKm !== undefined ? estimatePingMs(distanceKm) : undefined;

    if (existing) {
      for (const id of ids) {
        if (!existing.dataCenterIds.includes(id)) {
          existing.dataCenterIds.push(id);
        }
      }
    } else {
      byCityKey.set(key, {
        dataCenterIds: [...ids],
        city,
        country,
        lat,
        lon,
        distanceKm,
        estimatedPingMs,
      });
    }
  }

  const list = Array.from(byCityKey.values());
  list.sort((a, b) => {
    const da = a.distanceKm ?? Number.MAX_SAFE_INTEGER;
    const db = b.distanceKm ?? Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    return a.city.localeCompare(b.city);
  });
  return list;
}

export interface RawRoValraServer {
  server_id?: string;
  datacenter_id?: number;
  city?: string;
  region_code?: string;
  country?: string;
  first_seen?: string;
}

export interface RawRobloxPublicServer {
  id?: string;
  maxPlayers?: number;
  playing?: number;
  fps?: number;
  ping?: number;
}

export function mergeServersWithDatacentersAndPublic(
  rovalraServers: RawRoValraServer[],
  publicServers: RawRobloxPublicServer[],
  datacenters: RivalsDatacenter[],
  userGeo: UserGeoInfo | null,
  options?: { includeUnmatchedPublic?: boolean },
): RivalsServerInfo[] {
  const dcById = new Map<number, RivalsDatacenter>();
  const dcByCityCountry = new Map<string, RivalsDatacenter>();
  for (const dc of datacenters) {
    dcByCityCountry.set(`${dc.city.toLowerCase()}|${dc.country.toLowerCase()}`, dc);
    for (const id of dc.dataCenterIds) {
      dcById.set(id, dc);
    }
  }

  const publicById = new Map<string, RawRobloxPublicServer>();
  for (const pub of publicServers) {
    if (pub.id) {
      publicById.set(pub.id, pub);
    }
  }

  const out: RivalsServerInfo[] = [];
  const seenIds = new Set<string>();

  for (const srv of rovalraServers) {
    const id = srv.server_id?.trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const pub = publicById.get(id);
    const dc =
      (srv.datacenter_id !== undefined ? dcById.get(srv.datacenter_id) : undefined) ??
      (srv.city && srv.country
        ? dcByCityCountry.get(`${srv.city.toLowerCase()}|${srv.country.toLowerCase()}`)
        : undefined);

    const city = srv.city || dc?.city || 'Unknown';
    const country = srv.region_code || dc?.country || srv.country || '';
    const distanceKm =
      userGeo && dc ? Math.round(haversineKm(userGeo.lat, userGeo.lon, dc.lat, dc.lon)) : null;
    const estimatedPingMs = distanceKm !== null ? estimatePingMs(distanceKm) : null;

    out.push({
      serverId: id,
      datacenterId: srv.datacenter_id,
      city,
      country,
      regionCode: srv.region_code ?? dc?.country,
      distanceKm,
      estimatedPingMs,
      livePingMs: pub?.ping ?? null,
      fps: pub?.fps ?? null,
      playing: pub?.playing ?? null,
      maxPlayers: pub?.maxPlayers ?? null,
      firstSeen: srv.first_seen ?? null,
    });
  }

  if (options?.includeUnmatchedPublic !== false) {
    for (const pub of publicServers) {
      const id = pub.id?.trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      out.push({
        serverId: id,
        city: 'Roblox Matchmaking',
        country: '',
        distanceKm: null,
        estimatedPingMs: null,
        livePingMs: pub.ping ?? null,
        fps: pub.fps ?? null,
        playing: pub.playing ?? null,
        maxPlayers: pub.maxPlayers ?? null,
        firstSeen: null,
      });
    }
  }

  // Sort by estimatedPingMs first, then livePingMs
  out.sort((a, b) => {
    const scoreA = a.estimatedPingMs ?? (a.livePingMs !== null && a.livePingMs !== undefined ? a.livePingMs + 500 : 9999);
    const scoreB = b.estimatedPingMs ?? (b.livePingMs !== null && b.livePingMs !== undefined ? b.livePingMs + 500 : 9999);
    if (scoreA !== scoreB) return scoreA - scoreB;
    return (a.playing ?? 0) - (b.playing ?? 0);
  });

  return out;
}

const VALID_SERVER_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

export function buildRobloxJoinUri(params: {
  placeId?: string;
  jobId?: string;
  accessCode?: string;
}): string {
  const placeId = (params.placeId || RIVALS_PLACE_ID).trim();
  if (!/^\d{1,15}$/.test(placeId)) {
    throw new Error('Invalid Roblox placeId');
  }

  const uri = new URL('roblox://experiences/start');
  uri.searchParams.set('placeId', placeId);

  if (params.jobId) {
    const trimmedJob = params.jobId.trim();
    if (!VALID_SERVER_ID_RE.test(trimmedJob)) {
      throw new Error('Invalid Roblox server jobId');
    }
    uri.searchParams.set('gameInstanceId', trimmedJob);
  }

  if (params.accessCode) {
    const trimmedCode = params.accessCode.trim();
    if (!VALID_SERVER_ID_RE.test(trimmedCode)) {
      throw new Error('Invalid Roblox reserved accessCode');
    }
    uri.searchParams.set('accessCode', trimmedCode);
  }

  return uri.toString();
}

/**
 * Parses a Roblox client log (Froststrap ActivityWatcher.cs pattern) for the latest
 * RIVALS (or active) reserved server join / teleport accessCode & JobId.
 */
export function parseReservedServerFromLogText(logText: string): ReservedServerInfo {
  const lines = logText.split(/\r?\n/);

  let currentPlaceId = '';
  let currentJobId = '';
  let activeInSession = false;
  let currentJoinTypeId = 0;
  let lastReservedAccessCode = '';
  let lastReservedPlaceId = '';
  let lastReservedJobId = '';

  for (const line of lines) {
    // Pattern 1: ! Joining game 'uuid' place 17625359962 at ip
    const joinMatch = /! Joining game '([0-9a-f-]+)' place (\d+) at ([0-9.]+)/i.exec(line);
    if (joinMatch) {
      currentJobId = joinMatch[1];
      currentPlaceId = joinMatch[2];
      activeInSession = true;
      currentJoinTypeId = 0;
      if (lastReservedPlaceId && lastReservedPlaceId === currentPlaceId && lastReservedAccessCode) {
        // Carry forward reserved join if ! Joining game immediately follows doTeleport for same place
      }
    }

    // Pattern 2: doTeleport joinScriptUrl with JoinTypeId (5 = NewGamePrivateGame, 6 = SpecificPrivateGame)
    if (line.includes('doTeleport:') && line.includes('joinScriptUrl')) {
      const jtMatch = /JoinTypeId(?:=|%3D)(\d+)/i.exec(line);
      if (jtMatch) {
        currentJoinTypeId = Number(jtMatch[1]);
      }
      const placeMatch = /placeId(?:=|%3D)(\d+)/i.exec(line);
      if (placeMatch) {
        lastReservedPlaceId = placeMatch[1];
      }
      const codeMatch = /accessCode(?:=|%3D)([a-zA-Z0-9_-]+)/i.exec(line);
      if (codeMatch) {
        lastReservedAccessCode = codeMatch[1];
        if (currentJobId) lastReservedJobId = currentJobId;
      }
    }

    // Pattern 3: initiateTeleportToReservedServer / accessCode JSON field
    const jsonCodeMatch = /"(?:accessCode|reservedServerAccessCode)"\s*:\s*"([a-zA-Z0-9_-]+)"/.exec(line);
    if (jsonCodeMatch) {
      lastReservedAccessCode = jsonCodeMatch[1];
      lastReservedPlaceId = currentPlaceId || lastReservedPlaceId || RIVALS_PLACE_ID;
      if (currentJobId) lastReservedJobId = currentJobId;
      currentJoinTypeId = currentJoinTypeId || 5;
    }

    // Pattern 4: Disconnect / leave / shutdown resets activeInSession while remembering lastReservedAccessCode
    if (
      line.includes('Client:Disconnect') ||
      line.includes('Disconnect from') ||
      line.includes('SingleSurfaceApp::leaveGame') ||
      line.includes('Shutting down')
    ) {
      activeInSession = false;
    }
  }

  const targetPlaceId = lastReservedPlaceId || currentPlaceId || RIVALS_PLACE_ID;
  const isReserved =
    Boolean(lastReservedAccessCode) || currentJoinTypeId === 5 || currentJoinTypeId === 6;
  const sessionState = !activeInSession
    ? 'idle'
    : isReserved
      ? 'reserved'
      : 'public';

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
          ? `In reserved RIVALS server (${targetPlaceId}). One-click rejoin ready.`
          : `Saved last reserved RIVALS access code (${targetPlaceId}). Ready for 1-click rejoin.`,
    };
  }

  if (isReserved && currentJobId) {
    return {
      found: true,
      placeId: targetPlaceId,
      jobId: currentJobId,
      isReserved: true,
      sessionState,
      message: `Tracked reserved/private RIVALS instance (${currentJobId}).`,
    };
  }

  if (activeInSession && currentJobId) {
    return {
      found: true,
      placeId: targetPlaceId,
      jobId: currentJobId,
      isReserved: false,
      sessionState: 'public',
      message: `Currently in Public RIVALS server (${currentJobId}); no reserved accessCode detected yet.`,
    };
  }

  if (currentJobId) {
    return {
      found: true,
      placeId: targetPlaceId,
      jobId: currentJobId,
      isReserved: false,
      sessionState: 'idle',
      message: `Last RIVALS session (${currentJobId}) was a Public server; no reserved accessCode in log yet.`,
    };
  }

  return {
    found: false,
    placeId: RIVALS_PLACE_ID,
    isReserved: false,
    sessionState: 'idle',
    message: 'Idle — launch ROBLOX RIVALS to track your active Public or Reserved server live.',
  };
}

export function formatFflagValueDisplay(raw: string): string {
  return raw.trim();
}
