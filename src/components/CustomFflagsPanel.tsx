import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Lock,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { CustomFflagsConfig } from '../types/studio';

interface CustomFflagsPanelProps {
  config: CustomFflagsConfig;
  onChange: (next: CustomFflagsConfig) => void;
}

const QUICK_FFLAG_PRESETS: Array<{ label: string; key: string; value: string }> = [
  { label: 'Uncap FPS (999)', key: 'DFIntTaskSchedulerTargetFps', value: '999' },
  { label: '240 FPS Cap', key: 'DFIntTaskSchedulerTargetFps', value: '240' },
  { label: 'Force D3D11', key: 'FFlagDebugGraphicsPreferD3D11', value: 'True' },
  { label: 'Allow Local CA Proxy', key: 'DFFlagHttpUseEmbeddedCaCerts', value: 'False' },
  { label: 'High Texture Quality', key: 'DFIntTextureQualityOverride', value: '3' },
];

export function CustomFflagsPanel({ config, onChange }: CustomFflagsPanelProps) {
  const [warningOpen, setWarningOpen] = useState(false);
  const [countdown, setCountdown] = useState(10);
  const [searchQuery, setSearchQuery] = useState('');
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!warningOpen) return;
    setCountdown(10);
    const interval = window.setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          window.clearInterval(interval);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [warningOpen]);

  const allFlagRows = useMemo(() => {
    const activeEntries = Object.entries(config.flags).map(([key, value]) => ({
      key,
      value,
      active: true,
    }));
    const pausedEntries = Object.entries(config.disabledFlags || {}).map(([key, value]) => ({
      key,
      value,
      active: false,
    }));
    const merged = [...activeEntries, ...pausedEntries];
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? merged.filter(
          (row) =>
            row.key.toLowerCase().includes(q) || row.value.toLowerCase().includes(q),
        )
      : merged;
    filtered.sort((a, b) => a.key.localeCompare(b.key));
    return filtered;
  }, [config.flags, config.disabledFlags, searchQuery]);

  const handleToggleMaster = () => {
    if (config.enabled) {
      onChange({ ...config, enabled: false });
      return;
    }
    if (!config.warningAccepted) {
      setWarningOpen(true);
      return;
    }
    onChange({ ...config, enabled: true });
  };

  const handleAcceptWarning = () => {
    if (countdown > 0) return;
    setWarningOpen(false);
    onChange({
      ...config,
      enabled: true,
      warningAccepted: true,
    });
  };

  const handleAddFlag = () => {
    const k = newKey.trim();
    const v = newValue.trim();
    if (!k) return;
    const nextDisabled = { ...(config.disabledFlags || {}) };
    delete nextDisabled[k];
    onChange({
      ...config,
      flags: {
        ...config.flags,
        [k]: v || 'True',
      },
      disabledFlags: nextDisabled,
    });
    setNewKey('');
    setNewValue('');
  };

  const handleApplyPreset = (key: string, value: string) => {
    const nextDisabled = { ...(config.disabledFlags || {}) };
    delete nextDisabled[key];
    onChange({
      ...config,
      flags: {
        ...config.flags,
        [key]: value,
      },
      disabledFlags: nextDisabled,
    });
  };

  const handleUpdateFlagValue = (key: string, active: boolean, value: string) => {
    if (active) {
      onChange({
        ...config,
        flags: { ...config.flags, [key]: value },
      });
    } else {
      onChange({
        ...config,
        disabledFlags: { ...(config.disabledFlags || {}), [key]: value },
      });
    }
  };

  const handleToggleRow = (key: string, currentlyActive: boolean, value: string) => {
    const nextFlags = { ...config.flags };
    const nextDisabled = { ...(config.disabledFlags || {}) };
    if (currentlyActive) {
      delete nextFlags[key];
      nextDisabled[key] = value;
    } else {
      delete nextDisabled[key];
      nextFlags[key] = value;
    }
    onChange({ ...config, flags: nextFlags, disabledFlags: nextDisabled });
  };

  const handleRemoveRow = (key: string) => {
    const nextFlags = { ...config.flags };
    const nextDisabled = { ...(config.disabledFlags || {}) };
    delete nextFlags[key];
    delete nextDisabled[key];
    onChange({ ...config, flags: nextFlags, disabledFlags: nextDisabled });
  };

  const handleClearAll = () => {
    onChange({ ...config, flags: {}, disabledFlags: {} });
  };

  const handleImportJson = async (file?: File) => {
    if (!file) return;
    setImportError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setImportError('Expected a JSON object of FastFlag key-value pairs.');
        return;
      }
      const nextFlags = { ...config.flags };
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          nextFlags[k] = String(v);
        }
      }
      onChange({ ...config, flags: nextFlags });
    } catch {
      setImportError('Invalid JSON file. Could not parse FastFlags.');
    }
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(config.flags, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'flint_custom_fflags.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeCount = Object.keys(config.flags).length;

  return (
    <section
      aria-labelledby="custom-fflags-heading"
      className="rounded-xl bg-[#161618] border border-white/[0.08] p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 id="custom-fflags-heading" className="text-sm font-semibold text-white">
              Custom FFlags (LIVE EDITING)
            </h2>
            {config.enabled && (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] font-mono text-emerald-300">
                <CheckCircle2 className="w-3 h-3" />
                Live ({activeCount})
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-400 mt-1">
            Syncs <span className="font-mono text-zinc-300">ClientAppSettings.json</span> &amp; reloads live every 2s via <span className="font-mono text-zinc-300">DFIntSecondsBetweenDynamicVariableReloading=2</span>.
          </p>
        </div>

        <button
          type="button"
          data-testid="toggle-custom-fflags-btn"
          onClick={handleToggleMaster}
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
            config.enabled
              ? 'bg-emerald-600 hover:bg-emerald-500 border-emerald-500 text-white'
              : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/40 text-amber-200'
          }`}
        >
          {!config.enabled && <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />}
          {config.enabled ? 'Disable Custom FFlags' : 'Enable Custom FFlags'}
        </button>
      </div>

      {/* Prominent Yellow Fleasion-Style Risk Warning */}
      <div className="flex items-start gap-3 rounded-lg bg-amber-500/10 border border-amber-500/30 px-3.5 py-2.5 text-xs text-amber-200">
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong className="font-semibold text-amber-100">Account Safety Warning:</strong>{' '}
          Non-allowlisted FastFlags are no longer permitted by Roblox and may lead to account moderation or bans. Disabled by default — use at your own risk. Flint is not responsible for any bans or restrictions resulting from custom FastFlags.
        </p>
      </div>

      {config.enabled ? (
        <div className="space-y-3 pt-1">
          {/* Quick Presets */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-zinc-400 mr-1">Quick Presets:</span>
            {QUICK_FFLAG_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => handleApplyPreset(preset.key, preset.value)}
                className="px-2.5 py-1 rounded-md bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 cursor-pointer"
              >
                {preset.label}
              </button>
            ))}
          </div>

          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search FFlags by name or value..."
                className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.1] pl-8 pr-3 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-400"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => handleImportJson(e.target.files?.[0])}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-zinc-300" />
                Import JSON
              </button>
              <button
                type="button"
                onClick={handleExportJson}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-zinc-400" />
                Export JSON
              </button>
              {allFlagRows.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-red-950/60 border border-white/[0.08] text-xs font-medium text-zinc-300 hover:text-red-200 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear All
                </button>
              )}
            </div>
          </div>

          {importError && (
            <div className="text-xs text-red-300 bg-red-950/40 border border-red-500/30 rounded-lg px-3 py-2">
              {importError}
            </div>
          )}

          {/* Add Flag Form */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              type="text"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
              placeholder="Flag Name (e.g. DFIntTaskSchedulerTargetFps)"
              className="sm:col-span-6 rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-400"
            />
            <input
              type="text"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAddFlag();
              }}
              placeholder="Value (True / False / 240)"
              className="sm:col-span-4 rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-400"
            />
            <button
              type="button"
              onClick={handleAddFlag}
              className="sm:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-100 hover:bg-white text-xs font-semibold text-zinc-950 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Flag
            </button>
          </div>

          {/* Live Flag List */}
          <div className="rounded-lg border border-white/[0.08] bg-[#0D0D0F] divide-y divide-white/[0.06] max-h-64 overflow-y-auto">
            {allFlagRows.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs font-mono text-zinc-500">
                No custom FFlags configured yet. Add a flag above or import JSON.
              </div>
            ) : (
              allFlagRows.map((row) => (
                <div
                  key={row.key}
                  className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => handleToggleRow(row.key, row.active, row.value)}
                    className={`px-2 py-0.5 rounded font-mono text-[11px] font-medium cursor-pointer shrink-0 ${
                      row.active
                        ? 'bg-zinc-100 text-zinc-950 font-semibold'
                        : 'bg-[#1E1E22] text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {row.active ? 'ON' : 'OFF'}
                  </button>
                  <span className="font-mono text-zinc-200 truncate flex-1 min-w-[160px]">
                    {row.key}
                  </span>
                  <input
                    type="text"
                    value={row.value}
                    aria-label={`Value for ${row.key}`}
                    onChange={(e) => handleUpdateFlagValue(row.key, row.active, e.target.value)}
                    className="w-36 rounded bg-[#161618] border border-white/[0.1] px-2.5 py-1 text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-400"
                  />
                  <button
                    type="button"
                    aria-label={`Remove ${row.key}`}
                    onClick={() => handleRemoveRow(row.key)}
                    className="p-1 rounded hover:bg-red-950/60 text-zinc-400 hover:text-red-300 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-lg bg-[#0D0D0F] border border-white/[0.06] px-4 py-3 text-xs text-zinc-400">
          Custom FFlags (LIVE EDITING) is currently <span className="text-zinc-200 font-medium">disabled</span>. Click <span className="text-amber-300 font-medium">Enable Custom FFlags</span> above after reviewing the 10-second risk disclosure to inject live flags.
        </div>
      )}

      {/* Fleasion-Style 10-Second Locked Risk Warning Dialog */}
      {warningOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-fflag-warning-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-[#161618] border border-amber-500/40 p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-amber-500/15 border border-amber-500/40 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-amber-400" />
                </div>
                <div>
                  <h3 id="custom-fflag-warning-title" className="text-base font-semibold text-white">
                    Custom FFlags Risk Warning
                  </h3>
                  <p className="text-xs text-amber-300 mt-0.5">
                    Read carefully before continuing
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close warning dialog"
                onClick={() => setWarningOpen(false)}
                className="p-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-lg bg-[#0D0D0F] border border-amber-500/25 p-3.5 text-xs text-zinc-200 space-y-2 leading-relaxed">
              <p>
                Roblox restricts non-allowlisted FastFlags and actively monitors client configuration changes. Using custom FFlags (including live editing via ClientSettings proxy) can result in <strong className="text-amber-300 font-semibold">account warnings, suspensions, or permanent bans</strong>.
              </p>
              <p className="text-zinc-300">
                By enabling <strong className="text-white">Custom FFlags (LIVE EDITING)</strong>, you acknowledge these risks and agree that <strong className="text-white">Flint accepts zero responsibility or liability</strong> for any account actions.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setWarningOpen(false)}
                className="px-3.5 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.1] text-xs font-medium text-zinc-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-fflags-risk-btn"
                disabled={countdown > 0}
                onClick={handleAcceptWarning}
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  countdown > 0
                    ? 'bg-zinc-800 border border-white/[0.08] text-zinc-400 cursor-not-allowed'
                    : 'bg-amber-500 hover:bg-amber-400 text-zinc-950 cursor-pointer'
                }`}
              >
                {countdown > 0 && <Lock className="w-3.5 h-3.5" />}
                {countdown > 0 ? `I accept the risk (${countdown}s)` : 'I accept the risk'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
