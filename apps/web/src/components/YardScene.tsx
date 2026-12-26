import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useMediaQuery } from '../lib/useMediaQuery.js';
import { useTheme } from '../lib/theme.js';
import type { Yard, YardColors } from '../scene/yard.js';
import { spreadNames, type YardLink, type YardNode } from '../scene/yardLayout.js';
import { cn } from './ui.js';

export interface YardItem extends YardNode {
  name: string;
  /** Read out with the name: "storefront, running". */
  status: string;
  to?: string;
}

/** The theme's own colours, read from the page so an accent change reaches the scene. */
function readColors(theme: string): YardColors {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    ground: read('--nd-yard-ground', '#152238'),
    line: read('--nd-yard-line', '#22324e'),
    live: read('--nd-yard-live', '#2fb5aa'),
    busy: read('--nd-yard-busy', '#e8a33d'),
    bad: read('--nd-yard-bad', '#e0485a'),
    asleep: read('--nd-yard-asleep', '#3f5f97'),
    off: read('--nd-yard-off', '#54637c'),
    database: read('--nd-yard-database', '#5b7fd6'),
    light: theme === 'light',
  };
}

/**
 * The server as a container yard. The canvas is a picture; every name on it
 * is a real link above the canvas, so a keyboard or a screen reader gets the
 * same list. Without WebGL the `fallback` stands in its place. three.js is
 * fetched here, not with the shell.
 */
export function YardScene({ items, links, label, className, fallback = null, showNames = true }: {
  items: YardItem[];
  links: YardLink[];
  label: string;
  className?: string;
  fallback?: ReactNode;
  showNames?: boolean;
}) {
  const { theme, accent } = useTheme();
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const yardRef = useRef<Yard | null>(null);
  const tags = useRef(new Map<string, HTMLElement>());
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const latest = useRef({ items, links });
  useLayoutEffect(() => { latest.current = { items, links }; });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let gone = false;
    let observer: ResizeObserver | null = null;
    if (typeof WebGL2RenderingContext === 'undefined') {
      setFailed(true);
      return;
    }
    /* v8 ignore start -- WebGL: jsdom has none. The browser journeys draw it; yardLayout.test.ts covers the plan. */
    import('../scene/yard.js').then(({ createYard }) => {
      if (gone) return;
      const yard = createYard({
        canvas,
        colors: readColors(document.documentElement.dataset['theme'] ?? 'dark'),
        still,
        // The first call comes with the first picture: the names have their places from then on.
        onPlace: (places) => {
          setReady(true);
          const heights = spreadNames([...places].map(([key, { x, y }]) => ({ key, x, y, width: tags.current.get(key)?.offsetWidth ?? 0 })));
          for (const [key, place] of places) {
            const tag = tags.current.get(key);
            if (tag) tag.style.transform = `translate(${place.x.toFixed(1)}px, ${heights.get(key)!.toFixed(1)}px) translate(-50%, -100%)`;
          }
        },
      });
      yardRef.current = yard;
      yard.update(latest.current.items, latest.current.links);
      observer = new ResizeObserver(() => yard.resize());
      observer.observe(canvas);
    }).catch(() => { if (!gone) setFailed(true); });
    return () => {
      gone = true;
      observer?.disconnect();
      yardRef.current?.dispose();
      yardRef.current = null;
      setReady(false);
    };
    /* v8 ignore stop */
  }, [still]);

  useEffect(() => { yardRef.current?.update(items, links); }, [items, links]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the accent changes the variables readColors reads.
  useEffect(() => {
    // The provider writes the theme on <html> in its own effect, after this one.
    const later = requestAnimationFrame(() => yardRef.current?.setColors(readColors(theme)));
    return () => cancelAnimationFrame(later);
  }, [theme, accent]);

  if (failed) return <>{fallback}</>;
  return (
    <div
      className={cn('relative overflow-hidden', className)}
      onPointerMove={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        yardRef.current?.point({ x: ((e.clientX - box.left) / box.width) * 2 - 1, y: ((e.clientY - box.top) / box.height) * 2 - 1 });
      }}
      onPointerLeave={() => yardRef.current?.point(null)}
    >
      <div aria-hidden="true" className={cn('absolute inset-0 transition-opacity duration-700', ready ? 'opacity-100' : 'opacity-0')}>
        <canvas ref={canvasRef} className="h-full w-full" />
      </div>
      {showNames && (
        <ul aria-label={label} className={cn('transition-opacity duration-700', ready ? 'opacity-100' : 'opacity-0')}>
          {items.map((item) => (
            <li
              key={item.key}
              ref={(el) => { if (el) tags.current.set(item.key, el); else tags.current.delete(item.key); }}
              // On a phone the names would cover each other: only what needs a look keeps its own.
              className={cn('absolute left-0 top-0 will-change-transform', item.state !== 'bad' && item.state !== 'busy' && 'max-md:opacity-0 max-md:focus-within:opacity-100')}
            >
              <YardTag item={item} onMark={(on) => yardRef.current?.mark(on ? item.key : null)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function YardTag({ item, onMark }: { item: YardItem; onMark: (on: boolean) => void }) {
  const body = (
    <>
      <span aria-hidden="true" className={cn('h-1.5 w-1.5 shrink-0 rounded-full', LAMP[item.state])} />
      <span className="max-w-32 truncate">{item.name}</span>
      <span className="sr-only">, {item.status}</span>
    </>
  );
  const look = 'flex items-center gap-1.5 rounded-md bg-tag px-2 py-0.5 text-xs font-medium text-ink';
  if (!item.to) return <span className={look}>{body}</span>;
  return (
    <Link
      to={item.to}
      title={item.status}
      onPointerEnter={() => onMark(true)}
      onPointerLeave={() => onMark(false)}
      onFocus={() => onMark(true)}
      onBlur={() => onMark(false)}
      className={cn(look, 'transition-colors hover:bg-accent hover:text-on-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent')}
    >
      {body}
    </Link>
  );
}

/** The lamp colour of a state, the same in the scene and in every list. */
export const LAMP: Record<YardNode['state'], string> = {
  live: 'bg-ok', busy: 'bg-busy nd-dot-busy text-busy', bad: 'bg-bad', asleep: 'bg-sleep', off: 'bg-faint',
};
