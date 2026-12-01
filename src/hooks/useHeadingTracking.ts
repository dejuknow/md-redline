import {
  useState,
  useEffect,
  useRef,
  useCallback,
  type RefObject,
  type MutableRefObject,
} from 'react';
import type { MarkdownViewerHandle, TocHeading } from '../components/MarkdownViewer';

export function useHeadingTracking(
  containerRef: RefObject<HTMLDivElement | null>,
  viewerRef: RefObject<MarkdownViewerHandle | null>,
  html: string,
): {
  tocHeadings: TocHeading[];
  activeHeadingId: string | null;
  setActiveHeadingId: (id: string | null) => void;
  spyDisabledRef: MutableRefObject<boolean>;
  scrollSpyRafRef: MutableRefObject<number>;
  resumeSpy: () => void;
} {
  const [tocHeadings, setTocHeadings] = useState<TocHeading[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const spyDisabledRef = useRef(false);
  const scrollSpyRafRef = useRef(0);
  const runSpyRef = useRef<() => void>(() => {});

  // A heading click holds its highlight (spyDisabledRef) until the reader
  // moves on. Back and Forward move them without any input on the page (a
  // swipe, the desktop Go menu), so they call this to let the spy read where
  // the move lands.
  const resumeSpy = useCallback(() => {
    spyDisabledRef.current = false;
    runSpyRef.current();
  }, []);

  // Extract headings from rendered HTML
  useEffect(() => {
    const headings = viewerRef.current?.getHeadings() ?? [];
    setTocHeadings(headings);
  }, [html, viewerRef]);

  // Track active heading based on scroll position
  useEffect(() => {
    const scrollEl = containerRef.current;
    if (!scrollEl || tocHeadings.length === 0) return;
    const ids = tocHeadings.map((h) => h.id);

    const runSpy = () => {
      cancelAnimationFrame(scrollSpyRafRef.current);
      scrollSpyRafRef.current = requestAnimationFrame(() => {
        const containerTop = scrollEl.getBoundingClientRect().top;
        const firstVisibleThreshold = scrollEl.clientHeight * 0.6;

        let lastAboveFoldId: string | null = null;
        let firstVisibleId: string | null = null;
        let firstVisibleTop = Infinity;
        for (const id of ids) {
          const el = scrollEl.querySelector(`#${CSS.escape(id)}`) as HTMLElement | null;
          if (!el) continue;
          const elTop = el.getBoundingClientRect().top - containerTop;
          if (elTop <= 0) {
            lastAboveFoldId = id;
          } else if (elTop < firstVisibleTop) {
            firstVisibleTop = elTop;
            firstVisibleId = id;
          }
        }

        const activeId =
          firstVisibleId !== null && firstVisibleTop < firstVisibleThreshold
            ? firstVisibleId
            : (lastAboveFoldId ?? firstVisibleId);
        setActiveHeadingId(activeId);
      });
    };
    runSpyRef.current = runSpy;

    const onScroll = () => {
      cancelAnimationFrame(scrollSpyRafRef.current);
      if (spyDisabledRef.current) return;
      runSpy();
    };

    // Any new input ends a heading click's hold: a wheel or touch, a key
    // (Page Down, a shortcut, Back), a press anywhere (the scrollbar, a
    // comment card, a link). A click on another heading takes the hold
    // again in its own handler, which runs after the press.
    const onManualScroll = () => {
      spyDisabledRef.current = false;
    };

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    scrollEl.addEventListener('wheel', onManualScroll, { passive: true });
    scrollEl.addEventListener('touchstart', onManualScroll, { passive: true });
    document.addEventListener('keydown', onManualScroll, true);
    document.addEventListener('pointerdown', onManualScroll, true);
    runSpy();
    return () => {
      scrollEl.removeEventListener('scroll', onScroll);
      scrollEl.removeEventListener('wheel', onManualScroll);
      scrollEl.removeEventListener('touchstart', onManualScroll);
      document.removeEventListener('keydown', onManualScroll, true);
      document.removeEventListener('pointerdown', onManualScroll, true);
      runSpyRef.current = () => {};
      cancelAnimationFrame(scrollSpyRafRef.current);
    };
  }, [tocHeadings, containerRef]);

  return {
    tocHeadings,
    activeHeadingId,
    setActiveHeadingId,
    spyDisabledRef,
    scrollSpyRafRef,
    resumeSpy,
  };
}
