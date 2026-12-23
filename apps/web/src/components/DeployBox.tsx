import { ArrowRight } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router';
import { useT } from '../lib/i18n.js';

/** The front page's way in: whatever is typed here is carried to the New page, which reads it. */
export function DeployBox() {
  const t = useT();
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const go = (e: FormEvent) => {
    e.preventDefault();
    navigate('/new', { state: { from: text } });
  };
  return (
    <form onSubmit={go} className="flex max-w-2xl items-center rounded-xl bg-surface p-1.5 ring-1 ring-line transition-shadow focus-within:ring-2 focus-within:ring-accent">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={t('What do you want to deploy?')}
        placeholder={t('Repository address, image name or app')}
        autoComplete="off"
        spellCheck={false}
        className="h-11 min-w-0 flex-1 bg-transparent! px-3 text-base text-ink outline-none placeholder:text-faint"
      />
      <button type="submit" className="flex h-11 items-center gap-2 rounded-lg bg-accent px-4 font-semibold text-on-accent transition hover:brightness-110 active:scale-[.98]">
        {t('Deploy')} <ArrowRight size={17} />
      </button>
    </form>
  );
}
