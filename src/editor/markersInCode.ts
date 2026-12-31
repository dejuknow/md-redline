import {
  ChangeSet,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type ChangeDesc,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import {
  codePlacement,
  fencedCodeIn,
  isLineStart,
  markerPlacement,
  parseComments,
} from '../lib/comment-parser';
import {
  anchorRewrite,
  contextAround,
  markerData,
  markerPatternRanges,
  markerRanges,
  markersIn,
  markersKept,
  markerText,
  movedMarker,
  type Span,
} from './comments';
import { externalSync } from './sync';

/**
 * A comment on text the reader puts a code fence around (#395). The parser reads no
 * marker in code, so the comment would be gone from the page and its JSON lie open in
 * the block. Its marker goes above the block, where the one of a comment on code
 * stands, in the same transaction, so one Undo takes back both.
 *
 * A fence just opened runs on to the next one in the document, and what is between
 * comes out again as it is closed. So the place each marker had (`home`) is kept, and
 * with every edit to a fence it goes back there, or above the block that has it now.
 */
interface Moved {
  id: string;
  /** Where the marker stood, in a line of the text or on one of its own. */
  home: number;
  ownLine: boolean;
  /** Where it was put. */
  put: number;
  /** One the parser reads by mistake: the text of a block whose fence is being changed. */
  isExample?: boolean;
}
type Homes = readonly Moved[];

/** With text typed right in front of a marker, or of its place, both go on behind it. */
const mapHomes = (homes: Homes, by: ChangeDesc, assoc = 1): Homes =>
  homes.map((m) => ({ ...m, home: by.mapPos(m.home, assoc), put: by.mapPos(m.put, assoc) }));

// No `map`: the filter that sends it runs last, and its positions are of the new text.
const setHomes = StateEffect.define<Homes>();

export const homesField = StateField.define<Homes>({
  create: () => [],
  update(homes, tr) {
    for (const e of tr.effects) if (e.is(setHomes)) return e.value;
    return homes.length > 0 && tr.docChanged ? mapHomes(homes, tr.changes) : homes;
  },
  // Handed over when the view switches (handoff.ts), which can be before the fence is closed.
  toJSON: (homes) => homes,
  fromJSON: (json?: Homes | null) => json ?? [],
});

const FENCE = /^ {0,3}(?:`{3}|~{3})/;

/** Whether an edit touched a line with what opens or closes a code block, or frontmatter,
 *  whose text opens none, before or after it. */
function touchesFence(tr: Transaction): boolean {
  let found = false;
  const look = (doc: EditorState['doc'], from: number, to: number) => {
    for (let at = from; !found && at <= to; ) {
      const line = doc.lineAt(at);
      found = /`{3}|~{3}|^\uFEFF?-{3}/.test(line.text);
      at = line.to + 1;
    }
  };
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    look(tr.startState.doc, fromA, toA);
    look(tr.newDoc, fromB, toB);
  });
  return found;
}

const idOf = (text: string, m: Span): string | null => {
  const id = markerData(text, m)?.id;
  return typeof id === 'string' ? id : null;
};

/** Whether nothing but the marker is on its line. */
const ownsLine = (text: string, { from, to }: Span): boolean =>
  isLineStart(text, from) && (to === text.length || text[to] === '\n');

/** Whether a marker at an offset of `page`, the text without any, is in code or splits a
 *  line that opens some: the parser may read it, but no other reader of the file does. */
function caughtIn(page: string): (offset: number, isOwnLine: boolean) => boolean {
  const outsideCode = codePlacement(page);
  return (offset, isOwnLine) => {
    const place = outsideCode(offset);
    if (place.ownLine) return place.offset < offset || !isOwnLine;
    if (isOwnLine) return false;
    // In front of a fence's indent.
    const line = page.lastIndexOf('\n', offset - 1) + 1;
    return FENCE.test(page.slice(line)) && page.slice(line, offset).trim() === '';
  };
}

/** `text` without `markers`, the way the parser takes them out, and its offsets. */
function without(text: string, markers: readonly Span[]) {
  const spans = markers.map((m) =>
    ownsLine(text, m) ? { from: m.from, to: Math.min(m.to + 1, text.length) } : m,
  );
  const taken = ChangeSet.of(spans, text.length);
  const back = taken.invertedDesc;
  return {
    page: spans
      .map((m, i) => text.slice(i > 0 ? spans[i - 1].to : 0, m.from))
      .concat(text.slice(spans.length > 0 ? spans[spans.length - 1].to : 0))
      .join(''),
    spanOf: (m: Span) => spans[markers.indexOf(m)],
    offsetOf: (pos: number) => taken.mapPos(pos, -1),
    /** In front of any marker that stands there. */
    posOf: (offset: number) => back.mapPos(offset, -1),
  };
}

