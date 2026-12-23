import { useExperienceMode } from '../lib/mode.js';
import { useT } from '../lib/i18n.js';
import { SlidersHorizontal, Sparkles } from 'lucide-react';
import { cn } from './ui.js';

/** Shows which view is on; a click changes to the other one, and the hint says what that does. */
export function ModeToggle({ className }: { className?: string }) {
  const t = useT();
  const { isAdvanced, toggleMode } = useExperienceMode();
  const Icon = isAdvanced ? SlidersHorizontal : Sparkles;

  return (
    <button
      type="button"
      onClick={toggleMode}
      title={
        isAdvanced
          ? t('Every page and option is shown. Click for the simple view, which hides the ones most people never need.')
          : t('Only what most people need is shown. Click for the advanced view with every page and option.')
      }
      className={cn(
        'inline-flex select-none items-center gap-1.5 rounded-lg bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-slate-400 transition hover:bg-white/[0.08] hover:text-slate-200',
        className,
      )}
    >
      <Icon size={13} className={isAdvanced ? 'text-amber-300' : 'text-emerald-300'} />
      {isAdvanced ? t('Advanced View') : t('Simple View')}
    </button>
  );
}
