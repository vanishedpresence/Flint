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
      className="fl-panel p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 id="custom-fflags-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Custom FFlags (Live Editing)
            </h2>
            {config.enabled && (
              <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-[#5ce0a0]">
                <CheckCircle2 className="w-3 h-3" />
                Live · {activeCount}
              </span>
            )}
          </div>
          <p className="text-xs text-[var(--fl-muted)] mt-1">
            Syncs <span className="font-mono text-[var(--fl-text-secondary)]">ClientAppSettings.json</span> and reloads every 2s via <span className="font-mono text-[var(--fl-text-secondary)]">DFIntSecondsBetweenDynamicVariableReloading=2</span>.
          </p>
        </div>

        <button
          type="button"
          data-testid="toggle-custom-fflags-btn"
          onClick={handleToggleMaster}
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
            config.enabled
              ? 'bg-[#5ce0a0]/[0.14] hover:bg-[#5ce0a0]/[0.22] border-[#5ce0a0]/35 text-[#9eecc5]'
              : 'bg-[#e6b450]/[0.1] hover:bg-[#e6b450]/[0.16] border-[#e6b450]/30 text-[#f0cf88]'
          }`}
        >
          {!config.enabled && <AlertTriangle className="w-3.5 h-3.5 text-[#e6b450]" />}
          {config.enabled ? 'Disable Custom FFlags' : 'Enable Custom FFlags'}
        </button>
      </div>

      {/* Subtle amber safety notice */}
      <div className="flex items-start gap-2.5 rounded-lg bg-[#e6b450]/[0.06] border border-[#e6b450]/20 px-3.5 py-2.5 text-xs text-[#e8cf97]">
        <AlertTriangle className="w-4 h-4 text-[#e6b450] shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong className="font-semibold text-[#f5e1b5]">Account Safety Warning:</strong>{' '}
          Non-allowlisted FastFlags are no longer permitted by Roblox and may lead to account moderation or bans. Disabled by default — use at your own risk. Flint is not responsible for any bans or restrictions resulting from custom FastFlags.
        </p>
      </div>

      {config.enabled ? (
        <div className="space-y-3 pt-1">
          {/* Quick Presets */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-[var(--fl-muted)] mr-1">Quick Presets:</span>
            {QUICK_FFLAG_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => handleApplyPreset(preset.key, preset.value)}
                className="fl-btn-secondary px-2.5 py-1 text-xs cursor-pointer"
              >
                {preset.label}
              </button>
            ))}
          </div>

          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-[var(--fl-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search FFlags by name or value..."
                className="fl-input w-full pl-8 pr-3 py-1.5 text-xs font-mono"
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
                className="fl-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
                Import JSON
              </button>
              <button
                type="button"
                onClick={handleExportJson}
                className="fl-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                Export JSON
              </button>
              {allFlagRows.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="fl-btn-ghost inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs hover:text-rose-300 hover:border-rose-400/30 hover:bg-rose-500/10 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear All
                </button>
              )}
            </div>
          </div>

          {importError && (
            <div className="text-xs text-rose-200 bg-rose-500/10 border border-rose-400/25 rounded-lg px-3 py-2">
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
              className="fl-input sm:col-span-6 px-3 py-1.5 text-xs font-mono"
            />
            <input
              type="text"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAddFlag();
              }}
              placeholder="Value (True / False / 240)"
              className="fl-input sm:col-span-4 px-3 py-1.5 text-xs font-mono"
            />
            <button
              type="button"
              onClick={handleAddFlag}
              className="fl-btn-primary sm:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Flag
            </button>
          </div>

          {/* Live Flag List */}
          <div className="border-t border-[var(--fl-rim)] divide-y divide-[var(--fl-rim)] max-h-64 overflow-y-auto">
            {allFlagRows.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs font-mono text-[var(--fl-muted)]">
                No custom FFlags configured yet. Add a flag above or import JSON.
              </div>
            ) : (
              allFlagRows.map((row) => (
                <div
                  key={row.key}
                  className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 py-2 px-1 text-xs hover:bg-[rgba(220,230,255,0.025)] transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => handleToggleRow(row.key, row.active, row.value)}
                    className={`px-2 py-0.5 rounded font-mono text-[11px] font-medium cursor-pointer shrink-0 border transition-colors ${
                      row.active
                        ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                        : 'bg-transparent border-[var(--fl-rim)] text-[var(--fl-muted)] hover:text-[var(--fl-text-secondary)]'
                    }`}
                  >
                    {row.active ? 'ON' : 'OFF'}
                  </button>
                  <span className="font-mono text-[var(--fl-text)] truncate flex-1 min-w-[160px]">
                    {row.key}
                  </span>
                  <input
                    type="text"
                    value={row.value}
                    aria-label={`Value for ${row.key}`}
                    onChange={(e) => handleUpdateFlagValue(row.key, row.active, e.target.value)}
                    className="fl-input w-36 px-2.5 py-1 text-xs font-mono"
                  />
                  <button
                    type="button"
                    aria-label={`Remove ${row.key}`}
                    onClick={() => handleRemoveRow(row.key)}
                    className="p-1.5 rounded-md hover:bg-rose-500/15 text-[var(--fl-muted)] hover:text-rose-300 cursor-pointer shrink-0 transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="border-t border-[var(--fl-rim)] pt-3 text-xs text-[var(--fl-muted)]">
          Custom FFlags (Live Editing) is currently <span className="text-[var(--fl-text)] font-medium">disabled</span>. Click <span className="text-[#f0cf88] font-medium">Enable Custom FFlags</span> above after reviewing the 10-second risk disclosure to inject live flags.
        </div>
      )}

      {/* 10-Second Locked Risk Warning Dialog */}
      {warningOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="custom-fflag-warning-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#06070b]/80 backdrop-blur-sm p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-[#141620] border border-[var(--fl-rim-strong)] p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-[#e6b450]/[0.12] border border-[#e6b450]/30 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4.5 h-4.5 text-[#e6b450]" />
                </div>
                <div>
                  <h3 id="custom-fflag-warning-title" className="text-base font-semibold text-[var(--fl-text)]">
                    Custom FFlags Risk Warning
                  </h3>
                  <p className="text-xs text-[#f0cf88] mt-0.5">
                    Read carefully before continuing
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close warning dialog"
                onClick={() => setWarningOpen(false)}
                className="p-1.5 rounded-lg text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-[rgba(220,230,255,0.06)] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] p-3.5 text-xs text-[var(--fl-text-secondary)] space-y-2 leading-relaxed">
              <p>
                Roblox restricts non-allowlisted FastFlags and actively monitors client configuration changes. Using custom FFlags (including live editing via ClientSettings proxy) can result in <strong className="text-[#f0cf88] font-semibold">account warnings, suspensions, or permanent bans</strong>.
              </p>
              <p>
                By enabling <strong className="text-[var(--fl-text)]">Custom FFlags (LIVE EDITING)</strong>, you acknowledge these risks and agree that <strong className="text-[var(--fl-text)]">Flint accepts zero responsibility or liability</strong> for any account actions.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setWarningOpen(false)}
                className="fl-btn-secondary px-3.5 py-2 text-xs cursor-pointer"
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
                    ? 'bg-[var(--fl-raised)] border border-[var(--fl-rim)] text-[var(--fl-muted)] cursor-not-allowed'
                    : 'bg-[#e6b450] hover:bg-[#efc367] text-[#1a1306] cursor-pointer'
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
