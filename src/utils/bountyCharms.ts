export const RIVALS_PLACE_ID_NUM = 17625359962;
export const RIVALS_UNIVERSE_ID_NUM = 6035872082;

export type BcsPresenceStatus = 'in_rivals' | 'in_other_game' | 'online' | 'offline';

export interface BountyCharmCreatorSeed {
  charmName: string;
  username: string;
  role: 'Content Creator' | 'Developer';
}

/**
 * Complete 38 Bounty Charms roster sourced from https://robloxrivals.fandom.com/wiki/Charms
 */
export const BOUNTY_CHARM_CREATORS: BountyCharmCreatorSeed[] = [
  { charmName: '8sty', username: '8sty', role: 'Content Creator' },
  { charmName: 'Applino', username: 'RealApplino', role: 'Content Creator' },
  { charmName: 'atorix', username: 'a2rix', role: 'Content Creator' },
  { charmName: 'Bandites', username: 'Bandites', role: 'Content Creator' },
  { charmName: 'Blizmid', username: 'Blizmid', role: 'Content Creator' },
  { charmName: 'BobbVX', username: 'BobbVX', role: 'Content Creator' },
  { charmName: 'Brian1KB', username: 'Brian1KB', role: 'Content Creator' },
  { charmName: 'CarbonMeister', username: 'CarbonMeister', role: 'Content Creator' },
  { charmName: 'Chex', username: 'chexworldwide', role: 'Content Creator' },
  { charmName: 'Cruz', username: 'ReallyCruz', role: 'Content Creator' },
  { charmName: 'D_reamz', username: 'D_reamz', role: 'Content Creator' },
  { charmName: 'Darktru', username: 'AtDarkTru', role: 'Content Creator' },
  { charmName: 'DV', username: 'DVwastaken', role: 'Content Creator' },
  { charmName: 'elixir', username: 'SniperDude9167', role: 'Content Creator' },
  { charmName: 'enriquebruv', username: 'enriquebruv', role: 'Content Creator' },
  { charmName: 'GreatGuyBoom', username: 'GreatGuyBoom', role: 'Content Creator' },
  { charmName: 'Hoopie', username: 'EHoopie', role: 'Content Creator' },
  { charmName: 'hoppy819', username: 'h0ppy819', role: 'Content Creator' },
  { charmName: 'KaiM', username: 'KaiMemory', role: 'Content Creator' },
  { charmName: 'Karful', username: 'Karfulol', role: 'Content Creator' },
  { charmName: 'Kashy', username: 'kashycod', role: 'Content Creator' },
  { charmName: 'Kaye', username: 'swaglord_KAYE', role: 'Content Creator' },
  { charmName: 'Khayri', username: 'Khxyri', role: 'Content Creator' },
  { charmName: 'Milo', username: 'YT_MiloBlox', role: 'Content Creator' },
  { charmName: 'MiniBloxia', username: 'SubToMiniBloxia', role: 'Content Creator' },
  { charmName: 'Mixedify', username: 'mixedify', role: 'Content Creator' },
  { charmName: 'Mud', username: 'DunkinMud', role: 'Content Creator' },
  { charmName: 'nekoanims', username: 'nekoanims', role: 'Developer' },
  { charmName: 'Nosniy', username: 'Nosniy', role: 'Developer' },
  { charmName: 'oPixel', username: 'PixelCat5', role: 'Content Creator' },
  { charmName: 'philhood', username: 'philhood', role: 'Content Creator' },
  { charmName: 'SenseiWarrior', username: 'SenseiWarrior', role: 'Developer' },
  { charmName: 'ShadowTrojan', username: 'ShadowTrojan', role: 'Developer' },
  { charmName: 'SharkTactics', username: 'SharkTactics', role: 'Content Creator' },
  { charmName: 'Stefan', username: 'StefanBloxxxxx', role: 'Content Creator' },
  { charmName: 'TanqR', username: 'TanqR', role: 'Content Creator' },
  { charmName: 'viecti', username: 'viecti', role: 'Content Creator' },
  { charmName: 'WE1RD', username: 'its_WE1RD', role: 'Content Creator' },
];

export interface BcsCreatorState {
  charmName: string;
  username: string;
  role: 'Content Creator' | 'Developer' | 'Custom';
  userId: number | null;
  displayName: string;
  avatarUrl: string | null;
  status: BcsPresenceStatus;
  statusLabel: string;
  gameName: string | null;
  placeId: string | null;
  jobId: string | null;
  joinable: boolean;
  lastUpdatedAt: string;
}

export interface BcsNotificationItem {
  id: string;
  charmName: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  userId: number | null;
  placeId?: string | null;
  jobId: string | null;
  joinable: boolean;
  detectedAt: string;
  read: boolean;
  isTest?: boolean;
}

