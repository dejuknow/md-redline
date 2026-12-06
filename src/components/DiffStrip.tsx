import type { DiffMark, DiffMarkPartType } from '../hooks/useDiffMarks';

/** The diff blocks' own edge colors, so a mark reads as the block it points to. */
const PART_COLOR: Record<DiffMarkPartType, string> = {
  removed: 'var(--color-diff-removed-text)',
  added: 'var(--color-diff-added-text)',
};

/** The smallest a part draws, so a one-word edit still shows and takes a click. */
const MIN_PART_PX = 3;

interface Props {
  marks: DiffMark[];
  onJump: (index: number) => void;
}

/**
 * The diff's overview ruler, in the density strip's place while the diff
 * shows: one mark per change, as tall as the change, red over green for a
 * rewrite. Purely presentational; geometry comes from useDiffMarks.
 */
export function DiffStrip({ marks, onJump }: Props) {
  if (marks.length === 0) return null;
  return (
    <div
      data-diff-strip
      className="absolute inset-y-0 z-10 pointer-events-none"
      style={{ right: 14, width: 10 }}
    >
      <div
        aria-hidden
        className="absolute inset-y-2 left-1/2 -translate-x-1/2 w-[3px] rounded-full"
        style={{ background: 'var(--theme-border-subtle)', opacity: 0.4 }}
      />
      {marks.map((m) => {
        const topPct = (m.y01 * 100).toFixed(3);
        const heightPct = (m.h01 * 100).toFixed(3);
        const minPx = MIN_PART_PX * m.parts.length;
        return (
          <button
            key={m.index}
            type="button"
            data-diff-mark-index={m.index}
            // jsdom drops declarations using min()/max(), so tests read the
            // position here, as DensityStrip does.
            data-mark-top-pct={topPct}
            title={m.label}
            aria-label={m.label}
            onClick={() => onJump(m.index)}
            className="absolute left-[2px] right-[2px] flex flex-col pointer-events-auto cursor-pointer opacity-80 hover:opacity-100 hover:scale-x-150 focus-visible:opacity-100 focus-visible:scale-x-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 transition-[opacity,transform]"
            style={{
              top: `min(${topPct}%, calc(100% - ${minPx}px))`,
              height: `max(${heightPct}%, ${minPx}px)`,
            }}
          >
            {m.parts.map((p, i) => (
              <span
                key={i}
                data-diff-mark-part={p.type}
                className="block w-full rounded-[1px]"
                style={{
                  flex: `${Math.max(p.height, 1)} 1 0px`,
                  minHeight: MIN_PART_PX,
                  backgroundColor: PART_COLOR[p.type],
                }}
              />
            ))}
          </button>
        );
      })}
    </div>
  );
}
