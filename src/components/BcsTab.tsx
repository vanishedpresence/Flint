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
  onQuickJoin: (target: { username: string; charmName: string; jobId: string | null; joinable: boolean }) => Promise<void> | void;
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
        jobId: c.jobId,
        joinable: c.joinable,
      });
    } finally {
      setJoiningKey(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header + Controls */}
      <section
        aria-labelledby="bcs-heading"
        className="rounded-xl bg-[#161618] border border-white/[0.08] p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Crosshair className="w-4 h-4 text-zinc-200 shrink-0" />
              <h2 id="bcs-heading" className="text-base font-semibold text-white">
                Bounty Charms Snipe (BCS)
              </h2>
              <span className="rounded-md bg-[#1E1E22] border border-white/[0.08] px-2 py-0.5 text-[11px] font-mono tabular-nums text-zinc-300">
                {counts.total} Charms Tracked
              </span>
            </div>
            <p className="text-xs text-zinc-400 max-w-2xl">
              Tracks all 38 official ROBLOX RIVALS Bounty Charm creators and developers in real time. Fires a Windows popup notification with 1-click <strong className="text-zinc-200 font-semibold">Quick Join</strong> whenever a creator enters RIVALS.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="bcs-test-notification-btn"
              onClick={onTriggerTestNotification}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.1] text-xs font-medium text-zinc-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <BellRing className="w-3.5 h-3.5 text-zinc-300" />
              Test Notification
            </button>

            <button
              type="button"
              disabled={scanning}
              data-testid="bcs-refresh-btn"
              onClick={onRefreshNow}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {scanning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              Scan Now
            </button>
          </div>
        </div>

        {/* Live Status Counters */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-white/[0.08]">
          <div className="rounded-lg bg-[#0D0D0F] border border-emerald-500/30 px-3 py-2.5">
            <div className="text-[11px] text-zinc-400">In Game (RIVALS)</div>
            <div className="text-lg font-mono font-semibold text-emerald-400 tabular-nums mt-0.5">
              {counts.inRivals}
            </div>
          </div>
          <div className="rounded-lg bg-[#0D0D0F] border border-amber-500/25 px-3 py-2.5">
            <div className="text-[11px] text-zinc-400">In other game</div>
            <div className="text-lg font-mono font-semibold text-amber-300 tabular-nums mt-0.5">
              {counts.inOtherGame}
            </div>
          </div>
          <div className="rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-2.5">
            <div className="text-[11px] text-zinc-400">Online</div>
            <div className="text-lg font-mono font-semibold text-zinc-100 tabular-nums mt-0.5">
              {counts.online}
            </div>
          </div>
          <div className="rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-2.5">
            <div className="text-[11px] text-zinc-400">Offline</div>
            <div className="text-lg font-mono font-semibold text-zinc-400 tabular-nums mt-0.5">
              {counts.offline}
            </div>
          </div>
        </div>

        {/* Monitor Options Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs pt-1">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-1.5 text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={monitorEnabled}
                onChange={(e) => onToggleMonitor(e.target.checked)}
                className="accent-zinc-200"
              />
              <span>Auto-Monitor Every 25s + Windows Popups</span>
            </label>
            <label className="inline-flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-1.5 text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={closeExistingOnQuickJoin}
                onChange={(e) => onToggleCloseExisting(e.target.checked)}
                className="accent-zinc-200"
              />
              <span>Leave current Roblox before Quick Join</span>
            </label>
          </div>
          <span className="font-mono text-[11px] text-zinc-400">
            Last scan: {formatClockTime(lastCheckedAt)}
          </span>
        </div>

        {scanError && (
          <div className="rounded-lg bg-amber-950/30 border border-amber-500/35 px-3 py-2 text-xs text-amber-200">
            {scanError}
          </div>
        )}
      </section>

      {/* BCS Notification Center History */}
      <section
        aria-labelledby="bcs-alerts-heading"
        className="rounded-xl bg-[#161618] border border-white/[0.08] p-4 space-y-3"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BellRing className="w-4 h-4 text-zinc-300" />
            <h3 id="bcs-alerts-heading" className="text-sm font-semibold text-white">
              Notification Center
            </h3>
            <span className="font-mono text-[11px] text-zinc-400">
              {alerts.length} alert{alerts.length === 1 ? '' : 's'}
            </span>
          </div>
          {alerts.length > 0 && (
            <button
              type="button"
              onClick={onClearAlerts}
              className="px-2.5 py-1 rounded-md bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs text-zinc-300 cursor-pointer"
            >
              Clear Alerts
            </button>
          )}
        </div>

        {alerts.length === 0 ? (
          <div className="rounded-lg bg-[#0D0D0F] border border-white/[0.06] px-3.5 py-3 text-xs text-zinc-500">
            No recent RIVALS joins detected yet. Leave BCS monitor running in the background or click <strong className="text-zinc-300">Test Notification</strong> to verify Quick Join.
          </div>
        ) : (
          <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
            {alerts.map((al) => (
              <div
                key={al.id}
                className="rounded-lg bg-[#0D0D0F] border border-emerald-500/30 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-md bg-[#1E1E22] border border-white/[0.1] overflow-hidden shrink-0 flex items-center justify-center">
                    {al.avatarUrl ? (
                      <img src={al.avatarUrl} alt={`@${al.username}`} className="w-full h-full object-cover" />
                    ) : (
                      <span className="font-mono text-[11px] text-zinc-300">
                        {al.charmName.slice(0, 2).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-white truncate">{al.charmName}</span>
                      <span className="font-mono text-zinc-400 truncate">@{al.username}</span>
                      {al.isTest && (
                        <span className="rounded bg-[#1E1E22] px-1.5 py-0.5 text-[10px] font-mono text-zinc-400">
                          TEST
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Detected at {formatClockTime(al.detectedAt)} ·{' '}
                      {al.joinable && al.jobId ? `Server ${al.jobId.slice(0, 10)}...` : 'Privacy restricted'}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    onQuickJoin({
                      username: al.username,
                      charmName: al.charmName,
                      jobId: al.jobId,
                      joinable: al.joinable,
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white cursor-pointer shrink-0"
                >
                  <Zap className="w-3.5 h-3.5" />
                  Quick Join
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Filter Bar + Custom Watch Handle + Creator Directory */}
      <section
        aria-labelledby="bcs-roster-heading"
        className="rounded-xl bg-[#161618] border border-white/[0.08] overflow-hidden"
      >
        <div className="p-4 border-b border-white/[0.08] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="bcs-roster-heading" className="text-sm font-semibold text-white">
              Bounty Charm Creators Roster
            </h3>

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(
                [
                  { id: 'all', label: `All (${counts.total})` },
                  { id: 'in_rivals', label: `In Game (${counts.inRivals})` },
                  { id: 'in_other_game', label: `In other game (${counts.inOtherGame})` },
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
                    className={`px-2.5 py-1 rounded-md border transition-colors cursor-pointer ${
                      active
                        ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                        : 'bg-[#0D0D0F] border-white/[0.08] text-zinc-300 hover:border-white/[0.2]'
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
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                aria-label="Filter creators by charm name or @username"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by charm or @username (e.g. TanqR, Nosniy, Bandites)..."
                className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.08] pl-8 pr-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-400"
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
                className="flex-1 min-w-0 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-400"
              />
              <button
                type="button"
                onClick={handleAddCustom}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.1] text-xs font-medium text-zinc-100 cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                Add
              </button>
            </div>
          </div>

          {customInputError && (
            <p className="text-xs text-amber-300">{customInputError}</p>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#0D0D0F] border-b border-white/[0.08] text-zinc-400 font-medium">
                <th className="py-2.5 px-4">Creator / Charm</th>
                <th className="py-2.5 px-4">Username</th>
                <th className="py-2.5 px-4">Role</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filteredCreators.map((c) => {
                const key = c.username.toLowerCase();
                const isMuted = mutedSet.has(key);
                const isCustom = customSet.has(key);
                const isJoining = joiningKey === key;

                return (
                  <tr key={key} data-testid={`bcs-row-${c.username}`} className="hover:bg-white/[0.03]">
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-[#0D0D0F] border border-white/[0.1] overflow-hidden shrink-0 flex items-center justify-center">
                          {c.avatarUrl ? (
                            <img
                              src={c.avatarUrl}
                              alt={`@${c.username}`}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <span className="font-mono text-[11px] text-zinc-400">
                              {c.charmName.slice(0, 2).toUpperCase()}
                            </span>
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="font-semibold text-zinc-100 truncate">{c.charmName}</div>
                          {c.displayName && c.displayName.toLowerCase() !== c.username.toLowerCase() && (
                            <div className="text-[11px] text-zinc-500 truncate">{c.displayName}</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-zinc-300">
                      <a
                        href={
                          c.userId
                            ? `https://www.roblox.com/users/${c.userId}/profile`
                            : `https://www.roblox.com/search/users?keyword=${encodeURIComponent(c.username)}`
                        }
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 hover:text-white"
                      >
                        <span>@{c.username}</span>
                        <ExternalLink className="w-3 h-3 text-zinc-500" />
                      </a>
                    </td>
                    <td className="py-2.5 px-4 text-zinc-400">
                      {c.role}
                    </td>
                    <td className="py-2.5 px-4">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-medium ${
                          c.status === 'in_rivals'
                            ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                            : c.status === 'in_other_game'
                              ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                              : c.status === 'online'
                                ? 'bg-zinc-200/15 border-zinc-400/35 text-zinc-100'
                                : 'bg-[#0D0D0F] border-white/[0.08] text-zinc-500'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            c.status === 'in_rivals'
                              ? 'bg-emerald-400'
                              : c.status === 'in_other_game'
                                ? 'bg-amber-400'
                                : c.status === 'online'
                                  ? 'bg-zinc-200'
                                  : 'bg-zinc-600'
                          }`}
                        />
                        {c.statusLabel}
                      </span>
                      {c.status === 'in_other_game' && c.gameName && (
                        <span className="ml-2 text-[11px] text-zinc-500 truncate max-w-[160px] inline-block align-middle">
                          ({c.gameName})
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
                          className={`p-1.5 rounded-md border cursor-pointer ${
                            isMuted
                              ? 'bg-[#0D0D0F] border-white/[0.06] text-zinc-600 hover:text-zinc-300'
                              : 'bg-[#1E1E22] border-white/[0.08] text-zinc-300 hover:text-white'
                          }`}
                        >
                          {isMuted ? <BellOff className="w-3.5 h-3.5" /> : <Bell className="w-3.5 h-3.5" />}
                        </button>

                        {isCustom && (
                          <button
                            type="button"
                            aria-label={`Remove ${c.username}`}
                            onClick={() => onRemoveCustomUsername(c.username)}
                            className="p-1.5 rounded-md bg-[#0D0D0F] border border-white/[0.08] text-zinc-400 hover:text-red-300 hover:border-red-500/30 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {c.status === 'in_rivals' && (
                          <button
                            type="button"
                            disabled={isJoining}
                            onClick={() => handleQuickJoinRow(c)}
                            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white cursor-pointer"
                          >
                            {isJoining ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Zap className="w-3 h-3" />
                            )}
                            Quick Join
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredCreators.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 px-4 text-center text-xs text-zinc-500">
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
