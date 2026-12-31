import type { ElsewhereFile } from '../lib/elsewhere-in-review';

/**
 * After a file's comment list: which other files of its review still have open
 * comments (#504). A click goes to the first one there.
 */
export function ElsewhereInReview({
  files,
  onOpen,
}: {
  files: readonly ElsewhereFile[];
  onOpen: (path: string) => void;
}) {
  if (files.length === 0) return null;
  const total = files.reduce((sum, f) => sum + (typeof f.open === 'number' ? f.open : 0), 0);
  return (
    <section
      aria-label="Elsewhere in this review"
      data-elsewhere-in-review
      className="pt-3 text-xs text-content-muted"
    >
      <div className="flex justify-between gap-2 px-0.5 pb-1.5">
        <span>Elsewhere in this review</span>
        {total > 0 && <span className="whitespace-nowrap">{total} open</span>}
      </div>
      {files.map(({ path, name, folder, open }) => {
        const [shown, spoken] =
          open === 'closed'
            ? ['Tab closed', 'tab closed']
            : open === 'unread'
              ? ['Could not be read', 'could not be read']
              : [open, `${open} open comment${open === 1 ? '' : 's'}`];
        return (
          <button
            key={path}
            type="button"
            title={path}
            aria-label={`${name}${folder ? ` in ${folder}` : ''}, ${spoken}`}
            // Reaches past the cards' edges, so its text lines up with the heading's.
            className="-mx-1.5 px-2 h-7 w-[calc(100%+0.75rem)] flex items-center gap-1.5 rounded-md text-left hover:bg-tint transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            onClick={() => onOpen(path)}
          >
            <span className="min-w-0 truncate text-content">{name}</span>
            {folder && <span className="min-w-0 max-w-[96px] shrink-[100] truncate">{folder}</span>}
            <span className="ml-auto whitespace-nowrap">{shown}</span>
          </button>
        );
      })}
    </section>
  );
}
