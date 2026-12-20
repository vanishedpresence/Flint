import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Globe,
  Loader2,
  MapPin,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Zap,
} from 'lucide-react';
import type {
  ReservedServerInfo,
  RivalsDatacenter,
  RivalsMetaInfo,
  RivalsServerInfo,
  UserGeoInfo,
} from '../types/studio';
import {
  getRivalsMeta,
  joinRivalsServer,
  searchRivalsServers,
} from '../utils/desktopBridge';
import { buildRobloxJoinUri, RIVALS_PLACE_ID } from '../utils/serverTools';
import { CountryFlag } from './CountryFlag';

interface ServersTabProps {
  sessionStatus: ReservedServerInfo | null;
  onRejoinReserved: () => void;
  rejoiningReserved: boolean;
}

export function ServersTab({
  sessionStatus,
  onRejoinReserved,
  rejoiningReserved,
}: ServersTabProps) {
  const [loading, setLoading] = useState(false);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [userGeo, setUserGeo] = useState<UserGeoInfo | null>(null);
  const [datacenters, setDatacenters] = useState<RivalsDatacenter[]>([]);
  const [servers, setServers] = useState<RivalsServerInfo[]>([]);
  const [rivalsMeta, setRivalsMeta] = useState<RivalsMetaInfo | null>(null);
  const [selectedRegionKey, setSelectedRegionKey] = useState<string>('auto');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [regionQuery, setRegionQuery] = useState('');
  const [closeExistingOnJoin, setCloseExistingOnJoin] = useState<boolean>(false);
  const [openSlotsOnly, setOpenSlotsOnly] = useState<boolean>(false);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const dropdownRef = useRef<HTMLDivElement>(null);

  const selectedRegion = useMemo(() => {
    if (selectedRegionKey === 'auto' || selectedRegionKey === 'all') return null;
    const [city, country] = selectedRegionKey.split('|');
    return { city, country };
  }, [selectedRegionKey]);

  const selectedDatacenter = useMemo(() => {
    if (!selectedRegion) return null;
    return (
      datacenters.find(
        (d) => d.city === selectedRegion.city && d.country === selectedRegion.country,
      ) ?? null
    );
  }, [datacenters, selectedRegion]);

  const filteredDatacenters = useMemo(() => {
    const q = regionQuery.trim().toLowerCase();
    if (!q) return datacenters;
    return datacenters.filter(
      (dc) =>
        dc.city.toLowerCase().includes(q) ||
        dc.country.toLowerCase().includes(q),
    );
  }, [datacenters, regionQuery]);

  const visibleServers = useMemo(() => {
    if (!openSlotsOnly) return servers;
    return servers.filter((srv) => {
      if (srv.playing === null || srv.playing === undefined) return true;
      if (srv.maxPlayers === null || srv.maxPlayers === undefined) return true;
      return srv.playing < srv.maxPlayers;
    });
  }, [servers, openSlotsOnly]);

  const loadServers = useCallback(
    async (regionOverride?: { city?: string; country?: string } | null) => {
      setLoading(true);
      setStatusMsg(null);
      try {
        const res = await searchRivalsServers(
          regionOverride
            ? { city: regionOverride.city, country: regionOverride.country }
            : undefined,
        );
        setUserGeo(res.userGeo);
        setDatacenters(res.datacenters);
        setServers(res.servers);
        if (res.servers.length === 0) {
          setStatusMsg(
            regionOverride?.city
              ? `No active RIVALS servers indexed in ${regionOverride.city}, ${regionOverride.country} right now. Choose Auto or another region.`
              : 'No active RIVALS servers returned right now. Click Refresh to retry.',
          );
        }
      } catch {
        setStatusMsg('Could not reach RoValra / Roblox server APIs right now.');
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    loadServers(null);
    getRivalsMeta()
      .then((meta) => setRivalsMeta(meta))
      .catch(() => {});
  }, [loadServers]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      loadServers(selectedRegion);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadServers, selectedRegion]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropdownOpen(false);
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [dropdownOpen]);

  const handleRegionChange = (key: string) => {
    setSelectedRegionKey(key);
    setDropdownOpen(false);
    setRegionQuery('');
    if (key === 'auto' || key === 'all') {
      loadServers(null);
    } else {
      const [city, country] = key.split('|');
      loadServers({ city, country });
    }
  };

  const handleFindAndJoinBestPing = async () => {
    setLoading(true);
    setStatusMsg('Finding lowest-ping RIVALS server closest to your location...');
    try {
      let candidates = visibleServers;
      if (datacenters.length > 0 && selectedRegionKey === 'auto') {
        const nearest = datacenters[0];
        const res = await searchRivalsServers({ city: nearest.city, country: nearest.country });
        if (res.servers.length > 0) {
          candidates = res.servers;
          setServers(res.servers);
        }
      }

      const best = candidates.find((s) => (s.playing ?? 0) < (s.maxPlayers ?? 99)) ?? candidates[0];
      if (!best) {
        setStatusMsg('No open RIVALS server found right now. Try Refresh.');
        return;
      }

      setJoiningId(best.serverId);
      const joinRes = await joinRivalsServer({
        serverId: best.serverId,
        closeExisting: closeExistingOnJoin,
      });
      setStatusMsg(
        `Joining best server in ${best.city}${best.country ? `, ${best.country}` : ''} (~${best.estimatedPingMs ?? best.livePingMs ?? '?'} ms). ${joinRes.message}`,
      );
    } catch {
      setStatusMsg('Failed to search and join best RIVALS server.');
    } finally {
      setLoading(false);
      setJoiningId(null);
    }
  };

  const handleJoinOne = async (srv: RivalsServerInfo) => {
    setJoiningId(srv.serverId);
    try {
      const res = await joinRivalsServer({
        serverId: srv.serverId,
        closeExisting: closeExistingOnJoin,
      });
      setStatusMsg(`Launching ${srv.city}${srv.country ? `, ${srv.country}` : ''}: ${res.message}`);
    } catch {
      setStatusMsg(`Failed to launch server ${srv.serverId}.`);
    } finally {
      setJoiningId(null);
    }
  };

  const handleCopyServerUri = async (serverId: string) => {
    try {
      const uri = buildRobloxJoinUri({ placeId: RIVALS_PLACE_ID, jobId: serverId });
      await navigator.clipboard.writeText(uri);
      setCopiedId(serverId);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === serverId ? null : cur));
      }, 1800);
    } catch {
      setStatusMsg(`Join URI: roblox://experiences/start?placeId=${RIVALS_PLACE_ID}&gameInstanceId=${serverId}`);
    }
  };

  const gameState = sessionStatus?.sessionState ?? 'idle';
  const hasReservedReady = Boolean(
    sessionStatus?.accessCode || sessionStatus?.lastReservedAccessCode || sessionStatus?.isReserved,
  );

  return (
    <div className="space-y-4">
      {/* Header Panel */}
      <section aria-labelledby="servers-heading" className="fl-panel p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <h2 id="servers-heading" className="text-base font-semibold text-[var(--fl-text)]">
                Servers
              </h2>
              <span className="text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
              <span className="text-xs font-mono tabular-nums text-[var(--fl-muted)]">
                Place {RIVALS_PLACE_ID}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3.5">
              <div className="w-12 h-12 rounded-xl overflow-hidden bg-[var(--fl-well)] border border-[var(--fl-rim)] shrink-0 flex items-center justify-center">
                <img
                  src={rivalsMeta?.iconUrl || '/assets/rivals-mark.png'}
                  alt="ROBLOX RIVALS Logo"
                  data-testid="rivals-live-logo"
                  className="w-full h-full object-cover select-none"
                />
              </div>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--fl-text)]">ROBLOX RIVALS</span>
                  <span className="text-[var(--fl-muted)] text-xs" aria-hidden="true">·</span>
                  <span
                    data-testid="rivals-session-badge"
                    className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                      gameState === 'reserved'
                        ? 'text-[#5ce0a0]'
                        : gameState === 'public'
                          ? 'text-[var(--fl-accent)]'
                          : 'text-[var(--fl-muted)]'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        gameState === 'reserved'
                          ? 'bg-[#5ce0a0]'
                          : gameState === 'public'
                            ? 'bg-[var(--fl-accent)]'
                            : 'bg-[var(--fl-muted)]/60'
                      }`}
                    />
                    {gameState === 'reserved'
                      ? 'In Reserved Server'
                      : gameState === 'public'
                        ? 'In Public Server'
                        : 'Game Idle'}
                  </span>
                </div>
                <p className="text-xs text-[var(--fl-muted)] max-w-2xl">
                  {sessionStatus?.message ??
                    'Find the lowest-ping server by region or track your live Public / Reserved session for 1-click rejoin.'}
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasReservedReady && (
              <button
                type="button"
                disabled={rejoiningReserved}
                onClick={onRejoinReserved}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1d3f33] hover:bg-[#234d3e] border border-[#3aa67e]/40 disabled:opacity-50 text-xs font-medium text-[#7feab7] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <RotateCw className={`w-3.5 h-3.5 ${rejoiningReserved ? 'animate-spin' : ''}`} />
                Rejoin Reserved
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={handleFindAndJoinBestPing}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 fl-btn-primary disabled:opacity-50 text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
              Join Best Ping
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => loadServers(selectedRegion)}
              className="inline-flex items-center gap-1.5 px-3 py-2 fl-btn-secondary disabled:opacity-50 text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-[var(--fl-muted)] ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-3.5 border-t border-[var(--fl-rim)]">
          <div className="md:col-span-4 flex items-center gap-2.5 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] px-3 py-2 text-xs">
            <MapPin className="w-4 h-4 text-[var(--fl-muted)] shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[var(--fl-muted)] text-[11px]">Detected Location</div>
              <div className="font-mono text-[var(--fl-text)] truncate flex items-center gap-1.5 mt-0.5">
                {userGeo?.country && <CountryFlag code={userGeo.country} />}
                <span>
                  {userGeo
                    ? `${userGeo.city || 'Unknown'}, ${userGeo.country || '?'} (${userGeo.lat.toFixed(1)}, ${userGeo.lon.toFixed(1)})`
                    : 'Probing region...'}
                </span>
              </div>
            </div>
          </div>

          <div className="md:col-span-5 relative" ref={dropdownRef}>
            <button
              type="button"
              id="server-region-dropdown-btn"
              aria-haspopup="listbox"
              aria-expanded={dropdownOpen}
              onClick={() => setDropdownOpen((o) => !o)}
              className="w-full h-full flex items-center justify-between gap-2 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] hover:border-[var(--fl-rim-strong)] px-3 py-2 text-xs text-[var(--fl-text)] cursor-pointer transition-colors"
            >
              <span className="flex items-center gap-2 min-w-0">
                {selectedDatacenter ? (
                  <CountryFlag code={selectedDatacenter.country} />
                ) : (
                  <Globe className="w-4 h-4 text-[var(--fl-muted)] shrink-0" />
                )}
                <span className="truncate font-medium">
                  {selectedDatacenter
                    ? `${selectedDatacenter.city}, ${selectedDatacenter.country}${
                        selectedDatacenter.estimatedPingMs !== undefined
                          ? ` (~${selectedDatacenter.estimatedPingMs} ms · ${selectedDatacenter.distanceKm} km)`
                          : ''
                      }`
                    : selectedRegionKey === 'all'
                      ? 'All Regions (Global Mix)'
                      : 'Auto (Closest Regions)'}
                </span>
              </span>
              <ChevronDown
                className={`w-4 h-4 text-[var(--fl-muted)] shrink-0 transition-transform ${
                  dropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {dropdownOpen && (
              <div
                role="listbox"
                aria-label="Filter by Server Region"
                className="absolute left-0 right-0 mt-1.5 z-50 rounded-xl bg-[#161822] border border-[var(--fl-rim-strong)] shadow-2xl overflow-hidden"
              >
                <div className="p-2 border-b border-[var(--fl-rim)] flex items-center gap-2 bg-[var(--fl-well)]">
                  <Search className="w-3.5 h-3.5 text-[var(--fl-muted)] shrink-0" />
                  <input
                    type="text"
                    value={regionQuery}
                    onChange={(e) => setRegionQuery(e.target.value)}
                    placeholder="Filter city or country..."
                    autoFocus
                    className="w-full bg-transparent text-xs text-[var(--fl-text)] placeholder-[var(--fl-muted)] focus:outline-none"
                  />
                </div>
                <div className="max-h-72 overflow-y-auto divide-y divide-white/[0.04]">
                  {!regionQuery.trim() && (
                    <>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selectedRegionKey === 'auto'}
                        onClick={() => handleRegionChange('auto')}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center gap-2.5 hover:bg-white/[0.05] cursor-pointer ${
                          selectedRegionKey === 'auto' ? 'bg-[var(--fl-accent-soft)] text-[var(--fl-accent)] font-medium' : 'text-[var(--fl-text)]'
                        }`}
                      >
                        <Globe className="w-4 h-4 shrink-0" />
                        <span>Auto (Closest Regions)</span>
                      </button>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selectedRegionKey === 'all'}
                        onClick={() => handleRegionChange('all')}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center gap-2.5 hover:bg-white/[0.05] cursor-pointer ${
                          selectedRegionKey === 'all' ? 'bg-[var(--fl-accent-soft)] text-[var(--fl-accent)] font-medium' : 'text-[var(--fl-text)]'
                        }`}
                      >
                        <Server className="w-4 h-4 shrink-0" />
                        <span>All Regions (Newest)</span>
                      </button>
                    </>
                  )}
                  {filteredDatacenters.map((dc) => {
                    const key = `${dc.city}|${dc.country}`;
                    const active = selectedRegionKey === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => handleRegionChange(key)}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between gap-2 hover:bg-white/[0.05] cursor-pointer ${
                          active ? 'bg-[var(--fl-accent-soft)] text-[var(--fl-accent)] font-medium' : 'text-[var(--fl-text)]'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <CountryFlag code={dc.country} />
                          <span className="truncate">
                            {dc.city}, {dc.country}
                          </span>
                        </span>
                        {dc.estimatedPingMs !== undefined && (
                          <span className="font-mono tabular-nums text-[11px] text-[var(--fl-muted)] shrink-0">
                            ~{dc.estimatedPingMs} ms · {dc.distanceKm} km
                          </span>
                        )}
                      </button>
                    );
                  })}
                  {filteredDatacenters.length === 0 && (
                    <div className="px-3 py-3 text-xs text-[var(--fl-muted)] text-center">
                      No matching datacenter region.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <label className="md:col-span-3 flex items-center gap-2 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] px-3 py-2 text-xs text-[var(--fl-text-secondary)] cursor-pointer">
            <input
              type="checkbox"
              checked={closeExistingOnJoin}
              onChange={(e) => setCloseExistingOnJoin(e.target.checked)}
            />
            <span>Close Roblox on join</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-5 text-xs text-[var(--fl-text-secondary)]">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={openSlotsOnly}
              onChange={(e) => setOpenSlotsOnly(e.target.checked)}
            />
            <span>Open Slots Only</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            <span>Auto-Refresh (15s)</span>
          </label>
        </div>

        {statusMsg && (
          <div className="text-xs font-mono text-[var(--fl-text-secondary)] pt-2 border-t border-[var(--fl-rim)]">
            {statusMsg}
          </div>
        )}
      </section>

      {/* Server List Table */}
      <section aria-labelledby="servers-list-heading" className="fl-panel overflow-hidden">
        <div className="px-5 py-3 border-b border-[var(--fl-rim)] flex items-center justify-between gap-4">
          <h3 id="servers-list-heading" className="text-sm font-semibold text-[var(--fl-text)]">
            Available Instances
          </h3>
          <span className="text-xs font-mono tabular-nums text-[var(--fl-muted)]">
            {visibleServers.length} server{visibleServers.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--fl-well)] border-b border-[var(--fl-rim)] text-[var(--fl-muted)] font-medium">
                <th className="py-2.5 px-4">Region</th>
                <th className="py-2.5 px-4">Distance</th>
                <th className="py-2.5 px-4">Est. Ping</th>
                <th className="py-2.5 px-4">Live Ping / FPS</th>
                <th className="py-2.5 px-4">Players</th>
                <th className="py-2.5 px-4">Server ID</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fl-rim)]">
              {loading && visibleServers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center text-xs text-[var(--fl-muted)]">
                    Querying RoValra &amp; Roblox RIVALS servers...
                  </td>
                </tr>
              ) : visibleServers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center text-xs font-mono text-[var(--fl-muted)]">
                    No active servers found for this filter.
                  </td>
                </tr>
              ) : (
                visibleServers.map((srv) => (
                  <tr key={srv.serverId} className="hover:bg-white/[0.025] transition-colors">
                    <td className="py-2.5 px-4 font-medium text-[var(--fl-text)]">
                      <span className="inline-flex items-center gap-2">
                        {(srv.country || srv.regionCode) ? (
                          <CountryFlag code={srv.regionCode || srv.country} />
                        ) : (
                          <Globe className="w-3.5 h-3.5 text-[var(--fl-muted)] shrink-0" />
                        )}
                        <span>
                          {srv.city}
                          {srv.country ? `, ${srv.country}` : ''}
                        </span>
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--fl-muted)]">
                      {srv.distanceKm !== null ? `${srv.distanceKm} km` : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">
                      {srv.estimatedPingMs !== null ? (
                        <span
                          className={
                            srv.estimatedPingMs <= 35
                              ? 'text-[#5ce0a0]'
                              : srv.estimatedPingMs <= 80
                                ? 'text-[var(--fl-text)]'
                                : 'text-[#e6b450]'
                          }
                        >
                          ~{srv.estimatedPingMs} ms
                        </span>
                      ) : (
                        <span className="text-[var(--fl-muted)]">—</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--fl-text-secondary)]">
                      {srv.livePingMs !== null && srv.livePingMs !== undefined
                        ? `${Math.round(srv.livePingMs)} ms`
                        : '—'}
                      {srv.fps ? ` · ${Math.round(srv.fps)} fps` : ''}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--fl-text-secondary)]">
                      {srv.playing !== null && srv.playing !== undefined
                        ? `${srv.playing}/${srv.maxPlayers ?? '?'}`
                        : 'Active'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[var(--fl-muted)] max-w-[160px] truncate">
                      {srv.serverId}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          aria-label={`Copy join link for server ${srv.serverId}`}
                          onClick={() => handleCopyServerUri(srv.serverId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 fl-btn-secondary text-xs cursor-pointer"
                        >
                          {copiedId === srv.serverId ? (
                            <Check className="w-3 h-3 text-[#5ce0a0]" />
                          ) : (
                            <Copy className="w-3 h-3 text-[var(--fl-muted)]" />
                          )}
                          <span>{copiedId === srv.serverId ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={joiningId === srv.serverId}
                          onClick={() => handleJoinOne(srv)}
                          className="inline-flex items-center gap-1.5 px-3 py-1 fl-btn-primary disabled:opacity-50 text-xs cursor-pointer"
                        >
                          <Play className="w-3 h-3" />
                          Join
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
