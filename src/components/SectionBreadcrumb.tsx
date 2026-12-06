import { useEffect, useState } from 'react';
import type { TocHeading } from './MarkdownViewer';

interface Props {
  chain: TocHeading[];
  containerRef: React.RefObject<HTMLElement | null>;
  onJump: (id: string) => void;
  /** Test hook: start visible without scrolling (jsdom cannot scroll). */
  initialVisible?: boolean;
  /** Elements to treat as headings; defaults to h1..h6. */
  headingSelector?: string;
  /** With a virtualized document, no heading element in the DOM means it scrolled out of the rendered window. */
  absentMeansScrolled?: boolean;
  /** Placement classes from the host (App floats it over the document). */
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Breadcrumb naming the current section once the reader scrolls past the
 * first heading. Drawn as a pill floating over the top of the document; the
 * host places it. Content comes from headingChain; this component only owns
 * the scrolled visibility check and rendering.
 */
export function SectionBreadcrumb({
  chain,
  containerRef,
  onJump,
  initialVisible = false,
  headingSelector,
  absentMeansScrolled,
  className = '',
  style,
}: Props) {
  const [scrolled, setScrolled] = useState(initialVisible);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const first = el.querySelector(headingSelector ?? 'h1, h2, h3, h4, h5, h6');
        if (!first) {
          setScrolled(Boolean(absentMeansScrolled));
          return;
        }
        const containerTop = el.getBoundingClientRect().top;
        const firstRect = first.getBoundingClientRect();
        const firstBottom = firstRect.bottom - containerTop;
        // The editor keeps only a window of lines in the DOM: when every
        // heading above the viewport has been dropped, the first one it
        // finds sits below the viewport, which also means scrolled past.
        const firstBelowView =
          Boolean(absentMeansScrolled) && firstRect.top - containerTop > el.clientHeight;
        setScrolled(firstBottom < 0 || firstBelowView);
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => {
      el.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(raf);
    };
  }, [containerRef, headingSelector, absentMeansScrolled]);

  if (!scrolled || chain.length === 0) return null;

  return (
    <div
      data-section-breadcrumb
      className={`breadcrumb-enter flex items-center gap-1 min-w-0 max-w-full h-7 px-3 rounded-full border border-border bg-surface shadow-sm ${className}`}
      style={style}
    >
      {chain.map((h, i) => (
        <span key={h.id} className="flex items-center gap-1 min-w-0">
          {i > 0 && <span className="text-content-faint text-[13px] shrink-0">&rsaquo;</span>}
          <button
            type="button"
            onClick={() => onJump(h.id)}
            title={h.text}
            className="text-[13px] text-content-secondary hover:text-content truncate max-w-[28ch] cursor-pointer transition-colors"
          >
            {h.text}
          </button>
        </span>
      ))}
    </div>
  );
}
