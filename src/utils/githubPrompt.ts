export const FLINT_GITHUB_URL = 'https://github.com/vanishedpresence/Flint';
export const GITHUB_STAR_SCREENSHOT_URL = '/assets/aistudio/Zrzut_ekranu_2026-12-03_191149_4f19b10d.png';
export const GITHUB_PROMPT_STORAGE_KEY = 'flint_github_star_prompt_v1';
export const GITHUB_PROMPT_DWELL_MS = 12_000;
export const GITHUB_PROMPT_SNOOZE_MS = 48 * 60 * 60 * 1000; // 48 hours

export interface GithubPromptStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface GithubPromptState {
  dismissCount: number;
  lastShownAt: number;
  snoozedUntil: number;
  completed: boolean;
}

export const DEFAULT_GITHUB_PROMPT_STATE: GithubPromptState = {
  dismissCount: 0,
  lastShownAt: 0,
  snoozedUntil: 0,
  completed: false,
};

export function readGithubPromptState(
  storage?: GithubPromptStorageLike | null,
): GithubPromptState {
  const target =
    storage ??
    (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return { ...DEFAULT_GITHUB_PROMPT_STATE };
  try {
    const raw = target.getItem(GITHUB_PROMPT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GITHUB_PROMPT_STATE };
    const parsed = JSON.parse(raw) as Partial<GithubPromptState>;
    return {
      dismissCount:
        typeof parsed.dismissCount === 'number' && Number.isFinite(parsed.dismissCount)
          ? Math.max(0, Math.floor(parsed.dismissCount))
          : 0,
      lastShownAt:
        typeof parsed.lastShownAt === 'number' && Number.isFinite(parsed.lastShownAt)
          ? parsed.lastShownAt
          : 0,
      snoozedUntil:
        typeof parsed.snoozedUntil === 'number' && Number.isFinite(parsed.snoozedUntil)
          ? parsed.snoozedUntil
          : 0,
      completed: Boolean(parsed.completed),
    };
  } catch {
    return { ...DEFAULT_GITHUB_PROMPT_STATE };
  }
}

export function writeGithubPromptState(
  state: GithubPromptState,
  storage?: GithubPromptStorageLike | null,
): void {
  const target =
    storage ??
    (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return;
  try {
    target.setItem(GITHUB_PROMPT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Determines whether the non-blocking GitHub star prompt can appear after dwell + user interaction.
 * Prevents immediate on-load interruption and respects snooze cooldowns or user opt-out.
 */
export function shouldShowGithubStarPrompt(params: {
  state: GithubPromptState;
  nowMs: number;
  sessionElapsedMs: number;
  interactionsCount: number;
  randomSample?: number;
}): boolean {
  const {
    state,
    nowMs,
    sessionElapsedMs,
    interactionsCount,
    randomSample = 0.25,
  } = params;

  if (state.completed) return false;
  if (sessionElapsedMs < GITHUB_PROMPT_DWELL_MS) return false;
  if (interactionsCount < 1) return false;
  if (nowMs < state.snoozedUntil) return false;

  // First-time prompt shows cleanly once dwell + interaction criteria are met;
  // subsequent post-cooldown reminders trigger occasionally (~35% of eligible sessions).
  if (state.dismissCount > 0 && randomSample > 0.35) {
    return false;
  }

  return true;
}

export function snoozeGithubStarPrompt(
  state: GithubPromptState,
  nowMs: number,
  snoozeMs = GITHUB_PROMPT_SNOOZE_MS,
): GithubPromptState {
  return {
    dismissCount: state.dismissCount + 1,
    lastShownAt: nowMs,
    snoozedUntil: nowMs + Math.max(0, snoozeMs),
    completed: state.completed,
  };
}

export function completeGithubStarPrompt(
  state: GithubPromptState,
  nowMs: number,
): GithubPromptState {
  return {
    dismissCount: state.dismissCount,
    lastShownAt: nowMs,
    snoozedUntil: state.snoozedUntil,
    completed: true,
  };
}