/** What is known of the comments before the edit. */
function readBefore(text: string, live: readonly Span[]) {
  const { page, offsetOf, posOf } = without(text, live);
  const outsideCode = codePlacement(page);
  const isCaught = caughtIn(page);
  const placeFor = markerPlacement(page);
  // Copied text can have its comment twice, each on words of its own: in turn.
  const left = new Map<string, number[]>();
  for (const { id, wordsAt } of parseComments(text).comments)
    left.set(id, [...(left.get(id) ?? []), wordsAt ?? -1]);
  const words = new Map(live.map((m) => [m.from, left.get(idOf(text, m) ?? '')?.shift() ?? -1]));
  return {
    wasCaught: (m: Span) => isCaught(offsetOf(m.from), ownsLine(text, m)),
    wasAboveCode: (m: Span) => outsideCode(offsetOf(m.from)).ownLine,
    wasPutFrom: (m: Span, home: number) => placeFor(offsetOf(home)).offset === offsetOf(m.from),
    /** Where the words of a comment on code are. */
    wordsInCode(m: Span): number | undefined {
      const at = words.get(m.from) ?? -1;
      return at >= 0 && outsideCode(at).ownLine ? posOf(at) : undefined;
    },
  };
}

/**
 * A marker on its way from `home` to `place`, above the block. In front of its words it
 * needed nothing to tell them from the same ones earlier in the block; from up there only
 * what is around them does, which one an agent wrote may not have.
 */
function withContext(marker: string, page: string, place: number, home: number): string {
  const data = markerData(marker, { from: 0, to: marker.length });
  if (!data || typeof data.anchor !== 'string') return marker;
  if (data.contextBefore !== undefined || data.contextAfter !== undefined) return marker;
  const copy = page.indexOf(data.anchor, place);
  if (copy === -1 || copy >= home || !page.startsWith(data.anchor, home)) return marker;
  return markerText({ ...data, ...contextAround(page, home, home + data.anchor.length) });
}

