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
    <div className="space-y-5">
      {/* Header Card with Live ROBLOX RIVALS Logo + Live Session Tracker */}
      <section
        aria-labelledby="servers-heading"
        className="rounded-xl bg-[#161618] border border-white/[0.08] p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2.5">
            <div className="flex items-center gap-2">
              <h2 id="servers-heading" className="text-base font-semibold text-white">
                Servers
              </h2>
              <span className="rounded-md bg-[#1E1E22] border border-white/[0.08] px-2 py-0.5 text-[11px] font-mono tabular-nums text-zinc-300">
                Place ID {RIVALS_PLACE_ID}
              </span>
            </div>

            {/* Current ROBLOX RIVALS Logo & Live Session Tracker below "Servers" */}
            <div className="flex flex-wrap items-center gap-3.5">
              <div className="w-14 h-14 rounded-xl overflow-hidden bg-[#0D0D0F] border border-white/[0.12] shrink-0 flex items-center justify-center">
                <img
                  src={rivalsMeta?.iconUrl || '/assets/aistudio/rivals_7d8afe38.png'}
                  alt="ROBLOX RIVALS Logo"
                  data-testid="rivals-live-logo"
                  className="w-full h-full object-cover select-none"
                />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-white">ROBLOX RIVALS</span>
                  <span
                    data-testid="rivals-session-badge"
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-medium ${
                      gameState === 'reserved'
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : gameState === 'public'
                          ? 'bg-zinc-200/15 border-zinc-400/40 text-zinc-200'
                          : 'bg-[#0D0D0F] border-white/[0.1] text-zinc-400'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        gameState === 'reserved'
                          ? 'bg-emerald-400'
                          : gameState === 'public'
                            ? 'bg-zinc-300'
                            : 'bg-zinc-500'
                      }`}
                    />
                    {gameState === 'reserved'
                      ? 'In Reserved Server'
                      : gameState === 'public'
                        ? 'In Public Server'
                        : 'Game Idle'}
                  </span>
                </div>
                <p className="text-xs text-zinc-400 max-w-2xl">
                  {sessionStatus?.message ??
                    'Find the lowest-ping ROBLOX RIVALS server by region or track your live Public / Reserved session for 1-click rejoin.'}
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
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <RotateCw className={`w-3.5 h-3.5 ${rejoiningReserved ? 'animate-spin' : ''}`} />
                1-Click Rejoin Reserved
              </button>
            )}
            <button
              type="button"
              disabled={loading}
              onClick={handleFindAndJoinBestPing}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
              Find &amp; Join Best Ping Server
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => loadServers(selectedRegion)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] disabled:opacity-50 text-xs font-medium text-zinc-200 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 pt-2 border-t border-white/[0.08]">
          <div className="md:col-span-4 flex items-center gap-2.5 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-2 text-xs">
            <MapPin className="w-4 h-4 text-zinc-300 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-zinc-400 text-[11px]">Detected Player Location</div>
              <div className="font-mono text-zinc-100 truncate flex items-center gap-1.5 mt-0.5">
                {userGeo?.country && <CountryFlag code={userGeo.country} />}
                <span>
                  {userGeo
                    ? `${userGeo.city || 'Unknown'}, ${userGeo.country || '?'} (${userGeo.lat.toFixed(1)}, ${userGeo.lon.toFixed(1)})`
                    : 'Probing approximate region...'}
                </span>
              </div>
            </div>
          </div>

          {/* Searchable Custom Region Dropdown with SVG Vector Flags */}
          <div className="md:col-span-5 relative" ref={dropdownRef}>
            <button
              type="button"
              id="server-region-dropdown-btn"
              aria-haspopup="listbox"
              aria-expanded={dropdownOpen}
              onClick={() => setDropdownOpen((o) => !o)}
              className="w-full h-full flex items-center justify-between gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] hover:border-white/[0.2] px-3 py-2 text-xs text-zinc-100 cursor-pointer transition-colors"
            >
              <span className="flex items-center gap-2 min-w-0">
                {selectedDatacenter ? (
                  <CountryFlag code={selectedDatacenter.country} />
                ) : (
                  <Globe className="w-4 h-4 text-zinc-300 shrink-0" />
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
                      : 'Auto (Closest Regions / Best Ping)'}
                </span>
              </span>
              <ChevronDown
                className={`w-4 h-4 text-zinc-400 shrink-0 transition-transform ${
                  dropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {dropdownOpen && (
              <div
                role="listbox"
                aria-label="Filter by Server Region"
                className="absolute left-0 right-0 mt-1.5 z-50 rounded-xl bg-[#111113] border border-white/[0.12] shadow-2xl overflow-hidden"
              >
                <div className="p-2 border-b border-white/[0.08] flex items-center gap-2 bg-[#0D0D0F]">
                  <Search className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  <input
                    type="text"
                    value={regionQuery}
                    onChange={(e) => setRegionQuery(e.target.value)}
                    placeholder="Filter city or country (e.g. Warsaw, PL, Frankfurt)..."
                    autoFocus
                    className="w-full bg-transparent text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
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
                        className={`w-full px-3 py-2 text-left text-xs flex items-center gap-2.5 hover:bg-white/[0.06] cursor-pointer ${
                          selectedRegionKey === 'auto' ? 'bg-white/[0.1] text-zinc-100 font-semibold' : 'text-zinc-200'
                        }`}
                      >
                        <Globe className="w-4 h-4 text-zinc-300 shrink-0" />
                        <span>Auto (Closest Regions / Best Ping)</span>
                      </button>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selectedRegionKey === 'all'}
                        onClick={() => handleRegionChange('all')}
                        className={`w-full px-3 py-2 text-left text-xs flex items-center gap-2.5 hover:bg-white/[0.06] cursor-pointer ${
                          selectedRegionKey === 'all' ? 'bg-white/[0.1] text-zinc-100 font-semibold' : 'text-zinc-200'
                        }`}
                      >
                        <Server className="w-4 h-4 text-zinc-400 shrink-0" />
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
                        className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between gap-2 hover:bg-white/[0.06] cursor-pointer ${
                          active ? 'bg-white/[0.1] text-zinc-100 font-semibold' : 'text-zinc-200'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <CountryFlag code={dc.country} />
                          <span className="truncate">
                            {dc.city}, {dc.country}
                          </span>
                        </span>
                        {dc.estimatedPingMs !== undefined && (
                          <span className="font-mono tabular-nums text-[11px] text-zinc-400 shrink-0">
                            ~{dc.estimatedPingMs} ms · {dc.distanceKm} km
                          </span>
                        )}
                      </button>
                    );
                  })}
                  {filteredDatacenters.length === 0 && (
                    <div className="px-3 py-3 text-xs text-zinc-500 text-center">
                      No matching datacenter region.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <label className="md:col-span-3 flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-2 text-xs text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={closeExistingOnJoin}
              onChange={(e) => setCloseExistingOnJoin(e.target.checked)}
              className="accent-zinc-200"
            />
            <span>Close running Roblox before joining</span>
          </label>
        </div>

        {/* Extra Server Filters Row */}
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="inline-flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-1.5 text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={openSlotsOnly}
              onChange={(e) => setOpenSlotsOnly(e.target.checked)}
              className="accent-zinc-200"
            />
            <span>Open Slots Only</span>
          </label>
          <label className="inline-flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.08] px-3 py-1.5 text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="accent-zinc-200"
            />
            <span>Auto-Refresh (15s)</span>
          </label>
        </div>

        {statusMsg && (
          <div className="rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-2 text-xs text-zinc-200">
            {statusMsg}
          </div>
        )}
      </section>

      {/* Server List Table */}
      <section aria-labelledby="servers-list-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] overflow-hidden">
        <div className="px-5 py-3 border-b border-white/[0.08] flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-zinc-300" />
            <h3 id="servers-list-heading" className="text-sm font-semibold text-white">
              Available RIVALS Instances
            </h3>
          </div>
          <span className="text-xs font-mono tabular-nums text-zinc-400">
            {visibleServers.length} server{visibleServers.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#0D0D0F] border-b border-white/[0.08] text-zinc-400 font-medium">
                <th className="py-2.5 px-4">Region</th>
                <th className="py-2.5 px-4">Distance</th>
                <th className="py-2.5 px-4">Est. Ping</th>
                <th className="py-2.5 px-4">Live Ping / FPS</th>
                <th className="py-2.5 px-4">Players</th>
                <th className="py-2.5 px-4">Server ID</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {loading && visibleServers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center text-xs text-zinc-400">
                    Querying RoValra &amp; Roblox RIVALS servers...
                  </td>
                </tr>
              ) : visibleServers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center text-xs font-mono text-zinc-500">
                    No active servers found for this filter. Select Auto or click Refresh.
                  </td>
                </tr>
              ) : (
                visibleServers.map((srv) => (
                  <tr key={srv.serverId} className="hover:bg-white/[0.03]">
                    <td className="py-2.5 px-4 font-semibold text-zinc-100">
                      <span className="inline-flex items-center gap-2">
                        {(srv.country || srv.regionCode) ? (
                          <CountryFlag code={srv.regionCode || srv.country} />
                        ) : (
                          <Globe className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                        )}
                        <span>
                          {srv.city}
                          {srv.country ? `, ${srv.country}` : ''}
                        </span>
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-zinc-400">
                      {srv.distanceKm !== null ? `${srv.distanceKm} km` : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">
                      {srv.estimatedPingMs !== null ? (
                        <span
                          className={
                            srv.estimatedPingMs <= 35
                              ? 'text-emerald-400'
                              : srv.estimatedPingMs <= 80
                                ? 'text-zinc-200'
                                : 'text-amber-300'
                          }
                        >
                          ~{srv.estimatedPingMs} ms
                        </span>
                      ) : (
                        <span className="text-zinc-500">—</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-zinc-300">
                      {srv.livePingMs !== null && srv.livePingMs !== undefined
                        ? `${Math.round(srv.livePingMs)} ms`
                        : '—'}
                      {srv.fps ? ` · ${Math.round(srv.fps)} fps` : ''}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-zinc-300">
                      {srv.playing !== null && srv.playing !== undefined
                        ? `${srv.playing}/${srv.maxPlayers ?? '?'}`
                        : 'Active'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-zinc-400 max-w-[160px] truncate">
                      {srv.serverId}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          aria-label={`Copy join link for server ${srv.serverId}`}
                          onClick={() => handleCopyServerUri(srv.serverId)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-300 cursor-pointer"
                        >
                          {copiedId === srv.serverId ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3 text-zinc-400" />
                          )}
                          <span>{copiedId === srv.serverId ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={joiningId === srv.serverId}
                          onClick={() => handleJoinOne(srv)}
                          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 cursor-pointer"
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
