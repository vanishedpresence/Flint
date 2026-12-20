import type { MouseEvent } from 'react';
import { ExternalLink, Star, X } from 'lucide-react';
import { FLINT_GITHUB_URL, GITHUB_STAR_SCREENSHOT_URL } from '../utils/githubPrompt';
import { isTauriDesktop, openExternalUrl } from '../utils/desktopBridge';

interface GithubStarPromptProps {
  open: boolean;
  onStarred: () => void;
  onSnooze: () => void;
  onAlreadyStarred: () => void;
}

export function GithubStarPrompt({
  open,
  onStarred,
  onSnooze,
  onAlreadyStarred,
}: GithubStarPromptProps) {
  if (!open) return null;

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (isTauriDesktop()) {
      e.preventDefault();
      void openExternalUrl(FLINT_GITHUB_URL);
    }
    onStarred();
  };

  return (
    <aside
      aria-label="GitHub repository support prompt"
      data-testid="github-star-prompt"
      className="fixed bottom-4 right-4 z-50 w-[356px] max-w-[calc(100vw-2rem)] rounded-xl bg-[#151721] border border-[var(--fl-rim-strong)] shadow-2xl p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] flex items-center justify-center shrink-0">
            <img
              src="/assets/flint-logo.png"
              alt="Flint"
              className="w-4 h-4 object-contain"
            />
          </div>
          <div className="min-w-0">
            <h2 className="text-xs font-semibold text-[var(--fl-text)]">Enjoying Flint?</h2>
            <p className="text-[11px] text-[var(--fl-muted)]">Support open development on GitHub</p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss GitHub star prompt"
          onClick={onSnooze}
          className="p-1 rounded-md text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-[rgba(220,230,255,0.06)] transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <p className="text-xs leading-relaxed text-[var(--fl-text-secondary)]">
        It would be wonderful if you could leave a star on the Flint GitHub repository!
      </p>

      <a
        href={FLINT_GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleLinkClick}
        className="block rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] hover:border-[var(--fl-rim-strong)] p-2.5 transition-colors group"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-mono text-[var(--fl-text)] truncate">
              vanishedpresence/Flint
            </div>
            <div className="text-[10px] text-[var(--fl-muted)] mt-0.5 flex items-center gap-1 group-hover:text-[var(--fl-text-secondary)] transition-colors">
              <span>github.com/vanishedpresence/Flint</span>
              <ExternalLink className="w-2.5 h-2.5 shrink-0" />
            </div>
          </div>
          <img
            src={GITHUB_STAR_SCREENSHOT_URL}
            alt="GitHub Star button screenshot"
            referrerPolicy="no-referrer"
            className="h-8 w-auto rounded border border-[var(--fl-rim)] shrink-0 object-contain"
          />
        </div>
      </a>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSnooze}
            className="fl-btn-secondary px-2.5 py-1.5 text-[11px] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Maybe later
          </button>
          <button
            type="button"
            onClick={onAlreadyStarred}
            className="px-2 py-1.5 text-[11px] text-[var(--fl-muted)] hover:text-[var(--fl-text-secondary)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Already starred
          </button>
        </div>
        <a
          href={FLINT_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleLinkClick}
          className="fl-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] whitespace-nowrap shrink-0"
        >
          <Star className="w-3.5 h-3.5" />
          Star on GitHub
        </a>
      </div>
    </aside>
  );
}