export interface BcsScanResponse {
  creators: BcsCreatorState[];
  checkedAt: string;
  counts: {
    inRivals: number;
    inOtherGame: number;
    online: number;
    offline: number;
  };
  error?: string | null;
}

export interface RawRobloxPresence {
  userPresenceType?: number | null;
  lastLocation?: string | null;
  placeId?: number | string | null;
  rootPlaceId?: number | string | null;
  gameId?: string | null;
  universeId?: number | string | null;
  userId?: number | null;
}

export interface ClassifiedPresence {
  status: BcsPresenceStatus;
  statusLabel: string;
  gameName: string | null;
  placeId: string | null;
  jobId: string | null;
  joinable: boolean;
}

export function normalizeRobloxHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '');
}

export function isValidRobloxUsername(raw: string): boolean {
  const clean = normalizeRobloxHandle(raw);
  return /^[A-Za-z0-9_]{3,20}$/.test(clean);
}

export function classifyRobloxPresence(raw: RawRobloxPresence | null | undefined): ClassifiedPresence {
  if (!raw) {
    return {
      status: 'offline',
      statusLabel: 'Offline',
      gameName: null,
      placeId: null,
      jobId: null,
      joinable: false,
    };
  }

  const pType = Number(raw.userPresenceType ?? 0);
  const placeIdNum = Number(raw.placeId ?? 0);
  const rootPlaceNum = Number(raw.rootPlaceId ?? 0);
  const universeNum = Number(raw.universeId ?? 0);
  const rawJobId = typeof raw.gameId === 'string' && raw.gameId.trim().length > 0 ? raw.gameId.trim() : null;
  const lastLocation =
    typeof raw.lastLocation === 'string' && raw.lastLocation.trim().length > 0
      ? raw.lastLocation.trim()
      : null;

  if (pType === 2) {
    const isRivals =
      placeIdNum === RIVALS_PLACE_ID_NUM ||
      rootPlaceNum === RIVALS_PLACE_ID_NUM ||
      universeNum === RIVALS_UNIVERSE_ID_NUM;

    if (isRivals) {
      return {
        status: 'in_rivals',
        statusLabel: 'In Game (RIVALS)',
        gameName: 'RIVALS',
        placeId: placeIdNum > 0 ? String(placeIdNum) : String(RIVALS_PLACE_ID_NUM),
        jobId: rawJobId,
        joinable: Boolean(rawJobId),
      };
    }

    const otherPlace = placeIdNum > 0 ? String(placeIdNum) : rootPlaceNum > 0 ? String(rootPlaceNum) : null;
    return {
      status: 'in_other_game',
      statusLabel: 'In other game',
      gameName: lastLocation && lastLocation !== 'Website' ? lastLocation : null,
      placeId: otherPlace,
      jobId: rawJobId,
      joinable: false,
    };
  }

  if (pType === 1 || pType === 3) {
    return {
      status: 'online',
      statusLabel: pType === 3 ? 'Online (Studio)' : 'Online',
      gameName: null,
      placeId: null,
      jobId: null,
      joinable: false,
    };
  }

  return {
    status: 'offline',
    statusLabel: 'Offline',
    gameName: null,
    placeId: null,
    jobId: null,
    joinable: false,
  };
}

const STATUS_PRIORITY: Record<BcsPresenceStatus, number> = {
  in_rivals: 0,
  in_other_game: 1,
  online: 2,
  offline: 3,
};

export function sortBcsCreators(list: BcsCreatorState[]): BcsCreatorState[] {
  return [...list].sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status];
    const pb = STATUS_PRIORITY[b.status];
    if (pa !== pb) return pa - pb;
    if (a.status === 'in_rivals' && a.joinable !== b.joinable) {
      return a.joinable ? -1 : 1;
    }
    return a.charmName.localeCompare(b.charmName, undefined, { sensitivity: 'base' });
  });
}

export function detectNewBcsAlerts(
  prevStatuses: Record<string, BcsPresenceStatus>,
  nextCreators: BcsCreatorState[],
  mutedUsernames: Set<string>,
  nowIso = new Date().toISOString(),
): BcsNotificationItem[] {
  const alerts: BcsNotificationItem[] = [];
  for (const creator of nextCreators) {
    const key = creator.username.toLowerCase();
    if (mutedUsernames.has(key)) continue;
    const prev = prevStatuses[key];
    if (creator.status === 'in_rivals' && prev !== 'in_rivals') {
      alerts.push({
        id: `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        charmName: creator.charmName,
        username: creator.username,
        displayName: creator.displayName || creator.username,
        avatarUrl: creator.avatarUrl,
        userId: creator.userId,
        placeId: creator.placeId,
        jobId: creator.jobId,
        joinable: creator.joinable,
        detectedAt: nowIso,
        read: false,
      });
    }
  }
  return alerts;
}