const keepOutOfCode = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(externalSync)) return tr;
  if (!markersIn(tr.startState, 0, 0) || !touchesFence(tr)) return tr;
  const oldText = tr.startState.doc.toString();
  const live = markersIn(tr.startState, 0, oldText.length) ?? [];
  const isLive = new Set(live.map((m) => m.from));
  const examples = markerPatternRanges(oldText).filter((m) => !isLive.has(m.from));
  if (live.length + examples.length === 0) return tr;
  const text = tr.newDoc.toString();
  const read = markerRanges(text);
  const reads = new Set(read.map((m) => m.from));
  const isRead = (m: Span) => reads.has(m.from);
  const kept = (spans: readonly Span[], wasLive: boolean) =>
    markersKept(tr, spans, text).flatMap(({ was, at }) => {
      // Of the examples, any the parser only reads now: the fence went from around it.
      const id = wasLive || isRead(at) ? idOf(text, at) : null;
      return id === null ? [] : [{ id, was, at, wasLive }];
    });
  const markers = [...kept(live, true), ...kept(examples, false)].sort(
    (a, b) => a.at.from - b.at.from,
  );
  if (markers.length === 0) return tr;

  // All is worked out on the text without them: what is code there is code for the page,
  // and several of them can stand at one place.
  const others = read.filter((r) => !markers.some(({ at }) => at.from === r.from));
  const standing = [...markers.map(({ at }) => at), ...others].sort((a, b) => a.from - b.from);
  const { page, spanOf, offsetOf, posOf } = without(text, standing);
  const isCaught = caughtIn(page);
  const outsideCode = codePlacement(page);
  const isFenced = fencedCodeIn(page);
  const placeFor = markerPlacement(page);

  let old: ReturnType<typeof readBefore> | undefined;
  const before = () => (old ??= readBefore(oldText, live));
  const known = tr.startState.field(homesField);
  const mapped = mapHomes(known, tr.changes);
  const homes = new Map(known.map((m, i) => [m, mapped[i]]));
  /** The marker's record. One moved since, by hand or by an agent, has its place there. */
  const recordOf = ({ id, was, at }: (typeof markers)[number]): Moved | undefined => {
    const own = [...homes].filter(([m]) => m.id === id);
    const isHere = (pos: number) => offsetOf(pos) === offsetOf(at.from);
    const found =
      own.find(([, m]) => isHere(m.put)) ??
      own.find(([, m]) => isHere(m.home)) ??
      // Undo and Redo go past here, and put it back to where it was put before.
      own.find(([m]) => before().wasPutFrom(was, m.home));
    if (!found) return undefined;
    // Copied text can have its comment twice, each with a place of its own.
    homes.delete(found[0]);
    return found[1];
  };
  const homeOf = (marker: (typeof markers)[number]): Moved | null => {
    const { id, was, at, wasLive } = marker;
    const offset = offsetOf(at.from);
    const ownLine = ownsLine(text, at);
    const here = { id, home: at.from, ownLine, put: at.from };
    if (!wasLive) return isFenced(offset) ? { ...here, isExample: true } : null;
    const record = recordOf(marker);
    if (record) return record.isExample && !isFenced(offset) ? null : record;
    const caught = isCaught(offset, ownLine);
    if (!caught && !ownLine) return null;
    // Above its text, which a block opens in now.
    if (!caught && !before().wasAboveCode(was)) return outsideCode(offset).ownLine ? here : null;
    // Not this edit's doing, and the comment is on the page as it was.
    if (caught && isRead(at) && before().wasCaught(was)) return null;
    // One on code goes by its words: above their block is not a place in the text.
    const words = before().wordsInCode(was);
    if (words !== undefined) return { ...here, home: tr.changes.mapPos(words, 1), ownLine: false };
    return caught ? here : null;
  };

  /** Behind the markers with a line of their own that stand at `pos`. */
  const pastOwnLines = (pos: number): number => {
    for (const m of standing) if (m.from === pos && ownsLine(text, m)) pos = spanOf(m).to;
    return pos;
  };
  const taken: Span[] = [];
  // By place, for the ones that go to the same one to stay in order.
  const inserts = new Map<number, { newline: string; lines: string; inline: string }>();
  const next: Moved[] = [];
  for (const marker of markers) {
    const { at } = marker;
    const record = homeOf(marker);
    if (record?.isExample) next.push(record);
    if (!record || record.isExample) continue;
    const home = offsetOf(record.home);
    const place = placeFor(home);
    const startsLine = isLineStart(page, place.offset);
    // Text joined to the line above has no line there for it any more, and on an empty
    // one it would take that line for its own.
    const isOwnLine =
      place.ownLine || (startsLine && (record.ownLine || page[place.offset] === '\n'));
    if (place.offset === offsetOf(at.from) && isOwnLine === ownsLine(text, at)) {
      next.push({ ...record, put: at.from });
      continue;
    }
    const there = place.offset === home ? record.home : posOf(place.offset);
    // In front of one with a line of its own it would share that line, whose end then
    // stays in the text.
    const put = startsLine && !isOwnLine ? pastOwnLines(there) : there;
    const written = movedMarker(withContext(text.slice(at.from, at.to), page, place.offset, home));
    const insert = inserts.get(put) ?? { newline: '', lines: '', inline: '' };
    if (place.leadingNewline) insert.newline = '\n';
    if (isOwnLine) insert.lines += written + '\n';
    else insert.inline += written;
    inserts.set(put, insert);
    taken.push(spanOf(at));
    next.push({ ...record, put });
  }
  if (next.length === 0 && known.length === 0) return tr;
  const moves = ChangeSet.of(
    [
      ...taken,
      ...[...inserts].map(([from, { newline, lines, inline }]) => ({
        from,
        insert: newline + lines + inline,
      })),
    ],
    text.length,
  );
  // The caret goes on in its own line, not in front of a marker's that comes in there.
  const { newSelection: selection } = tr;
  const isPushed = selection.ranges.some((r) =>
    [r.from, r.to].some((pos) => inserts.get(pos)?.lines),
  );
  return [
    tr,
    {
      ...(taken.length > 0 ? { changes: moves } : {}),
      ...(isPushed ? { selection: selection.map(moves, 1) } : {}),
      effects: setHomes.of(mapHomes(next, moves, -1)),
      sequential: true,
      ...(taken.length > 0 ? { annotations: anchorRewrite.of(true) } : {}),
    },
  ];
});

/** Keeps comments out of the code blocks the reader's typing makes. After every other
 *  filter, which can still change what the edit writes. */
export const markersOutOfCode: Extension = [homesField, Prec.highest(keepOutOfCode)];
