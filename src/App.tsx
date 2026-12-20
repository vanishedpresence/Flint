import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertTriangle,
  CloudMoon,
  Copy,
  Cpu,
  Crosshair,
  Globe,
  Grid2x2,
  Layers,
  Minus,
  Rocket,
  RotateCw,
  Square,
  Star,
  Volume2,
  X,
} from 'lucide-react';
import type {
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  CustomSoundPreset,
  FlintProfilesStore,
  ReservedServerInfo,
  SkyboxConfig,
  SoundSlotConfig,
  StudioTab,
} from './types/studio';
import { INITIAL_ARENA_TEXTURES, normalizeToRivalsRaw } from './utils/rivalsColorShift';
import { loadImageToNativeRGBA } from './utils/canvasHelpers';
import { loadBuiltinPresetAudio } from './utils/wavEncoder';
import {
  addProfileToStore,
  captureProfileData,
  createDefaultProfileData,
  createInitialProfilesStore,
  deleteProfileFromStore,
  getActiveProfile,
  hydrateProfileData,
  importProfileIntoStore,
  readProfilesStoreFromStorage,
  renameProfileInStore,
  sanitizeProfileFilename,
  serializeProfileForExport,
  switchActiveProfileInStore,
  upsertProfileSnapshot,
  validateProfilesStore,
  writeProfilesStoreToStorage,
  type HydratedStudioState,
} from './utils/profiles';
import {
  applyOverridesToRoblox,
  bcsQuickJoin,
  closeDesktopWindow,
  getRivalsSessionStatus,
  isDesktopWindowMaximized,
  isTauriDesktop,
  joinRivalsServer,
  loadDesktopProfilesStore,
  minimizeDesktopWindow,
  openExternalUrl,
  readCustomFflagsFromLocalStorage,
  rejoinReservedServer,
  saveDesktopProfilesStore,
  scanBountyCreators,
  scanHostRoblox,
  startDesktopWindowDrag,
  syncBackgroundSettings,
  syncCustomFflags,
  toggleMaximizeDesktopWindow,
  triggerDesktopBcsToast,
  updateDesktopBcsWatchConfig,
} from './utils/desktopBridge';
import { buildDeployPayload } from './utils/deployPayload';
import {
  BOUNTY_CHARM_CREATORS,
  detectNewBcsAlerts,
  sortBcsCreators,
  type BcsCreatorState,
  type BcsNotificationItem,
  type BcsPresenceStatus,
} from './utils/bountyCharms';
import {
  completeGithubStarPrompt,
  FLINT_GITHUB_URL,
  GITHUB_PROMPT_DWELL_MS,
  readGithubPromptState,
  shouldShowGithubStarPrompt,
  snoozeGithubStarPrompt,
  writeGithubPromptState,
} from './utils/githubPrompt';
import { SkyboxEditor } from './components/SkyboxEditor';
import { TextureEditor } from './components/TextureEditor';
import { SoundEditor } from './components/SoundEditor';
import { ServersTab } from './components/ServersTab';
import { BcsTab } from './components/BcsTab';
import { ClientEngine } from './components/ClientEngine';
import { DeployModal } from './components/DeployModal';
import { ProfilesModal } from './components/ProfilesModal';
import { GithubStarPrompt } from './components/GithubStarPrompt';

const NAV_ITEMS: Array<{
  id: StudioTab;
  label: string;
  icon: ComponentType<{ className?: string }>;
}> = [
  { id: 'skybox', label: 'Skybox', icon: CloudMoon },
  { id: 'texture', label: 'Textures', icon: Grid2x2 },
  { id: 'sound', label: 'SFX', icon: Volume2 },
  { id: 'servers', label: 'Servers', icon: Globe },
  { id: 'bcs', label: 'BCS', icon: Crosshair },
  { id: 'engine', label: 'Engine', icon: Cpu },
];

const BCS_PREFS_STORAGE_KEY = 'flint_bcs_prefs_v1';

interface BcsPrefs {
  monitorEnabled: boolean;
  closeExistingOnQuickJoin: boolean;
  mutedUsernames: string[];
  customUsernames: string[];
}

function loadBcsPrefs(): BcsPrefs {
  const defaults: BcsPrefs = {
    monitorEnabled: true,
    closeExistingOnQuickJoin: true,
    mutedUsernames: [],
    customUsernames: [],
  };
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(BCS_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<BcsPrefs>;
    return {
      monitorEnabled: parsed.monitorEnabled !== false,
      closeExistingOnQuickJoin: parsed.closeExistingOnQuickJoin !== false,
      mutedUsernames: Array.isArray(parsed.mutedUsernames)
        ? parsed.mutedUsernames.filter((u): u is string => typeof u === 'string')
        : [],
      customUsernames: Array.isArray(parsed.customUsernames)
        ? parsed.customUsernames.filter((u): u is string => typeof u === 'string')
        : [],
    };
  } catch {
    return defaults;
  }
}

function buildInitialBcsCreators(customUsernames: string[]): BcsCreatorState[] {
  const nowIso = new Date().toISOString();
  const base: BcsCreatorState[] = BOUNTY_CHARM_CREATORS.map((seed) => ({
    charmName: seed.charmName,
    username: seed.username,
    role: seed.role,
    userId: null,
    displayName: seed.username,
    avatarUrl: null,
    status: 'offline',
    statusLabel: 'Offline',
    gameName: null,
    placeId: null,
    jobId: null,
    joinable: false,
    lastUpdatedAt: nowIso,
  }));
  const seen = new Set(base.map((c) => c.username.toLowerCase()));
  for (const handle of customUsernames) {
    const clean = handle.trim().replace(/^@+/, '');
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    base.push({
      charmName: clean,
      username: clean,
      role: 'Custom',
      userId: null,
      displayName: clean,
      avatarUrl: null,
      status: 'offline',
      statusLabel: 'Offline',
      gameName: null,
      placeId: null,
      jobId: null,
      joinable: false,
      lastUpdatedAt: nowIso,
    });
  }
  return sortBcsCreators(base);
}

interface BootState {
  store: FlintProfilesStore;
  hydrated: HydratedStudioState;
}

