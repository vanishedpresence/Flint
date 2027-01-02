import type {
  BackgroundServiceSettings,
  CustomFflagsConfig,
  ReservedServerInfo,
  RivalsDatacenter,
  RivalsMetaInfo,
  RivalsProfileManifest,
  RivalsServerInfo,
  UserGeoInfo,
} from '../types/studio';
import type { BcsNotificationItem, BcsScanResponse } from './bountyCharms';
import {
  buildRobloxJoinUri,
  mergeServersWithDatacentersAndPublic,
  normalizeAndRankDatacenters,
  RIVALS_PLACE_ID,
  type RawRobloxPublicServer,
  type RawRoValraDatacenter,
  type RawRoValraServer,
} from './serverTools';
import { base64ToUint8Array } from './externalAsset';

export interface HostRobloxStatus {
  detected: boolean;
  platform: string;
  robloxDir: string | null;
  robloxVersion?: string | null;
  versionDirs: string[];
  hasStorageDb: boolean;
  hasHttpCache: boolean;
  desktopApp?: boolean;
  proxyPort?: number;
  proxyBindIp?: string;
  proxyError?: string | null;
  hostsActive?: boolean;
}

export function formatProxyListenerSummary(
  status: Pick<HostRobloxStatus, 'proxyPort' | 'proxyBindIp' | 'proxyError'> | null,
  runningInTauri: boolean,
): { online: boolean; label: string; detail: string | null } {
  if (!runningInTauri) {
    return { online: false, label: 'Desktop Only', detail: null };
  }
  if (!status) {
    return { online: false, label: 'Starting Env Proxy...', detail: null };
  }
  if (status.proxyPort === 443) {
    const ip = status.proxyBindIp?.trim() || '127.0.0.1';
    return { online: true, label: `HTTPS ${ip}:443`, detail: null };
  }
  if (typeof status.proxyPort === 'number' && status.proxyPort > 0) {
    const ip = status.proxyBindIp?.trim() || '127.0.0.1';
    return { online: true, label: `Env Proxy ${ip}:${status.proxyPort}`, detail: null };
  }
  return {
    online: false,
    label: 'Proxy Offline',
    detail:
      status.proxyError?.trim() ||
      'Local Env Proxy could not bind a loopback port.',
  };
}

export interface ApplyClientPayload {
  manifest: RivalsProfileManifest;
  fflags: Record<string, string | number | boolean>;
  customFflags?: CustomFflagsConfig;
  skyboxFramesBase64: Array<{ filename: string; dataBase64: string }>;
  arenaTextureBase64: string;
  soundsBase64: Array<{ filename: string; dataBase64: string }>;
  extraFiles?: Array<{ filename: string; dataBase64: string }>;
  clearCache: boolean;
  patchPlatformContent: boolean;
}

export interface ApplyClientResult {
  patched: boolean;
  patchedVersionCount?: number;
  clearedEntries?: number;
  ddsFacesWritten?: number;
  cacertPatched?: number;
  hostsActive?: boolean;
  closedRoblox?: boolean;
  proxyRulesLoaded?: number;
  proxyPort?: number;
  proxyBindIp?: string;
  proxyError?: string | null;
  cachePatchedEntries?: number;
  cacheMatchedTargets?: number;
  cacheWaitingTargets?: number;
  evictedAudioEntries?: number;
  watcherActive?: boolean;
  shaderPacksPatched?: number;
  shaderEffect?: string;
  shaderError?: string | null;
  robloxDir?: string | null;
  robloxVersion?: string | null;
  error?: string;
  hint?: string;
}

export interface RestoreVanillaResult {
  restoredShaders: number;
  restoredCacheEntries: number;
  restoredDdsFaces: number;
  closedRoblox: boolean;
}

export interface CustomFflagsSyncResult {
  enabled: boolean;
  activeCount: number;
  proxyArmed: boolean;
  hostsActive?: boolean;
  cachePrimed: boolean;
}

export interface ServerSearchResponse {
  userGeo: UserGeoInfo | null;
  datacenters: RivalsDatacenter[];
  servers: RivalsServerInfo[];
}

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const CUSTOM_FFLAGS_STORAGE_KEY = 'flint_custom_fflags_v1';

function getTauri(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals : null;
}

export function isTauriDesktop(): boolean {
  return getTauri() !== null;
}

export async function scanHostRoblox(): Promise<HostRobloxStatus> {
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<HostRobloxStatus>('scan_roblox_host');
  }
  const resp = await fetch('/api/roblox-status');
  if (!resp.ok) {
    throw new Error(`Status check failed (${resp.status})`);
  }
  return (await resp.json()) as HostRobloxStatus;
}

