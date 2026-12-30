import { useAuthorColor } from '../contexts/AuthorColorsContext';

interface Props {
  author: string;
  /**
   * Whether mdr's own stamp says an agent wrote this (`agentInitiated` on a
   * comment, `agent` on a reply). Never a guess from the name: an entry with
   * no stamp keeps the dot.
   */
  agent: boolean;
  /** `md` beside a comment's byline, `sm` beside a reply's. */
  size: 'sm' | 'md';
  /**
   * For a mark in a row of marks beside text that names the authors: no slot
   * around it, and nothing for a screen reader to say.
   */
  bare?: boolean;
}

/**
 * The mark beside an author's name: a dot for a person, a robot for an agent.
 * Shape carries the role and color only tells authors apart, since past eight
 * authors a person and an agent can share one.
 */
export function AuthorMark({ author, agent, size, bare = false }: Props) {
  const color = useAuthorColor(author);
  const mark = agent ? (
    // The robot on the Hand off button, solid and without its mouth and ears,
    // which blur at this size.
    <svg
      className={size === 'md' ? 'w-[13px] h-[13px] shrink-0' : 'w-[11px] h-[11px] shrink-0'}
      viewBox="0 0 24 24"
      fill={color}
      data-author-mark="agent"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M10.9 0h2.2v4H18a4 4 0 0 1 4 4v11a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4h4.9zM8 10.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6zm8 0a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6z"
      />
    </svg>
  ) : (
    <span
      className={`inline-block rounded-full shrink-0 ${size === 'md' ? 'w-2.5 h-2.5' : 'w-2 h-2'}`}
      style={{ backgroundColor: color }}
      data-author-mark="person"
    />
  );
  if (bare) return mark;
  // One width for both marks, so the names line up down a thread.
  return (
    <span
      className={`inline-flex items-center justify-center shrink-0 ${size === 'md' ? 'w-[13px]' : 'w-[11px]'}`}
      title={agent ? `${author} (agent)` : author}
      {...(agent ? { role: 'img', 'aria-label': 'Agent' } : {})}
    >
      {mark}
    </span>
  );
}
