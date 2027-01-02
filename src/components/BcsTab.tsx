import { useMemo, useState } from 'react';
import {
  Bell,
  BellOff,
  BellRing,
  Crosshair,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  BcsCreatorState,
  BcsNotificationItem,
  BcsPresenceStatus,
} from '../utils/bountyCharms';
import { isValidRobloxUsername, normalizeRobloxHandle } from '../utils/bountyCharms';

interface BcsTabProps {
  creators: BcsCreatorState[];
  scanning: boolean;
  lastCheckedAt: string | null;
  scanError: string | null;
  monitorEnabled: boolean;
  onToggleMonitor: (enabled: boolean) => void;
  closeExistingOnQuickJoin: boolean;
  onToggleCloseExisting: (val: boolean) => void;
  mutedUsernames: string[];
  onToggleMuteCreator: (username: string) => void;
  customUsernames: string[];
  onAddCustomUsername: (username: string) => void;
  onRemoveCustomUsername: (username: string) => void;
  alerts: BcsNotificationItem[];
  onClearAlerts: () => void;
  onRefreshNow: () => void;
  onTriggerTestNotification: () => void;
  onQuickJoin: (target: {
    username: string;
    charmName: string;
    userId: number | null;
    placeId?: string | null;
    jobId: string | null;
    joinable: boolean;
  }) => Promise<void> | void;
}

type StatusFilter = 'all' | BcsPresenceStatus;