export async function applyOverridesToRoblox(payload: ApplyClientPayload): Promise<ApplyClientResult> {
  if (payload.customFflags) {
    persistCustomFflagsToLocalStorage(payload.customFflags);
  }
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<ApplyClientResult>('apply_to_roblox', { payload });
  }
  const resp = await fetch('/api/apply-local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await resp.json()) as ApplyClientResult;
}

export async function restoreRobloxDefaults(): Promise<RestoreVanillaResult | null> {
  const tauri = getTauri();
  if (!tauri) return null;
  return tauri.invoke<RestoreVanillaResult>('restore_roblox_defaults');
}

export async function syncBackgroundSettings(settings: BackgroundServiceSettings): Promise<void> {
  const tauri = getTauri();
  if (tauri) {
    await tauri.invoke('set_background_settings', { settings });
  }
}

export async function loadDesktopProfilesStore(): Promise<string | null> {
  const tauri = getTauri();
  if (!tauri) return null;
  try {
    return await tauri.invoke<string | null>('load_profiles_store');
  } catch {
    return null;
  }
}

export async function saveDesktopProfilesStore(storeJson: string): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('save_profiles_store', { storeJson });
  } catch {
    // Ignore transient disk write failures
  }
}

export function persistCustomFflagsToLocalStorage(config: CustomFflagsConfig) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CUSTOM_FFLAGS_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage issues
  }
}

export function readCustomFflagsFromLocalStorage(): CustomFflagsConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CUSTOM_FFLAGS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CustomFflagsConfig>;
    if (typeof parsed !== 'object' || parsed === null) return null;
    return {
      enabled: Boolean(parsed.enabled) && Boolean(parsed.warningAccepted),
      warningAccepted: Boolean(parsed.warningAccepted),
      flags: parsed.flags && typeof parsed.flags === 'object' ? parsed.flags : {},
      disabledFlags:
        parsed.disabledFlags && typeof parsed.disabledFlags === 'object' ? parsed.disabledFlags : {},
    };
  } catch {
    return null;
  }
}

export async function flushAudioCacheResync(): Promise<ApplyClientResult | null> {
  const tauri = getTauri();
  if (!tauri) return null;
  return tauri.invoke<ApplyClientResult>('flush_audio_cache_resync');
}

export async function syncCustomFflags(
  config: CustomFflagsConfig,
  baseFflags?: Record<string, string | number | boolean>,
): Promise<CustomFflagsSyncResult | null> {
  persistCustomFflagsToLocalStorage(config);
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<CustomFflagsSyncResult>('sync_custom_fflags', {
      enabled: config.enabled && config.warningAccepted,
      flags: config.flags,
      baseFflags: baseFflags ?? null,
    });
  }
  return {
    enabled: config.enabled && config.warningAccepted,
    activeCount: Object.keys(config.flags).length,
    proxyArmed: false,
    hostsActive: false,
    cachePrimed: false,
  };
}

export async function scanBountyCreators(
  customUsernames: string[] = [],
  useLogin = false,
): Promise<BcsScanResponse> {
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<BcsScanResponse>('scan_bounty_creators', {
      customUsernames,
      useLogin,
    });
  }
  const resp = await fetch('/api/bcs/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customUsernames }),
  });
  if (!resp.ok) {
    throw new Error(`BCS scan failed (${resp.status})`);
  }
  return (await resp.json()) as BcsScanResponse;
}

export async function bcsQuickJoin(params: {
  jobId?: string | null;
  placeId?: string | null;
  userId?: number | null;
  closeExisting?: boolean;
}): Promise<{ launched: boolean; uri: string; message: string }> {
  const cleanJob = params.jobId?.trim() || undefined;
  const cleanPlace =
    params.placeId?.trim() && /^\d{1,15}$/.test(params.placeId.trim())
      ? params.placeId.trim()
      : RIVALS_PLACE_ID;
  const validUserId =
    typeof params.userId === 'number' && Number.isFinite(params.userId) && params.userId > 0
      ? Math.trunc(params.userId)
      : null;

  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<{ launched: boolean; uri: string; message: string }>('bcs_quick_join', {
      jobId: cleanJob ?? null,
      placeId: cleanPlace,
      userId: validUserId,
      closeExisting: params.closeExisting ?? true,
    });
  }

  if (!cleanJob) {
    const profileUrl = validUserId
      ? `https://www.roblox.com/users/${validUserId}/profile`
      : '';
    return {
      launched: false,
      uri: profileUrl,
      message: profileUrl
        ? 'Server ID is hidden by Roblox (no cookie login or creator joins restricted). Open their profile to click Join there if open.'
        : 'No specific server ID available — skipped launching so you aren’t dropped into a random server.',
    };
  }

  const uri = buildRobloxJoinUri({
    placeId: cleanPlace,
    jobId: cleanJob,
  });

  if (typeof document !== 'undefined') {
    const link = document.createElement('a');
    link.href = uri;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
  return {
    launched: true,
    uri,
    message: `Quick-joining exact RIVALS server ${cleanJob}...`,
  };
}

