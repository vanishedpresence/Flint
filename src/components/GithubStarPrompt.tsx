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
      className="fixed bottom-4 right-4 z-50 w-[356px] max-w-[calc(100vw-2rem)] rounded-xl bg-[#161618] border border-white/[0.14] shadow-2xl p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[#0D0D0F] border border-white/[0.1] flex items-center justify-center shrink-0">
            <img
              src="/assets/aistudio/FlintLogo_82e5b51e.png"
              alt="Flint"
              className="w-4 h-4 object-contain"
            />
          </div>
          <div className="min-w-0">
            <h2 className="text-xs font-semibold text-white">Enjoying Flint?</h2>
            <p className="text-[11px] text-zinc-400">Support open development on GitHub</p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss GitHub star prompt"
          onClick={onSnooze}
          className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-white/[0.08] transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <p className="text-xs leading-relaxed text-zinc-300">
        It would be wonderful if you could leave a star on the Flint GitHub repository!
      </p>

      <a
        href={FLINT_GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleLinkClick}
        className="block rounded-lg bg-[#0D0D0F] border border-white/[0.08] hover:border-white/[0.2] p-2.5 transition-colors group"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-mono text-zinc-200 truncate">
              vanishedpresence/Flint
            </div>
            <div className="text-[10px] text-zinc-500 mt-0.5 flex items-center gap-1 group-hover:text-zinc-300 transition-colors">
              <span>github.com/vanishedpresence/Flint</span>
              <ExternalLink className="w-2.5 h-2.5 shrink-0" />
            </div>
          </div>
          <img
            src={GITHUB_STAR_SCREENSHOT_URL}
            alt="GitHub Star button screenshot"
            referrerPolicy="no-referrer"
            className="h-8 w-auto rounded border border-white/[0.1] shrink-0 object-contain"
          />
        </div>
      </a>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSnooze}
            className="px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-[11px] font-medium text-zinc-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Maybe later
          </button>
          <button
            type="button"
            onClick={onAlreadyStarred}
            className="px-2 py-1.5 text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Already starred
          </button>
        </div>
        <a
          href={FLINT_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleLinkClick}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-100 hover:bg-white text-[11px] font-semibold text-zinc-950 transition-colors whitespace-nowrap shrink-0"
        >
          <Star className="w-3.5 h-3.5" />
          Star on GitHub
        </a>
      </div>
    </aside>
  );
}