function formatClockTime(iso: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function BcsTab({
  creators,
  scanning,
  lastCheckedAt,
  scanError,
  monitorEnabled,
  onToggleMonitor,
  closeExistingOnQuickJoin,
  onToggleCloseExisting,
  mutedUsernames,
  onToggleMuteCreator,
  customUsernames,
  onAddCustomUsername,
  onRemoveCustomUsername,
  alerts,
  onClearAlerts,
  onRefreshNow,
  onTriggerTestNotification,
  onQuickJoin,
}: BcsTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [customInput, setCustomInput] = useState('');
  const [customInputError, setCustomInputError] = useState<string | null>(null);
  const [joiningKey, setJoiningKey] = useState<string | null>(null);

  const mutedSet = useMemo(
    () => new Set(mutedUsernames.map((u) => u.toLowerCase())),
    [mutedUsernames],
  );
  const customSet = useMemo(
    () => new Set(customUsernames.map((u) => u.toLowerCase())),
    [customUsernames],
  );

  const counts = useMemo(() => {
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
    return { inRivals, inOtherGame, online, offline, total: creators.length };
  }, [creators]);

  const filteredCreators = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@+/, '');
    return creators.filter((c) => {
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      if (!q) return true;
      return (
        c.charmName.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        c.displayName.toLowerCase().includes(q)
      );
    });
  }, [creators, searchQuery, statusFilter]);

  const handleAddCustom = () => {
    const clean = normalizeRobloxHandle(customInput);
    if (!isValidRobloxUsername(clean)) {
      setCustomInputError('Enter a valid Roblox handle (3–20 letters, numbers, or _).');
      return;
    }
    if (creators.some((c) => c.username.toLowerCase() === clean.toLowerCase())) {
      setCustomInputError(`@${clean} is already on the BCS tracker.`);
      return;
    }
    setCustomInputError(null);
    setCustomInput('');
    onAddCustomUsername(clean);
  };

  const handleQuickJoinRow = async (c: BcsCreatorState) => {
    setJoiningKey(c.username.toLowerCase());
    try {
      await onQuickJoin({
        username: c.username,
        charmName: c.charmName,
        userId: c.userId,
        placeId: c.placeId,
        jobId: c.jobId,
        joinable: c.joinable,
      });
    } finally {
      setJoiningKey(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header + Summary Strip */}
      <section aria-labelledby="bcs-heading" className="fl-panel p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Crosshair className="w-4 h-4 text-[var(--fl-accent)] shrink-0" />
              <h2 id="bcs-heading" className="text-base font-semibold text-[var(--fl-text)]">
                Bounty Charm Snipe
              </h2>
              <span className="text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
              <span className="text-xs font-mono tabular-nums text-[var(--fl-muted)]">
                {counts.total} tracked
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="bcs-test-notification-btn"
              onClick={onTriggerTestNotification}
              className="inline-flex items-center gap-1.5 px-3 py-2 fl-btn-secondary text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <BellRing className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              Test Notification
            </button>

            <button
              type="button"
              disabled={scanning}
              data-testid="bcs-refresh-btn"
              onClick={onRefreshNow}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 fl-btn-primary disabled:opacity-50 text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              {scanning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              Refresh
            </button>
          </div>
        </div>

        {/* Clean Unboxed Status Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[var(--fl-rim)] border-y border-[var(--fl-rim)] py-3">
          <div className="px-3 first:pl-0">
            <div className="text-[11px] text-[var(--fl-muted)]">In Game (RIVALS)</div>
            <div className="text-xl font-mono font-semibold text-[#5ce0a0] tabular-nums mt-0.5">
              {counts.inRivals}
            </div>
          </div>
          <div className="px-3 pt-2 sm:pt-0">
            <div className="text-[11px] text-[var(--fl-muted)]">In other game</div>
            <div className="text-xl font-mono font-semibold text-[#e6b450] tabular-nums mt-0.5">
              {counts.inOtherGame}
            </div>
          </div>
          <div className="px-3 pt-2 sm:pt-0">
            <div className="text-[11px] text-[var(--fl-muted)]">Online</div>
            <div className="text-xl font-mono font-semibold text-[var(--fl-text)] tabular-nums mt-0.5">
              {counts.online}
            </div>
          </div>
          <div className="px-3 pt-2 sm:pt-0">
            <div className="text-[11px] text-[var(--fl-muted)]">Offline</div>
            <div className="text-xl font-mono font-semibold text-[var(--fl-muted)] tabular-nums mt-0.5">
              {counts.offline}
            </div>
          </div>
        </div>

        {/* Monitor Options Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--fl-text-secondary)]">
          <div className="flex flex-wrap items-center gap-5">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={monitorEnabled}
                onChange={(e) => onToggleMonitor(e.target.checked)}
              />
              <span>Notify me when a creator joins RIVALS</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={closeExistingOnQuickJoin}
                onChange={(e) => onToggleCloseExisting(e.target.checked)}
              />
              <span>Leave current Roblox before Quick Join</span>
            </label>
          </div>
          <span className="font-mono text-[11px] text-[var(--fl-muted)]">
            Last scan: {formatClockTime(lastCheckedAt)}
          </span>
        </div>

        {scanError && (
          <div className="text-xs text-[#e6b450] pt-2 border-t border-[var(--fl-rim)]">
            {scanError}
          </div>
        )}
      </section>

      {/* Notification History */}
      <section aria-labelledby="bcs-alerts-heading" className="fl-panel p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BellRing className="w-4 h-4 text-[var(--fl-muted)]" />
            <h3 id="bcs-alerts-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Notification Center
            </h3>
            <span className="text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
            <span className="font-mono text-[11px] tabular-nums text-[var(--fl-muted)]">
              {alerts.length} alert{alerts.length === 1 ? '' : 's'}
            </span>
          </div>
          {alerts.length > 0 && (
            <button
              type="button"
              onClick={onClearAlerts}
              className="px-2.5 py-1 fl-btn-secondary text-xs cursor-pointer"
            >
              Clear Alerts
            </button>
          )}
        </div>

        {alerts.length === 0 ? (
          <p className="text-xs text-[var(--fl-muted)] py-1">
            No one has joined yet.
          </p>
        ) : (
          <div className="divide-y divide-[var(--fl-rim)] border-t border-[var(--fl-rim)] max-h-56 overflow-y-auto">
            {alerts.map((al) => (
              <div
                key={al.id}
                className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] overflow-hidden shrink-0 flex items-center justify-center">
                    {al.avatarUrl ? (
                      <img src={al.avatarUrl} alt={`@${al.username}`} className="w-full h-full object-cover" />
                    ) : (
                      <span className="font-mono text-[11px] text-[var(--fl-muted)]">
                        {al.charmName.slice(0, 2).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-[var(--fl-text)] truncate">{al.charmName}</span>
                      <span className="font-mono text-[var(--fl-muted)] truncate">@{al.username}</span>
                      {al.isTest && (
                        <span className="text-[10px] font-mono text-[var(--fl-muted)]">· TEST</span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--fl-muted)]">
                      {formatClockTime(al.detectedAt)} ·{' '}
                      {al.joinable && al.jobId
                        ? `Server ${al.jobId.slice(0, 10)}...`
                        : 'Server ID hidden by Roblox'}
                    </div>
                  </div>
                </div>

                {al.joinable && al.jobId ? (
                  <button
                    type="button"
                    onClick={() =>
                      onQuickJoin({
                        username: al.username,
                        charmName: al.charmName,
                        userId: al.userId,
                        placeId: al.placeId ?? null,
                        jobId: al.jobId,
                        joinable: al.joinable,
                      })
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1d3f33] hover:bg-[#234d3e] border border-[#3aa67e]/40 text-xs font-medium text-[#7feab7] cursor-pointer shrink-0"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    Quick Join
                  </button>
                ) : (
                  <a
                    href={
                      al.userId
                        ? `https://www.roblox.com/users/${al.userId}/profile`
                        : `https://www.roblox.com/search/users?keyword=${encodeURIComponent(al.username)}`
                    }
                    target="_blank"
                    rel="noreferrer"
                    title="Server is hidden. Open the profile to join."
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg fl-btn-secondary text-xs font-medium shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                    Open Profile
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Creator Directory */}
      <section aria-labelledby="bcs-roster-heading" className="fl-panel overflow-hidden">
        <div className="p-4 border-b border-[var(--fl-rim)] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="bcs-roster-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Creators Roster
            </h3>

            <div className="flex flex-wrap items-center gap-1 text-xs bg-[var(--fl-well)] border border-[var(--fl-rim)] p-1 rounded-lg">
              {(
                [
                  { id: 'all', label: `All (${counts.total})` },
                  { id: 'in_rivals', label: `In Game (${counts.inRivals})` },
                  { id: 'in_other_game', label: `Other (${counts.inOtherGame})` },
                  { id: 'online', label: `Online (${counts.online})` },
                  { id: 'offline', label: `Offline (${counts.offline})` },
                ] as const
              ).map((tab) => {
                const active = statusFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusFilter(tab.id)}
                    className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-[var(--fl-accent-soft)] text-[var(--fl-accent)] font-medium'
                        : 'text-[var(--fl-muted)] hover:text-[var(--fl-text)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
            <div className="md:col-span-7 relative">
              <Search className="w-3.5 h-3.5 text-[var(--fl-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                aria-label="Filter creators by charm name or @username"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by charm or @username..."
                className="w-full fl-input pl-8 pr-3 py-2 text-xs"
              />
            </div>

            <div className="md:col-span-5 flex items-center gap-2">
              <input
                type="text"
                aria-label="Add custom Roblox username to monitor"
                value={customInput}
                onChange={(e) => setCustomInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddCustom();
                }}
                placeholder="Add custom @username..."
                className="flex-1 min-w-0 fl-input px-3 py-2 text-xs"
              />
              <button
                type="button"
                onClick={handleAddCustom}
                className="inline-flex items-center gap-1 px-3 py-2 fl-btn-secondary text-xs cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                Add
              </button>
            </div>
          </div>

          {customInputError && (
            <p className="text-xs text-[#e6b450]">{customInputError}</p>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--fl-well)] border-b border-[var(--fl-rim)] text-[var(--fl-muted)] font-medium">
                <th className="py-2.5 px-4">Creator / Charm</th>
                <th className="py-2.5 px-4">Username</th>
                <th className="py-2.5 px-4">Role</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fl-rim)]">
              {filteredCreators.map((c) => {
                const key = c.username.toLowerCase();
                const isMuted = mutedSet.has(key);
                const isCustom = customSet.has(key);
                const isJoining = joiningKey === key;

                return (
                  <tr key={key} data-testid={`bcs-row-${c.username}`} className="hover:bg-white/[0.025] transition-colors">
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] overflow-hidden shrink-0 flex items-center justify-center">
                          {c.avatarUrl ? (
                            <img
                              src={c.avatarUrl}
                              alt={`@${c.username}`}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <span className="font-mono text-[11px] text-[var(--fl-muted)]">
                              {c.charmName.slice(0, 2).toUpperCase()}
                            </span>
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--fl-text)] truncate">{c.charmName}</div>
                          {c.displayName && c.displayName.toLowerCase() !== c.username.toLowerCase() && (
                            <div className="text-[11px] text-[var(--fl-muted)] truncate">{c.displayName}</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[var(--fl-text-secondary)]">
                      <a
                        href={
                          c.userId
                            ? `https://www.roblox.com/users/${c.userId}/profile`
                            : `https://www.roblox.com/search/users?keyword=${encodeURIComponent(c.username)}`
                        }
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 hover:text-[var(--fl-accent)] transition-colors"
                      >
                        <span>@{c.username}</span>
                        <ExternalLink className="w-3 h-3 text-[var(--fl-muted)]" />
                      </a>
                    </td>
                    <td className="py-2.5 px-4 text-[var(--fl-muted)]">{c.role}</td>
                    <td className="py-2.5 px-4">
                      <span
                        className={`inline-flex items-center gap-1.5 font-medium ${
                          c.status === 'in_rivals'
                            ? 'text-[#5ce0a0]'
                            : c.status === 'in_other_game'
                              ? 'text-[#e6b450]'
                              : c.status === 'online'
                                ? 'text-[var(--fl-accent)]'
                                : 'text-[var(--fl-muted)]'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            c.status === 'in_rivals'
                              ? 'bg-[#5ce0a0]'
                              : c.status === 'in_other_game'
                                ? 'bg-[#e6b450]'
                                : c.status === 'online'
                                  ? 'bg-[var(--fl-accent)]'
                                  : 'bg-[var(--fl-muted)]/60'
                          }`}
                        />
                        {c.statusLabel}
                      </span>
                      {c.status === 'in_other_game' && c.gameName && (
                        <span className="ml-2 text-[11px] text-[var(--fl-muted)] truncate max-w-[160px] inline-block align-middle">
                          · {c.gameName}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          aria-label={isMuted ? `Unmute alerts for ${c.charmName}` : `Mute alerts for ${c.charmName}`}
                          title={isMuted ? 'Notifications muted — click to enable' : 'Notifications enabled — click to mute'}
                          onClick={() => onToggleMuteCreator(c.username)}
                          className={`p-1.5 rounded-md border cursor-pointer transition-colors ${
                            isMuted
                              ? 'bg-[var(--fl-well)] border-[var(--fl-rim)] text-[var(--fl-muted)] hover:text-[var(--fl-text)]'
                              : 'bg-[var(--fl-raised)] border-[var(--fl-rim)] text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)]'
                          }`}
                        >
                          {isMuted ? <BellOff className="w-3.5 h-3.5" /> : <Bell className="w-3.5 h-3.5" />}
                        </button>

                        {isCustom && (
                          <button
                            type="button"
                            aria-label={`Remove ${c.username}`}
                            onClick={() => onRemoveCustomUsername(c.username)}
                            className="p-1.5 rounded-md bg-[var(--fl-well)] border border-[var(--fl-rim)] text-[var(--fl-muted)] hover:text-red-300 hover:border-red-500/30 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {c.status === 'in_rivals' &&
                          (c.joinable && c.jobId ? (
                            <button
                              type="button"
                              disabled={isJoining}
                              onClick={() => handleQuickJoinRow(c)}
                              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-[#1d3f33] hover:bg-[#234d3e] border border-[#3aa67e]/40 disabled:opacity-50 text-xs font-medium text-[#7feab7] cursor-pointer"
                            >
                              {isJoining ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Zap className="w-3 h-3" />
                              )}
                              Quick Join
                            </button>
                          ) : (
                            <a
                              href={
                                c.userId
                                  ? `https://www.roblox.com/users/${c.userId}/profile`
                                  : `https://www.roblox.com/search/users?keyword=${encodeURIComponent(c.username)}`
                              }
                              target="_blank"
                              rel="noreferrer"
                              title="Server is hidden. Open the profile to join."
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md fl-btn-secondary text-xs font-medium"
                            >
                              <ExternalLink className="w-3 h-3 text-[var(--fl-muted)]" />
                              Open Profile
                            </a>
                          ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredCreators.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-[var(--fl-muted)]">
                    No Bounty Charm creators match your current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
