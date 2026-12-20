import { useRef, useState } from 'react';
import {
  Check,
  Download,
  Layers,
  Pencil,
  Plus,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { FlintProfile } from '../types/studio';
import { ANIMATED_SKY_PRESETS } from '../utils/skyShaders';
import { INITIAL_ARENA_TEXTURES } from '../utils/rivalsColorShift';

interface ProfilesModalProps {
  open: boolean;
  onClose: () => void;
  profiles: FlintProfile[];
  activeProfileId: string;
  lastSavedAt: string | null;
  onSelectProfile: (id: string) => void;
  onSaveCurrentProfile: () => void;
  onAddProfile: (name: string, copyCurrent: boolean) => void;
  onRenameProfile: (id: string, nextName: string) => void;
  onDeleteProfile: (id: string) => void;
  onExportProfile: (id: string) => void;
  onImportProfileJson: (rawJson: string) => { ok: boolean; message: string };
}

function summarizeProfile(profile: FlintProfile): string {
  const sky = profile.data.skybox;
  const skyLabel =
    sky.enabled && sky.source !== 'none' && sky.shaderId !== 'none' ? sky.name : 'Sky: NONE';

  const texId = profile.data.activeTextureId;
  const uploadedMatch = profile.data.uploadedTextures.find((t) => t.id === texId);
  const builtinMatch = INITIAL_ARENA_TEXTURES.find((t) => t.id === texId);
  const texName = uploadedMatch?.name ?? builtinMatch?.name ?? 'NONE';
  const texLabel = texId === 'none' ? 'Tex: NONE' : `Tex: ${texName}`;

  const sfxActive = profile.data.sounds.filter((s) => s.enabled && s.presetId !== 'none').length;
  const customFflagCount = profile.data.customFflags.enabled
    ? Object.keys(profile.data.customFflags.flags).length
    : 0;

  return `${skyLabel} · ${texLabel} · ${sfxActive} SFX · FOV ${profile.data.fov}${
    customFflagCount > 0 ? ` · ${customFflagCount} Live FFlags` : ''
  }`;
}

function formatSavedTime(iso: string | null): string {
  if (!iso) return 'Not saved yet';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Saved';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function ProfilesModal({
  open,
  onClose,
  profiles,
  activeProfileId,
  lastSavedAt,
  onSelectProfile,
  onSaveCurrentProfile,
  onAddProfile,
  onRenameProfile,
  onDeleteProfile,
  onExportProfile,
  onImportProfileJson,
}: ProfilesModalProps) {
  const [newName, setNewName] = useState('');
  const [copyCurrent, setCopyCurrent] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? profiles[0];

  const handleCreate = () => {
    const clean = newName.trim();
    if (!clean) {
      setFeedback({ ok: false, text: 'Enter a profile name before adding.' });
      return;
    }
    onAddProfile(clean, copyCurrent);
    setNewName('');
    setFeedback({
      ok: true,
      text: copyCurrent
        ? `Created and switched to "${clean}" from your current setup.`
        : `Created clean starter profile "${clean}".`,
    });
  };

  const handleManualSave = () => {
    onSaveCurrentProfile();
    setFeedback({
      ok: true,
      text: `Saved current workspace into "${activeProfile?.name || 'Active Profile'}".`,
    });
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const result = onImportProfileJson(text);
      setFeedback({ ok: result.ok, text: result.message });
    } catch {
      setFeedback({ ok: false, text: 'Could not read the selected profile file.' });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#06070b]/80 backdrop-blur-sm flex items-center justify-center p-4"
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="profiles-modal-title"
        className="w-full max-w-2xl rounded-xl bg-[#141620] border border-[var(--fl-rim-strong)] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-[var(--fl-rim)] flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <Layers className="w-4.5 h-4.5 text-[var(--fl-accent)] shrink-0" />
            <div className="min-w-0">
              <h2 id="profiles-modal-title" className="text-base font-semibold text-[var(--fl-text)]">
                Flint Profiles
              </h2>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                Auto-saves on every edit. Export or import <span className="font-mono text-[var(--fl-text-secondary)]">.flint.json</span> setups anytime.
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close profiles manager"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-[rgba(220,230,255,0.06)] transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Active Profile Action Bar */}
        <div className="px-5 py-3 bg-[var(--fl-panel)] border-b border-[var(--fl-rim)] flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs text-[var(--fl-muted)]">
              Active Profile: <span className="text-[var(--fl-text)] font-semibold">{activeProfile?.name}</span>
            </div>
            <div className="text-[11px] font-mono tabular-nums text-[#5ce0a0] mt-0.5">
              Auto-saved · {formatSavedTime(lastSavedAt ?? activeProfile?.updatedAt ?? null)}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleManualSave}
              className="fl-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              Save Now
            </button>

            <button
              type="button"
              onClick={() => {
                if (activeProfile) {
                  onExportProfile(activeProfile.id);
                  setFeedback({
                    ok: true,
                    text: `Exported "${activeProfile.name}" profile JSON.`,
                  });
                }
              }}
              className="fl-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
              Export Active
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="fl-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
              Import JSON
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.flint.json,application/json"
              aria-label="Import profile JSON file"
              className="hidden"
              onChange={(e) => {
                handleImportFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
        </div>

        {/* Create New Profile Form */}
        <div className="px-5 py-3.5 border-b border-[var(--fl-rim)] bg-[var(--fl-well)]/60 space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
            <div className="flex-1 min-w-0">
              <label htmlFor="new-profile-name" className="block text-xs font-medium text-[var(--fl-text-secondary)] mb-1">
                New Profile Name
              </label>
              <input
                id="new-profile-name"
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreate();
                }}
                placeholder={`e.g. ${ANIMATED_SKY_PRESETS[1]?.name || 'Comp'} Setup`}
                className="fl-input w-full px-3 py-1.5 text-xs"
              />
            </div>

            <button
              type="button"
              onClick={handleCreate}
              className="fl-btn-secondary inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs cursor-pointer whitespace-nowrap shrink-0 h-[32px]"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Profile
            </button>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-[var(--fl-muted)] hover:text-[var(--fl-text-secondary)] transition-colors cursor-pointer select-none">
            <input
              type="checkbox"
              checked={copyCurrent}
              onChange={(e) => setCopyCurrent(e.target.checked)}
              className="rounded"
            />
            Copy current skybox, texture, SFX, and FFlags into new profile
          </label>
        </div>

        {feedback && (
          <div
            role="status"
            className={`mx-5 mt-3 rounded-lg border px-3 py-2 text-xs flex items-center justify-between gap-2 ${
              feedback.ok
                ? 'bg-[#5ce0a0]/[0.08] border-[#5ce0a0]/25 text-[#9eecc5]'
                : 'bg-rose-500/10 border-rose-400/25 text-rose-200'
            }`}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              aria-label="Dismiss profile message"
              onClick={() => setFeedback(null)}
              className="p-0.5 rounded hover:bg-[rgba(220,230,255,0.08)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Saved Profiles List — clean hairline rows */}
        <div className="flex-1 overflow-y-auto divide-y divide-[var(--fl-rim)]">
          {profiles.map((profile) => {
            const isActive = profile.id === activeProfile?.id;
            const isEditing = editingId === profile.id;

            return (
              <div
                key={profile.id}
                className={`px-5 py-3 transition-colors ${
                  isActive
                    ? 'bg-[var(--fl-accent-soft)]'
                    : 'hover:bg-[rgba(220,230,255,0.025)]'
                }`}
              >
                {isEditing ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      aria-label={`Rename ${profile.name}`}
                      value={editDraft}
                      autoFocus
                      onChange={(e) => setEditDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && editDraft.trim()) {
                          onRenameProfile(profile.id, editDraft);
                          setEditingId(null);
                        } else if (e.key === 'Escape') {
                          setEditingId(null);
                        }
                      }}
                      className="fl-input flex-1 px-2.5 py-1 text-xs"
                    />
                    <button
                      type="button"
                      aria-label={`Confirm rename ${profile.name}`}
                      onClick={() => {
                        if (editDraft.trim()) {
                          onRenameProfile(profile.id, editDraft);
                          setEditingId(null);
                        }
                      }}
                      className="fl-btn-primary p-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Cancel rename ${profile.name}`}
                      onClick={() => setEditingId(null)}
                      className="fl-btn-secondary p-1.5 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (!isActive) {
                          onSelectProfile(profile.id);
                          setFeedback({ ok: true, text: `Switched to "${profile.name}".` });
                        }
                      }}
                      className="flex-1 min-w-0 text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-[var(--fl-text)] truncate">
                          {profile.name}
                        </span>
                        {isActive && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fl-accent)] shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-[var(--fl-accent)]" />
                            Active
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[var(--fl-muted)] truncate mt-0.5">
                        {summarizeProfile(profile)}
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        aria-label={`Export profile ${profile.name}`}
                        title={`Export ${profile.name}`}
                        onClick={() => {
                          onExportProfile(profile.id);
                          setFeedback({ ok: true, text: `Exported "${profile.name}" JSON.` });
                        }}
                        className="p-1.5 rounded-md hover:bg-[rgba(220,230,255,0.08)] text-[var(--fl-muted)] hover:text-[var(--fl-text)] transition-colors cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        aria-label={`Rename profile ${profile.name}`}
                        title={`Rename ${profile.name}`}
                        onClick={() => {
                          setEditingId(profile.id);
                          setEditDraft(profile.name);
                        }}
                        className="p-1.5 rounded-md hover:bg-[rgba(220,230,255,0.08)] text-[var(--fl-muted)] hover:text-[var(--fl-text)] transition-colors cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        disabled={profiles.length <= 1}
                        aria-label={`Delete profile ${profile.name}`}
                        title={
                          profiles.length <= 1
                            ? 'Keep at least one profile'
                            : `Delete ${profile.name}`
                        }
                        onClick={() => {
                          onDeleteProfile(profile.id);
                          setFeedback({ ok: true, text: `Deleted profile "${profile.name}".` });
                        }}
                        className="p-1.5 rounded-md hover:bg-rose-500/15 text-[var(--fl-muted)] hover:text-rose-300 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