export async function triggerDesktopBcsToast(alert: BcsNotificationItem): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('show_bcs_windows_notification', { alert });
  } catch {
    // Fallback handled silently
  }
}

export async function updateDesktopBcsWatchConfig(params: {
  enabled: boolean;
  customUsernames: string[];
  mutedUsernames: string[];
}): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('update_bcs_watch_config', params);
  } catch {
    // Ignore
  }
}

export async function minimizeDesktopWindow(): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('window_minimize');
  } catch {
    // Ignore
  }
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const tauri = getTauri();
  if (!tauri) return false;
  try {
    return await tauri.invoke<boolean>('window_toggle_maximize');
  } catch {
    return false;
  }
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  const tauri = getTauri();
  if (!tauri) return false;
  try {
    return await tauri.invoke<boolean>('window_is_maximized');
  } catch {
    return false;
  }
}

export async function closeDesktopWindow(): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('window_close');
  } catch {
    // Ignore
  }
}

export async function startDesktopWindowDrag(): Promise<void> {
  const tauri = getTauri();
  if (!tauri) return;
  try {
    await tauri.invoke('window_start_dragging');
  } catch {
    // Ignore
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const tauri = getTauri();
  if (!tauri) return false;
  try {
    await tauri.invoke('open_external_url', { url });
    return true;
  } catch {
    return false;
  }
}

export async function searchRivalsServers(options?: {
  city?: string;
  country?: string;
}): Promise<ServerSearchResponse> {
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<ServerSearchResponse>('search_rivals_servers', {
      city: options?.city || null,
      country: options?.country || null,
    });
  }

  const hasStrictFilter = Boolean(options?.city?.trim() || options?.country?.trim());

  const [geoRes, dcRes, publicRes] = await Promise.all([
    fetch('/api/servers/geo').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch('/api/servers/datacenters').then((r) => (r.ok ? r.json() : [])).catch(() => []),
    fetch('/api/servers/public').then((r) => (r.ok ? r.json() : { data: [] })).catch(() => ({ data: [] })),
  ]);

  let userGeo: UserGeoInfo | null = null;
  if (geoRes) {
    if (typeof geoRes.lat === 'number' && typeof geoRes.lng === 'number' && Number.isFinite(geoRes.lat) && Number.isFinite(geoRes.lng)) {
      userGeo = {
        city: String(geoRes.city || ''),
        country: String(geoRes.country || ''),
        lat: geoRes.lat,
        lon: geoRes.lng,
      };
    } else if (typeof geoRes.loc === 'string' && geoRes.loc.includes(',')) {
      const [latStr, lonStr] = geoRes.loc.split(',');
      const lat = Number(latStr);
      const lon = Number(lonStr);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        userGeo = {
          city: String(geoRes.city || ''),
          country: String(geoRes.country || ''),
          lat,
          lon,
        };
      }
    }
  }

  const datacenters = normalizeAndRankDatacenters(
    Array.isArray(dcRes) ? (dcRes as RawRoValraDatacenter[]) : [],
    userGeo,
  );

  let queryParams: URLSearchParams;
  if (hasStrictFilter) {
    queryParams = new URLSearchParams({
      ...(options?.city ? { city: options.city } : {}),
      ...(options?.country ? { country: options.country } : {}),
    });
  } else {
    const nearestCountries = Array.from(
      new Set(
        datacenters
          .map((d) => d.country.trim().toUpperCase())
          .filter((c) => /^[A-Z]{2}$/.test(c)),
      ),
    ).slice(0, 6);
    const countriesList =
      nearestCountries.length > 0 ? nearestCountries : ['PL', 'DE', 'NL', 'GB', 'FR', 'US'];
    queryParams = new URLSearchParams({ countries: countriesList.join(',') });
  }

  const rovalraRes = await fetch(`/api/servers/rovalra?${queryParams.toString()}`)
    .then((r) => (r.ok ? r.json() : { servers: [] }))
    .catch(() => ({ servers: [] }));

  const rovalraServers: RawRoValraServer[] = Array.isArray(rovalraRes?.servers)
    ? rovalraRes.servers
    : [];
  const publicServers: RawRobloxPublicServer[] = Array.isArray(publicRes?.data)
    ? publicRes.data
    : [];

  const servers = mergeServersWithDatacentersAndPublic(
    rovalraServers,
    publicServers,
    datacenters,
    userGeo,
    { includeUnmatchedPublic: !hasStrictFilter },
  );

  return { userGeo, datacenters, servers };
}