function buildInitialBootState(): BootState {
  const stored = readProfilesStoreFromStorage();
  if (stored) {
    const active = getActiveProfile(stored);
    return {
      store: stored,
      hydrated: hydrateProfileData(active.data, INITIAL_ARENA_TEXTURES),
    };
  }
  const initialStore = createInitialProfilesStore();
  const savedCustomFflags = readCustomFflagsFromLocalStorage();
  if (savedCustomFflags) {
    initialStore.profiles[0] = {
      ...initialStore.profiles[0],
      data: {
        ...initialStore.profiles[0].data,
        customFflags: savedCustomFflags,
      },
    };
  }
  const active = getActiveProfile(initialStore);
  return {
    store: initialStore,
    hydrated: hydrateProfileData(active.data, INITIAL_ARENA_TEXTURES),
  };
}

export default function App() {
  const [bootState] = useState<BootState>(() => buildInitialBootState());
  const [initialBcsPrefs] = useState<BcsPrefs>(() => loadBcsPrefs());
  const [profilesStore, setProfilesStore] = useState<FlintProfilesStore>(() => bootState.store);
  const [activeTab, setActiveTab] = useState<StudioTab>('skybox');
  const [skybox, setSkybox] = useState<SkyboxConfig>(() => bootState.hydrated.skybox);
  const [textures, setTextures] = useState<ArenaTextureItem[]>(() => bootState.hydrated.textures);
  const [activeTextureId, setActiveTextureId] = useState<string>(
    () => bootState.hydrated.activeTextureId,
  );
  const [sounds, setSounds] = useState<SoundSlotConfig[]>(() => bootState.hydrated.sounds);
  const [customSoundPresets, setCustomSoundPresets] = useState<CustomSoundPreset[]>(
    () => bootState.hydrated.customSoundPresets,
  );
  const [sessionStatus, setSessionStatus] = useState<ReservedServerInfo | null>(null);
  const [fflags, setFflags] = useState<Record<string, string | number | boolean>>(
    () => bootState.hydrated.fflags,
  );
  const [customFflags, setCustomFflags] = useState<CustomFflagsConfig>(
    () => bootState.hydrated.customFflags,
  );
  const [backgroundService, setBackgroundService] = useState<BackgroundServiceSettings>(
    () => bootState.hydrated.backgroundService,
  );
  const [removeArms, setRemoveArms] = useState<boolean>(() => bootState.hydrated.removeArms);
  const [robloxVersion, setRobloxVersion] = useState<string | null>(null);
  const [fov, setFov] = useState<number>(() => bootState.hydrated.fov);
  const [deployOpen, setDeployOpen] = useState<boolean>(false);
  const [profilesOpen, setProfilesOpen] = useState<boolean>(false);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(
    () => getActiveProfile(bootState.store).updatedAt,
  );
  const [rejoinFeedback, setRejoinFeedback] = useState<{ text: string; askCode?: boolean } | null>(null);
  const [manualAccessCode, setManualAccessCode] = useState('');
  const [rejoining, setRejoining] = useState(false);
  const [windowMaximized, setWindowMaximized] = useState(false);

  // BCS State & Background Monitor
  const [bcsCreators, setBcsCreators] = useState<BcsCreatorState[]>(() =>
    buildInitialBcsCreators(initialBcsPrefs.customUsernames),
  );
  const [bcsScanning, setBcsScanning] = useState(false);
  const [bcsLastCheckedAt, setBcsLastCheckedAt] = useState<string | null>(null);
  const [bcsScanError, setBcsScanError] = useState<string | null>(null);
  const [bcsMonitorEnabled, setBcsMonitorEnabled] = useState(initialBcsPrefs.monitorEnabled);
  const [bcsCloseExisting, setBcsCloseExisting] = useState(initialBcsPrefs.closeExistingOnQuickJoin);
  const [bcsMutedUsernames, setBcsMutedUsernames] = useState<string[]>(initialBcsPrefs.mutedUsernames);
  const [bcsCustomUsernames, setBcsCustomUsernames] = useState<string[]>(initialBcsPrefs.customUsernames);
  const [bcsAlerts, setBcsAlerts] = useState<BcsNotificationItem[]>([]);
  const [devWarningDismissed, setDevWarningDismissed] = useState(false);
  const [githubPromptOpen, setGithubPromptOpen] = useState(false);
  const githubPromptStateRef = useRef(readGithubPromptState());
  const sessionStartRef = useRef(Date.now());
  const interactionCountRef = useRef(0);
  const promptedThisSessionRef = useRef(false);

  const inDesktopApp = isTauriDesktop();
  const builtinTexturesRef = useRef<ArenaTextureItem[]>(INITIAL_ARENA_TEXTURES);
  const profilesStoreRef = useRef<FlintProfilesStore>(profilesStore);
  profilesStoreRef.current = profilesStore;
  const didMountAutoSaveRef = useRef(false);
  const prevBcsStatusesRef = useRef<Record<string, BcsPresenceStatus>>({});
  const didInitialBcsScanRef = useRef(false);
  const bcsMutedRef = useRef<string[]>(bcsMutedUsernames);
  bcsMutedRef.current = bcsMutedUsernames;
  const bcsCustomRef = useRef<string[]>(bcsCustomUsernames);
  bcsCustomRef.current = bcsCustomUsernames;
  const bcsScanningRef = useRef(false);

  const latestSnapshotRef = useRef({
    skybox,
    activeTextureId,
    textures,
    sounds,
    customSoundPresets,
    fflags,
    customFflags,
    backgroundService,
    removeArms,
    fov,
  });
  latestSnapshotRef.current = {
    skybox,
    activeTextureId,
    textures,
    sounds,
    customSoundPresets,
    fflags,
    customFflags,
    backgroundService,
    removeArms,
    fov,
  };

  const didAutoApplyOnLaunchRef = useRef(false);

  useEffect(() => {
    const maybeEvaluatePrompt = () => {
      if (promptedThisSessionRef.current) return;
      const nowMs = Date.now();
      const eligible = shouldShowGithubStarPrompt({
        state: githubPromptStateRef.current,
        nowMs,
        sessionElapsedMs: nowMs - sessionStartRef.current,
        interactionsCount: interactionCountRef.current,
      });
      if (eligible) {
        promptedThisSessionRef.current = true;
        setGithubPromptOpen(true);
      }
    };

    const recordInteraction = () => {
      interactionCountRef.current += 1;
      maybeEvaluatePrompt();
    };

    window.addEventListener('pointerdown', recordInteraction, { passive: true });
    window.addEventListener('keydown', recordInteraction, { passive: true });
    const timer = window.setInterval(maybeEvaluatePrompt, Math.min(3000, GITHUB_PROMPT_DWELL_MS));
    return () => {
      window.removeEventListener('pointerdown', recordInteraction);
      window.removeEventListener('keydown', recordInteraction);
      window.clearInterval(timer);
    };
  }, []);

  const handleSnoozeGithubPrompt = useCallback(() => {
    const next = snoozeGithubStarPrompt(githubPromptStateRef.current, Date.now());
    githubPromptStateRef.current = next;
    writeGithubPromptState(next);
    setGithubPromptOpen(false);
  }, []);

  const handleCompleteGithubPrompt = useCallback(() => {
    const next = completeGithubStarPrompt(githubPromptStateRef.current, Date.now());
    githubPromptStateRef.current = next;
    writeGithubPromptState(next);
    setGithubPromptOpen(false);
  }, []);

  const hydrateBuiltinSoundSamples = useCallback((slotList: SoundSlotConfig[]): Promise<void> => {
    const jobs: Promise<void>[] = [];
    for (const slot of slotList) {
      if (
        slot.enabled &&
        (slot.presetId === 'osu-hitsound' || slot.presetId === 'minecraft-hitsound') &&
        !slot.customSamples &&
        !slot.customName
      ) {
        const job = loadBuiltinPresetAudio(slot.presetId)
          .then((decoded) => {
            if (!decoded) return;
            const patchSlot = (entry: SoundSlotConfig): SoundSlotConfig =>
              entry.id === slot.id &&
              entry.presetId === slot.presetId &&
              !entry.customName &&
              !entry.customSamples
                ? { ...entry, customSamples: decoded.samples, sampleRate: decoded.sampleRate }
                : entry;
            latestSnapshotRef.current = {
              ...latestSnapshotRef.current,
              sounds: latestSnapshotRef.current.sounds.map(patchSlot),
            };
            setSounds((cur) => cur.map(patchSlot));
          })
          .catch(() => {});
        jobs.push(job);
      }
    }
    return Promise.all(jobs).then(() => {});
  }, []);

  const applyHydratedState = useCallback(
    (hydrated: HydratedStudioState) => {
      latestSnapshotRef.current = {
        skybox: hydrated.skybox,
        activeTextureId: hydrated.activeTextureId,
        textures: hydrated.textures,
        sounds: hydrated.sounds,
        customSoundPresets: hydrated.customSoundPresets,
        fflags: hydrated.fflags,
        customFflags: hydrated.customFflags,
        backgroundService: hydrated.backgroundService,
        removeArms: hydrated.removeArms,
        fov: hydrated.fov,
      };
      setSkybox(hydrated.skybox);
      setTextures(hydrated.textures);
      setActiveTextureId(hydrated.activeTextureId);
      setSounds(hydrated.sounds);
      setCustomSoundPresets(hydrated.customSoundPresets);
      setFflags(hydrated.fflags);
      setCustomFflags(hydrated.customFflags);
      setBackgroundService(hydrated.backgroundService);
      setRemoveArms(hydrated.removeArms);
      setFov(hydrated.fov);
      syncBackgroundSettings(hydrated.backgroundService).catch(() => {});
      return hydrateBuiltinSoundSamples(hydrated.sounds);
    },
    [hydrateBuiltinSoundSamples],
  );

  const persistStoreNow = useCallback((nextStore: FlintProfilesStore, timestamp: string) => {
    profilesStoreRef.current = nextStore;
    setProfilesStore(nextStore);
    setLastSavedAt(timestamp);
    writeProfilesStoreToStorage(nextStore);
    saveDesktopProfilesStore(JSON.stringify(nextStore)).catch(() => {});
  }, []);

  const flushAutoSave = useCallback(() => {
    const nowIso = new Date().toISOString();
    const snapshot = captureProfileData(latestSnapshotRef.current);
    const cur = profilesStoreRef.current;
    const nextStore = upsertProfileSnapshot(cur, cur.activeProfileId, snapshot, nowIso);
    profilesStoreRef.current = nextStore;
    writeProfilesStoreToStorage(nextStore);
    saveDesktopProfilesStore(JSON.stringify(nextStore)).catch(() => {});
    return { nextStore, nowIso };
  }, []);

  useEffect(() => {
    let active = true;

    scanHostRoblox()
      .then((status) => {
        if (active && status.robloxVersion) {
          setRobloxVersion(status.robloxVersion);
        }
      })
      .catch(() => {});

    const imagePromises = INITIAL_ARENA_TEXTURES.map((item) => {
      if (item.sourceType !== 'builtin-image' || !item.imageUrl) {
        return Promise.resolve();
      }
      return loadImageToNativeRGBA(item.imageUrl)
        .then(({ width, height, pixels }) => {
          if (!active) return;
          const raw = normalizeToRivalsRaw(pixels);
          builtinTexturesRef.current = builtinTexturesRef.current.map((t) =>
            t.id === item.id ? { ...t, width, height, rawPixels: raw } : t,
          );
          const patchBuiltin = (t: ArenaTextureItem): ArenaTextureItem =>
            t.id === item.id ? { ...t, width, height, rawPixels: raw } : t;
          latestSnapshotRef.current = {
            ...latestSnapshotRef.current,
            textures: latestSnapshotRef.current.textures.map(patchBuiltin),
          };
          setTextures((prev) => prev.map(patchBuiltin));
        })
        .catch(() => {});
    });

    const initialSoundsPromise = hydrateBuiltinSoundSamples(bootState.hydrated.sounds);

    const diskProfilePromise =
      inDesktopApp && !readProfilesStoreFromStorage()
        ? loadDesktopProfilesStore()
            .then(async (raw) => {
              if (!active || !raw) return;
              const parsed = validateProfilesStore(JSON.parse(raw));
              if (!parsed) return;
              const activeProf = getActiveProfile(parsed);
              const hydrated = hydrateProfileData(activeProf.data, builtinTexturesRef.current);
              profilesStoreRef.current = parsed;
              setProfilesStore(parsed);
              setLastSavedAt(activeProf.updatedAt);
              writeProfilesStoreToStorage(parsed);
              await applyHydratedState(hydrated);
            })
            .catch(() => {})
        : Promise.resolve();

    Promise.all([...imagePromises, initialSoundsPromise, diskProfilePromise])
      .then(async () => {
        if (!active || !inDesktopApp || didAutoApplyOnLaunchRef.current) return;
        didAutoApplyOnLaunchRef.current = true;
        const snap = latestSnapshotRef.current;
        const activeTex =
          snap.textures.find((t) => t.id === snap.activeTextureId) ?? snap.textures[0];
        if (!activeTex) return;
        const payload = buildDeployPayload({
          skybox: snap.skybox,
          activeTexture: activeTex,
          sounds: snap.sounds,
          fflags: snap.fflags,
          customFflags: snap.customFflags,
          backgroundService: snap.backgroundService,
          removeArms: snap.removeArms,
        });
        const res = await applyOverridesToRoblox(payload).catch(() => null);
        if (active && res?.robloxVersion) {
          setRobloxVersion(res.robloxVersion);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [applyHydratedState, bootState.hydrated.sounds, hydrateBuiltinSoundSamples, inDesktopApp]);

  // Auto-save active profile shortly after any configuration edit
  useEffect(() => {
    if (!didMountAutoSaveRef.current) {
      didMountAutoSaveRef.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      const { nextStore, nowIso } = flushAutoSave();
      setProfilesStore(nextStore);
      setLastSavedAt(nowIso);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    skybox,
    activeTextureId,
    textures,
    sounds,
    customSoundPresets,
    fflags,
    customFflags,
    backgroundService,
    removeArms,
    fov,
    flushAutoSave,
  ]);

  // Synchronous auto-save before closing tab/window or hiding to desktop tray
  useEffect(() => {
    const handleFlush = () => {
      flushAutoSave();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushAutoSave();
      }
    };
    window.addEventListener('beforeunload', handleFlush);
    window.addEventListener('pagehide', handleFlush);
    window.addEventListener('flint:autosave', handleFlush);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      flushAutoSave();
      window.removeEventListener('beforeunload', handleFlush);
      window.removeEventListener('pagehide', handleFlush);
      window.removeEventListener('flint:autosave', handleFlush);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [flushAutoSave]);

  useEffect(() => {
    syncCustomFflags(customFflags, fflags).catch(() => {});
  }, [customFflags, fflags]);

  useEffect(() => {
    let active = true;
    const pollSession = () => {
      getRivalsSessionStatus()
        .then((info) => {
          if (active) setSessionStatus(info);
        })
        .catch(() => {});
    };
    pollSession();
    const timer = window.setInterval(pollSession, 3500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  // Persist BCS watchlist settings & push to Rust background engine
  useEffect(() => {
    try {
      window.localStorage.setItem(
        BCS_PREFS_STORAGE_KEY,
        JSON.stringify({
          monitorEnabled: bcsMonitorEnabled,
          closeExistingOnQuickJoin: bcsCloseExisting,
          mutedUsernames: bcsMutedUsernames,
          customUsernames: bcsCustomUsernames,
        }),
      );
    } catch {
      // Ignore storage failures
    }
    updateDesktopBcsWatchConfig({
      enabled: bcsMonitorEnabled,
      customUsernames: bcsCustomUsernames,
      mutedUsernames: bcsMutedUsernames,
    }).catch(() => {});
  }, [bcsMonitorEnabled, bcsCloseExisting, bcsMutedUsernames, bcsCustomUsernames]);

  // Listen for native window maximize state and Rust-triggered background BCS alerts
  useEffect(() => {
    isDesktopWindowMaximized().then(setWindowMaximized).catch(() => {});
    const onResize = () => {
      isDesktopWindowMaximized().then(setWindowMaximized).catch(() => {});
    };
    const onNativeBcsAlert = (e: Event) => {
      const detail = (e as CustomEvent<BcsNotificationItem>).detail;
      if (!detail) return;
      setBcsAlerts((prev) => [detail, ...prev].slice(0, 40));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('flint:bcs-alert', onNativeBcsAlert);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('flint:bcs-alert', onNativeBcsAlert);
    };
  }, []);

  const runBcsScan = useCallback(async (overrideCustom?: string[]) => {
    if (bcsScanningRef.current) return;
    bcsScanningRef.current = true;
    setBcsScanning(true);
    try {
      const res = await scanBountyCreators(overrideCustom ?? bcsCustomRef.current);
      const sorted = sortBcsCreators(res.creators);
      setBcsCreators(sorted);
      setBcsLastCheckedAt(res.checkedAt);
      setBcsScanError(res.error ?? null);

      const nextStatuses: Record<string, BcsPresenceStatus> = {};
      for (const c of sorted) {
        nextStatuses[c.username.toLowerCase()] = c.status;
      }

      if (didInitialBcsScanRef.current) {
        const mutedSet = new Set(bcsMutedRef.current.map((u) => u.toLowerCase()));
        const newAlerts = detectNewBcsAlerts(
          prevBcsStatusesRef.current,
          sorted,
          mutedSet,
          res.checkedAt,
        );
        if (newAlerts.length > 0) {
          setBcsAlerts((prev) => [...newAlerts, ...prev].slice(0, 40));
          triggerDesktopBcsToast(newAlerts[0]).catch(() => {});
        }
      } else {
        didInitialBcsScanRef.current = true;
      }

      prevBcsStatusesRef.current = nextStatuses;
    } catch {
      setBcsScanError('Could not reach Roblox presence APIs right now.');
    } finally {
      bcsScanningRef.current = false;
      setBcsScanning(false);
    }
  }, []);

  useEffect(() => {
    runBcsScan();
    if (!bcsMonitorEnabled) return;
    const timer = window.setInterval(() => {
      runBcsScan();
    }, 25_000);
    return () => window.clearInterval(timer);
  }, [bcsMonitorEnabled, runBcsScan]);

  const activeProfile = useMemo(() => getActiveProfile(profilesStore), [profilesStore]);

  const bcsInRivalsCount = useMemo(
    () => bcsCreators.filter((c) => c.status === 'in_rivals').length,
    [bcsCreators],
  );

  const handleToggleMuteCreator = (username: string) => {
    const key = username.toLowerCase();
    setBcsMutedUsernames((prev) =>
      prev.some((u) => u.toLowerCase() === key)
        ? prev.filter((u) => u.toLowerCase() !== key)
        : [...prev, username],
    );
  };

  const handleAddCustomBcsUser = (username: string) => {
    const next = [...bcsCustomUsernames, username];
    setBcsCustomUsernames(next);
    runBcsScan(next);
  };

  const handleRemoveCustomBcsUser = (username: string) => {
    const key = username.toLowerCase();
    const next = bcsCustomUsernames.filter((u) => u.toLowerCase() !== key);
    setBcsCustomUsernames(next);
    setBcsCreators((prev) => prev.filter((c) => !(c.role === 'Custom' && c.username.toLowerCase() === key)));
  };

  const handleBcsQuickJoin = async (target: {
    username: string;
    charmName: string;
    jobId: string | null;
    joinable: boolean;
  }) => {
    const res = await bcsQuickJoin({
      jobId: target.joinable ? target.jobId : null,
      closeExisting: bcsCloseExisting,
    });
    setRejoinFeedback({
      text: target.joinable && target.jobId
        ? `Quick Joining ${target.charmName} (@${target.username}) in RIVALS... ${res.message}`
        : `${target.charmName} (@${target.username}) has joins restricted — launching ROBLOX RIVALS. ${res.message}`,
    });
  };

  const handleTriggerTestBcsNotification = () => {
    const candidate =
      bcsCreators.find((c) => c.status === 'in_rivals') ??
      bcsCreators.find((c) => c.username.toLowerCase() === 'tanqr') ??
      bcsCreators[0];
    const testAlert: BcsNotificationItem = {
      id: `test-${Date.now()}`,
      charmName: candidate?.charmName || 'TanqR',
      username: candidate?.username || 'TanqR',
      displayName: candidate?.displayName || 'TanqR',
      avatarUrl: candidate?.avatarUrl ?? null,
      userId: candidate?.userId ?? null,
      jobId: candidate?.jobId ?? null,
      joinable: Boolean(candidate?.joinable && candidate?.jobId),
      detectedAt: new Date().toISOString(),
      read: false,
      isTest: true,
    };
    setBcsAlerts((prev) => [testAlert, ...prev].slice(0, 40));
    triggerDesktopBcsToast(testAlert).catch(() => {});
  };

  const handleHeaderDragMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, a, select, textarea, [data-no-drag="true"]')) {
      return;
    }
    startDesktopWindowDrag();
  };

  const handleToggleMaximizeWindow = async () => {
    if (inDesktopApp) {
      const nextMax = await toggleMaximizeDesktopWindow();
      setWindowMaximized(nextMax);
    } else {
      setWindowMaximized((v) => !v);
    }
  };

  const handleMinimizeWindow = () => {
    if (inDesktopApp) {
      minimizeDesktopWindow();
    }
  };

  const handleCloseWindow = () => {
    flushAutoSave();
    if (inDesktopApp) {
      closeDesktopWindow();
    }
  };

  const activeTexture = useMemo(
    () => textures.find((t) => t.id === activeTextureId) ?? textures[0],
    [textures, activeTextureId],
  );

  const handleUpdateSkybox = (patch: Partial<SkyboxConfig>) => {
    setSkybox((prev) => ({ ...prev, ...patch }));
  };

  const handleSelectSkyPreset = (preset: SkyboxConfig) => {
    setSkybox({ ...preset });
  };

  const handleUpdateTextureFilter = (id: string, filterMode: 'nearest' | 'linear') => {
    setTextures((prev) =>
      prev.map((item) => (item.id === id ? { ...item, filterMode } : item)),
    );
  };

  const handleAddUploadedTexture = (item: ArenaTextureItem) => {
    setTextures((prev) => {
      const noneItem = prev.find((t) => t.id === 'none');
      const rest = prev.filter((t) => t.id !== 'none');
      return noneItem ? [noneItem, item, ...rest] : [item, ...rest];
    });
    setActiveTextureId(item.id);
  };

  const handleRenameTexture = (id: string, nextName: string) => {
    const clean = nextName.trim();
    if (!clean) return;
    setTextures((prev) =>
      prev.map((item) =>
        item.id === id && item.sourceType === 'uploaded' ? { ...item, name: clean } : item,
      ),
    );
  };

  const handleDeleteTexture = (id: string) => {
    setTextures((prev) => prev.filter((item) => !(item.id === id && item.sourceType === 'uploaded')));
    if (activeTextureId === id) {
      setActiveTextureId('none');
    }
  };

  const handleAddCustomSoundPreset = (preset: CustomSoundPreset) => {
    setCustomSoundPresets((prev) => [preset, ...prev]);
  };

  const handleRenameCustomSoundPreset = (id: string, nextName: string) => {
    const clean = nextName.trim();
    if (!clean) return;
    const oldName = customSoundPresets.find((p) => p.id === id)?.name;
    setCustomSoundPresets((prev) =>
      prev.map((p) => (p.id === id ? { ...p, name: clean } : p)),
    );
    if (oldName) {
      setSounds((prev) =>
        prev.map((s) => (s.customName === oldName ? { ...s, customName: clean } : s)),
      );
    }
  };

  const handleDeleteCustomSoundPreset = (id: string) => {
    const target = customSoundPresets.find((p) => p.id === id);
    setCustomSoundPresets((prev) => prev.filter((p) => p.id !== id));
    if (target) {
      setSounds((prev) =>
        prev.map((s) =>
          s.customName === target.name
            ? {
                ...s,
                enabled: false,
                presetId: 'none',
                customName: undefined,
                customSamples: undefined,
              }
            : s,
        ),
      );
    }
  };

  const handleUpdateSound = (id: SoundSlotConfig['id'], patch: Partial<SoundSlotConfig>) => {
    setSounds((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        const next = { ...s, ...patch };
        if (
          next.enabled &&
          (next.presetId === 'osu-hitsound' || next.presetId === 'minecraft-hitsound') &&
          !next.customSamples &&
          !patch.customSamples
        ) {
          loadBuiltinPresetAudio(next.presetId)
            .then((decoded) => {
              if (!decoded) return;
              setSounds((cur) =>
                cur.map((entry) =>
                  entry.id === id && entry.presetId === next.presetId && !entry.customName
                    ? { ...entry, customSamples: decoded.samples, sampleRate: decoded.sampleRate }
                    : entry,
                ),
              );
            })
            .catch(() => {});
        }
        return next;
      }),
    );
  };

  const handleUpdateFflag = (key: string, value: string | number | boolean) => {
    setFflags((prev) => ({ ...prev, [key]: value }));
  };

  const handleUpdateBackgroundService = (patch: Partial<BackgroundServiceSettings>) => {
    setBackgroundService((prev) => {
      const next = { ...prev, ...patch };
      syncBackgroundSettings(next).catch(() => {});
      return next;
    });
  };

  const handleRejoinReserved = async () => {
    setRejoining(true);
    try {
      const res = await rejoinReservedServer(true);
      if (res.found && res.launched) {
        setRejoinFeedback({ text: res.message });
      } else {
        setRejoinFeedback({ text: res.message, askCode: true });
      }
    } catch {
      setRejoinFeedback({
        text: 'Could not read active reserved server session. Enter a reserved access code below to rejoin RIVALS.',
        askCode: true,
      });
    } finally {
      setRejoining(false);
    }
  };

  const handleJoinManualReserved = async () => {
    const code = manualAccessCode.trim();
    if (!code) return;
    try {
      const res = await joinRivalsServer({ accessCode: code, closeExisting: true });
      setRejoinFeedback({ text: res.message });
      setManualAccessCode('');
    } catch {
      setRejoinFeedback({ text: 'Invalid reserved access code format.', askCode: true });
    }
  };

  const handleSaveCurrentProfile = () => {
    const { nextStore, nowIso } = flushAutoSave();
    setProfilesStore(nextStore);
    setLastSavedAt(nowIso);
  };

  const handleSelectProfile = (nextId: string) => {
    const nowIso = new Date().toISOString();
    const currentSnapshot = captureProfileData(latestSnapshotRef.current);
    const { store: nextStore, target } = switchActiveProfileInStore(
      profilesStoreRef.current,
      currentSnapshot,
      nextId,
      nowIso,
    );
    persistStoreNow(nextStore, nowIso);
    applyHydratedState(hydrateProfileData(target.data, builtinTexturesRef.current));
  };

  const handleAddProfile = (name: string, copyCurrent: boolean) => {
    const nowIso = new Date().toISOString();
    const currentSnapshot = captureProfileData(latestSnapshotRef.current);
    const savedStore = upsertProfileSnapshot(
      profilesStoreRef.current,
      profilesStoreRef.current.activeProfileId,
      currentSnapshot,
      nowIso,
    );
    const sourceData = copyCurrent ? currentSnapshot : createDefaultProfileData();
    const { store: nextStore, profile } = addProfileToStore(savedStore, name, sourceData, nowIso);
    persistStoreNow(nextStore, nowIso);
    applyHydratedState(hydrateProfileData(profile.data, builtinTexturesRef.current));
  };

  const handleRenameProfile = (id: string, nextName: string) => {
    const nowIso = new Date().toISOString();
    const nextStore = renameProfileInStore(profilesStoreRef.current, id, nextName, nowIso);
    persistStoreNow(nextStore, nowIso);
  };

  const handleDeleteProfile = (id: string) => {
    const nowIso = new Date().toISOString();
    const wasActive = profilesStoreRef.current.activeProfileId === id;
    const nextStore = deleteProfileFromStore(profilesStoreRef.current, id);
    persistStoreNow(nextStore, nowIso);
    if (wasActive) {
      const nextActive = getActiveProfile(nextStore);
      applyHydratedState(hydrateProfileData(nextActive.data, builtinTexturesRef.current));
    }
  };

  const handleExportProfile = (id: string) => {
    const { nextStore } = flushAutoSave();
    const target = nextStore.profiles.find((p) => p.id === id) ?? getActiveProfile(nextStore);
    const json = serializeProfileForExport(target);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sanitizeProfileFilename(target.name);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportProfileJson = (rawJson: string): { ok: boolean; message: string } => {
    try {
      const nowIso = new Date().toISOString();
      const currentSnapshot = captureProfileData(latestSnapshotRef.current);
      const savedStore = upsertProfileSnapshot(
        profilesStoreRef.current,
        profilesStoreRef.current.activeProfileId,
        currentSnapshot,
        nowIso,
      );
      const { store: nextStore, profile } = importProfileIntoStore(savedStore, rawJson, nowIso);
      persistStoreNow(nextStore, nowIso);
      applyHydratedState(hydrateProfileData(profile.data, builtinTexturesRef.current));
      return {
        ok: true,
        message: `Imported and activated profile "${profile.name}".`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to import profile JSON.',
      };
    }
  };

  return (
    <div className="min-h-screen h-screen overflow-hidden bg-[var(--fl-surface)] text-[var(--fl-text)] flex flex-col">
      {/* Custom Frameless Desktop Titlebar */}
      <header
        data-tauri-drag-region
        onMouseDown={handleHeaderDragMouseDown}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement;
          if (!target.closest('button, input, a')) {
            handleToggleMaximizeWindow();
          }
        }}
        className="h-12 shrink-0 bg-[var(--fl-chrome)] border-b border-[var(--fl-rim)] pl-4 pr-1.5 flex items-center justify-between gap-3 select-none"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <img
              src="/assets/flint-logo.png"
              alt="Flint logo"
              data-testid="flint-header-logo"
              className="h-5 w-5 object-contain select-none pointer-events-none"
            />
            <h1 className="text-[14px] font-semibold tracking-tight text-[var(--fl-text)]">
              Flint
            </h1>
            <span className="text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
            <img
              src="/assets/rivals-mark.png"
              alt="RIVALS mark"
              data-testid="rivals-header-logo"
              className="h-4 w-auto object-contain select-none pointer-events-none opacity-90"
            />
          </div>
          {robloxVersion && (
            <>
              <span className="hidden sm:inline text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
              <span className="hidden sm:inline-block text-[11px] font-mono text-[var(--fl-muted)] truncate">
                {robloxVersion}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            aria-label={`Manage profiles (${activeProfile.name})`}
            onClick={() => setProfilesOpen(true)}
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 h-8 fl-btn-ghost text-xs whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Layers className="w-3.5 h-3.5 text-[var(--fl-muted)] shrink-0" />
            <span className="max-w-[120px] truncate text-[var(--fl-text)]">{activeProfile.name}</span>
          </button>

          <button
            type="button"
            disabled={rejoining}
            onClick={handleRejoinReserved}
            className="hidden lg:inline-flex items-center gap-1.5 px-2.5 h-8 fl-btn-secondary disabled:opacity-50 text-xs whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RotateCw className={`w-3.5 h-3.5 text-[var(--fl-muted)] ${rejoining ? 'animate-spin' : ''}`} />
            Rejoin Reserved
          </button>

          <button
            type="button"
            onClick={() => setDeployOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 h-8 fl-btn-primary text-xs whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Rocket className="w-3.5 h-3.5" />
            {inDesktopApp ? 'Apply to Roblox' : 'Apply / Build .exe'}
          </button>

          <span className="h-4 w-px bg-[var(--fl-rim)] mx-1" aria-hidden="true" />

          {/* Custom Window Chrome Controls */}
          <div
            data-testid="custom-window-controls"
            data-no-drag="true"
            className="flex items-center gap-0.5"
          >
            <button
              type="button"
              aria-label="Minimize window"
              data-testid="window-minimize-btn"
              onClick={handleMinimizeWindow}
              className="w-8 h-8 rounded-md flex items-center justify-center text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              aria-label={windowMaximized ? 'Restore window' : 'Maximize window'}
              data-testid="window-maximize-btn"
              onClick={handleToggleMaximizeWindow}
              className="w-8 h-8 rounded-md flex items-center justify-center text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-white/[0.06] transition-colors cursor-pointer"
            >
              {windowMaximized ? (
                <Copy className="w-3 h-3" />
              ) : (
                <Square className="w-3 h-3" />
              )}
            </button>
            <button
              type="button"
              aria-label="Close window"
              data-testid="window-close-btn"
              onClick={handleCloseWindow}
              className="w-8 h-8 rounded-md flex items-center justify-center text-[var(--fl-muted)] hover:text-white hover:bg-[#c42b1c] transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {!devWarningDismissed && (
        <div
          role="status"
          data-testid="dev-warning-banner"
          className="shrink-0 bg-[#141724] border-b border-[var(--fl-rim)] px-4 py-1.5 flex items-center justify-between gap-3 text-[11px] text-[var(--fl-text-secondary)]"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 text-[#e6b450] shrink-0" />
            <span className="truncate">
              <strong className="font-medium text-[var(--fl-text)]">Beta build</strong>
              {' · '}
              Active development — download Flint.exe from GitHub Releases or Actions to apply Roblox overrides locally.
            </span>
          </div>
          <button
            type="button"
            aria-label="Dismiss development warning"
            onClick={() => setDevWarningDismissed(true)}
            className="p-0.5 rounded hover:bg-white/[0.06] text-[var(--fl-muted)] hover:text-[var(--fl-text)] transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {rejoinFeedback && (
        <div className="shrink-0 bg-[#141724] border-b border-[var(--fl-rim)] px-4 py-2 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-[var(--fl-text)]">{rejoinFeedback.text}</span>
          <div className="flex items-center gap-2">
            {rejoinFeedback.askCode && (
              <>
                <input
                  type="text"
                  value={manualAccessCode}
                  onChange={(e) => setManualAccessCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleJoinManualReserved();
                  }}
                  placeholder="Reserved accessCode"
                  className="w-48 fl-input px-2.5 py-1 text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={handleJoinManualReserved}
                  className="px-2.5 py-1 fl-btn-primary text-xs cursor-pointer"
                >
                  Join Code
                </button>
              </>
            )}
            <button
              type="button"
              aria-label="Dismiss reserved server notice"
              onClick={() => setRejoinFeedback(null)}
              className="p-1 rounded hover:bg-white/[0.06] text-[var(--fl-muted)] hover:text-[var(--fl-text)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Workspace with Fleasion-inspired Labeled Desktop Sidebar */}
      <div className="flex-1 flex min-h-0">
        <aside
          aria-label="Primary Flint navigation"
          className="w-14 md:w-[196px] shrink-0 bg-[var(--fl-chrome)] border-r border-[var(--fl-rim)] flex flex-col justify-between py-3 px-2 md:px-2.5 gap-3"
        >
          <div className="flex flex-col gap-3 min-h-0">
            <div className="hidden md:block px-2.5 pt-0.5 text-[11px] font-medium text-[var(--fl-muted)]">
              Workspace
            </div>
            <nav
              role="tablist"
              aria-label="Flint Sections"
              aria-orientation="vertical"
              className="flex flex-col gap-1 w-full"
            >
              {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
                const selected = activeTab === id;
                return (
                  <button
                    key={id}
                    role="tab"
                    type="button"
                    aria-selected={selected}
                    aria-label={label}
                    title={label}
                    onClick={() => setActiveTab(id)}
                    className={`group relative w-full h-9 px-0 md:px-2.5 rounded-lg flex items-center justify-center md:justify-between gap-2.5 text-[13px] transition-colors cursor-pointer border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fl-accent)]/60 ${
                      selected
                        ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)] font-medium'
                        : 'border-transparent text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)] hover:bg-white/[0.04]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="hidden md:inline truncate">{label}</span>
                    </span>
                    {id === 'bcs' && bcsInRivalsCount > 0 && (
                      <span
                        className="hidden md:inline font-mono tabular-nums text-[11px] text-[#5ce0a0]"
                        aria-label={`${bcsInRivalsCount} creators in RIVALS`}
                      >
                        {bcsInRivalsCount}
                      </span>
                    )}
                    <span className="md:hidden pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity absolute left-12 top-1/2 -translate-y-1/2 z-40 whitespace-nowrap rounded-md bg-[#1c1f2c] border border-[var(--fl-rim-strong)] px-2.5 py-1 text-xs font-medium text-[var(--fl-text)] shadow-xl">
                      {label}
                    </span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="pt-2.5 border-t border-[var(--fl-rim)] flex flex-col gap-1">
            <button
              type="button"
              onClick={() => setProfilesOpen(true)}
              aria-label={`Profiles (${activeProfile.name})`}
              title={`Profiles · ${activeProfile.name}`}
              className="group relative w-full h-9 px-0 md:px-2.5 rounded-lg flex items-center justify-center md:justify-start gap-2.5 text-[13px] text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)] hover:bg-white/[0.04] transition-colors cursor-pointer"
            >
              <Layers className="w-4 h-4 shrink-0 text-[var(--fl-muted)]" />
              <span className="hidden md:inline truncate">Profiles</span>
            </button>
            <a
              href={FLINT_GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Star Flint on GitHub"
              title="Star Flint on GitHub"
              onClick={(e) => {
                if (inDesktopApp) {
                  e.preventDefault();
                  void openExternalUrl(FLINT_GITHUB_URL);
                }
              }}
              className="group relative w-full h-9 px-0 md:px-2.5 rounded-lg flex items-center justify-center md:justify-start gap-2.5 text-[13px] text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)] hover:bg-white/[0.04] transition-colors"
            >
              <Star className="w-4 h-4 shrink-0 text-[var(--fl-muted)]" />
              <span className="hidden md:inline truncate">GitHub</span>
            </a>
          </div>
        </aside>

        <main className="flex-1 min-w-0 px-4 md:px-6 py-5 overflow-y-auto bg-[var(--fl-surface)]">
          <div className="max-w-[1380px] mx-auto">
            {activeTab === 'skybox' && (
              <SkyboxEditor
                skybox={skybox}
                activeTexture={activeTexture}
                fov={fov}
                onFovChange={setFov}
                onSelectPreset={handleSelectSkyPreset}
                onUpdateSkybox={handleUpdateSkybox}
              />
            )}

            {activeTab === 'texture' && (
              <TextureEditor
                skybox={skybox}
                textures={textures}
                activeTexture={activeTexture}
                fov={fov}
                onFovChange={setFov}
                onSelectTexture={setActiveTextureId}
                onUpdateFilter={handleUpdateTextureFilter}
                onAddUploadedTexture={handleAddUploadedTexture}
                onRenameTexture={handleRenameTexture}
                onDeleteTexture={handleDeleteTexture}
              />
            )}

            {activeTab === 'sound' && (
              <SoundEditor
                sounds={sounds}
                customPresets={customSoundPresets}
                onUpdateSound={handleUpdateSound}
                onAddCustomPreset={handleAddCustomSoundPreset}
                onRenameCustomPreset={handleRenameCustomSoundPreset}
                onDeleteCustomPreset={handleDeleteCustomSoundPreset}
              />
            )}

            {activeTab === 'servers' && (
              <ServersTab
                sessionStatus={sessionStatus}
                onRejoinReserved={handleRejoinReserved}
                rejoiningReserved={rejoining}
              />
            )}

            {activeTab === 'bcs' && (
              <BcsTab
                creators={bcsCreators}
                scanning={bcsScanning}
                lastCheckedAt={bcsLastCheckedAt}
                scanError={bcsScanError}
                monitorEnabled={bcsMonitorEnabled}
                onToggleMonitor={setBcsMonitorEnabled}
                closeExistingOnQuickJoin={bcsCloseExisting}
                onToggleCloseExisting={setBcsCloseExisting}
                mutedUsernames={bcsMutedUsernames}
                onToggleMuteCreator={handleToggleMuteCreator}
                customUsernames={bcsCustomUsernames}
                onAddCustomUsername={handleAddCustomBcsUser}
                onRemoveCustomUsername={handleRemoveCustomBcsUser}
                alerts={bcsAlerts}
                onClearAlerts={() => setBcsAlerts([])}
                onRefreshNow={() => runBcsScan()}
                onTriggerTestNotification={handleTriggerTestBcsNotification}
                onQuickJoin={handleBcsQuickJoin}
              />
            )}

            {activeTab === 'engine' && (
              <ClientEngine
                skybox={skybox}
                activeTexture={activeTexture}
                sounds={sounds}
                fflags={fflags}
                customFflags={customFflags}
                backgroundService={backgroundService}
                removeArms={removeArms}
                onUpdateBackgroundService={handleUpdateBackgroundService}
                onUpdateFflag={handleUpdateFflag}
                onUpdateCustomFflags={setCustomFflags}
                onUpdateSound={handleUpdateSound}
                onToggleRemoveArms={setRemoveArms}
              />
            )}
          </div>
        </main>
      </div>

      <DeployModal
        open={deployOpen}
        onClose={() => setDeployOpen(false)}
        skybox={skybox}
        activeTexture={activeTexture}
        sounds={sounds}
        fflags={fflags}
        customFflags={customFflags}
        backgroundService={backgroundService}
        removeArms={removeArms}
      />

      <ProfilesModal
        open={profilesOpen}
        onClose={() => setProfilesOpen(false)}
        profiles={profilesStore.profiles}
        activeProfileId={profilesStore.activeProfileId}
        lastSavedAt={lastSavedAt}
        onSelectProfile={handleSelectProfile}
        onSaveCurrentProfile={handleSaveCurrentProfile}
        onAddProfile={handleAddProfile}
        onRenameProfile={handleRenameProfile}
        onDeleteProfile={handleDeleteProfile}
        onExportProfile={handleExportProfile}
        onImportProfileJson={handleImportProfileJson}
      />

      <GithubStarPrompt
        open={githubPromptOpen}
        onStarred={handleCompleteGithubPrompt}
        onSnooze={handleSnoozeGithubPrompt}
        onAlreadyStarred={handleCompleteGithubPrompt}
      />
    </div>
  );
}