export async function getRivalsMeta(): Promise<RivalsMetaInfo> {
  const tauri = getTauri();
  if (tauri) {
    try {
      return await tauri.invoke<RivalsMetaInfo>('get_rivals_meta');
    } catch {
      // Fallback below
    }
  }
  try {
    const resp = await fetch('/api/servers/rivals-meta');
    if (resp.ok) {
      return (await resp.json()) as RivalsMetaInfo;
    }
  } catch {
    // Fallback below
  }
  return {
    placeId: RIVALS_PLACE_ID,
    universeId: '6035872082',
    name: 'RIVALS',
    iconUrl: null,
    thumbnailUrl: null,
  };
}

export async function getRivalsSessionStatus(): Promise<ReservedServerInfo> {
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke<ReservedServerInfo>('get_rivals_session_status');
  }
  try {
    const resp = await fetch('/api/servers/reserved-last');
    if (resp.ok) {
      return (await resp.json()) as ReservedServerInfo;
    }
  } catch {
    // Ignore fallback failure
  }
  return {
    found: false,
    placeId: RIVALS_PLACE_ID,
    isReserved: false,
    sessionState: 'idle',
    message: 'Idle — launch ROBLOX RIVALS to track your active Public or Reserved server live.',
  };
}

export async function joinRivalsServer(params: {
  serverId?: string;
  accessCode?: string;
  closeExisting?: boolean;
}): Promise<{ launched: boolean; uri: string; message: string }> {
  const uri = buildRobloxJoinUri({
    placeId: RIVALS_PLACE_ID,
    jobId: params.serverId,
    accessCode: params.accessCode,
  });

  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke('join_rivals_server', {
      placeId: RIVALS_PLACE_ID,
      jobId: params.serverId || null,
      accessCode: params.accessCode || null,
      closeExisting: Boolean(params.closeExisting),
    });
  }

  if (typeof document !== 'undefined') {
    const link = document.createElement('a');
    link.href = uri;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
  return {
    launched: true,
    uri,
    message: `Opening Roblox RIVALS (${RIVALS_PLACE_ID}) via ${uri}`,
  };
}

export async function rejoinReservedServer(closeExisting = true): Promise<ReservedServerInfo & { launched?: boolean }> {
  const tauri = getTauri();
  if (tauri) {
    return tauri.invoke('rejoin_reserved_server', { closeExisting });
  }
  const resp = await fetch('/api/servers/reserved-last');
  if (!resp.ok) {
    return {
      found: false,
      placeId: RIVALS_PLACE_ID,
      isReserved: false,
      message: 'Could not read Roblox logs from web preview. Run Flint.exe on Windows or enter a reserved server access code.',
    };
  }
  const info = (await resp.json()) as ReservedServerInfo;
  if (info.found && (info.accessCode || info.jobId)) {
    const uri = buildRobloxJoinUri({
      placeId: info.placeId || RIVALS_PLACE_ID,
      accessCode: info.accessCode,
      jobId: info.accessCode ? undefined : info.jobId,
    });
    const link = document.createElement('a');
    link.href = uri;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    return { ...info, launched: true };
  }
  return { ...info, launched: false };
}

export interface FetchedExternalAsset {
  filename: string;
  mimeType: string;
  dataBase64: string;
  resolvedUrl: string;
  bytes: Uint8Array;
}

export async function fetchExternalAsset(input: string): Promise<FetchedExternalAsset> {
  const tauri = getTauri();
  if (tauri) {
    const raw = await tauri.invoke<Omit<FetchedExternalAsset, 'bytes'>>('fetch_external_asset', {
      input,
    });
    return { ...raw, bytes: base64ToUint8Array(raw.dataBase64) };
  }
  const resp = await fetch('/api/fetch-external-asset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  });
  const data = (await resp.json()) as Partial<Omit<FetchedExternalAsset, 'bytes'>> & { error?: string };
  if (!resp.ok || !data.dataBase64) {
    throw new Error(data.error || `Failed to import asset (${resp.status})`);
  }
  return {
    filename: data.filename || 'imported.bin',
    mimeType: data.mimeType || 'application/octet-stream',
    dataBase64: data.dataBase64,
    resolvedUrl: data.resolvedUrl || input.trim(),
    bytes: base64ToUint8Array(data.dataBase64),
  };
}

