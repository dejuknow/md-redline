import {
  decisionVerdict,
  getEffectiveStatus,
  verdictLabel,
  type DecisionSpec,
  type MdComment,
} from '../types';
import { isCommentSent, standingKeys, type Sent } from './answered-comments';

/**
 * The reviewer's own open comments: what the review banner's Send counts and
 * sends, and what a tab's badge counts as theirs. An agent's question or note
 * (`agentInitiated`) is left out, since a reply to an `mdr_ask` question
 * reaches the agent through `mdr_ask`; a resolved comment is finished in
 * either mode (#159).
 */
export function sendableComments(comments: readonly MdComment[]): MdComment[] {
  return comments.filter((c) => !c.agentInitiated && getEffectiveStatus(c) !== 'resolved');
}

const NO_LIVE_SESSIONS: ReadonlySet<string> = new Set();

/**
 * The reader's comments a review that is still open already carries, which
 * Hand off leaves out so the agent does not get them twice.
 */
export interface HandoffHold {
  /** The file the comments are in. */
  file: string;
  /** What each open review of the file has sent. */
  sent: readonly Sent[];
  /** The `againKey` of a comment the reader wants looked at again (`revisitKey`). */
  revisit?: (c: MdComment) => string | null;
  /**
   * When this file's live critique deck was posted (epoch ms), if its review is
   * the only one open on the file: the reader's comments written since then go
   * to the agent with the deck's Send (carriedComments in server/routes/focus.ts).
   */
  deckSince?: number;
}

function isHeld(
  c: MdComment,
  hold: HandoffHold,
  standing: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (isCommentSent(c.id, hold.sent, standing)) return true;
  if (hold.deckSince === undefined || c.decision !== undefined || c.decided !== undefined) {
    return false;
  }
  const at = Date.parse(c.timestamp);
  return Number.isFinite(at) && at >= hold.deckSince;
}

/**
 * What the Hand off button sends: the sendable comments plus each open agent
 * thread whose last reply is the reviewer's, once the review it came from has
 * ended. Nothing else would carry that reply, so without it a "yes" under an
 * agent's note would never reach an agent.
 *
 * While that review is still open (`liveSessionIds` holds its `sessionId`),
 * the thread belongs to the agent there: an answered `mdr_ask` question went
 * back through `mdr_ask` already, and a marker keeps no trace of which kind
 * of agent thread it is, so sending it would deliver the answer twice. An
 * agent thread with no reply from the reviewer, or where the agent has the
 * last word, stays out too: the agent would only be answering itself.
 *
 * With a `hold`, the reader's own comments that an open review already
 * carries stay out as well (HandoffHold).
 *
 * The button counts these, the prompt names them by id, and the eval
 * adapters hand over the same set. Document order is kept. `reviewer` is the
 * reader's author name, used only for replies written before the stamp.
 */
export function handoffComments(
  comments: readonly MdComment[],
  liveSessionIds: ReadonlySet<string> = NO_LIVE_SESSIONS,
  reviewer?: string,
  hold?: HandoffHold,
): MdComment[] {
  const standing = hold ? standingKeys(comments, hold.file, hold.revisit) : undefined;
  return comments.filter((c) => {
    if (getEffectiveStatus(c) === 'resolved') return false;
    if (!c.agentInitiated) return !(hold && standing && isHeld(c, hold, standing));
    // A decision card is the reader's deck to answer and send, never a handoff.
    if (c.decision) return false;
    if (c.sessionId !== undefined && liveSessionIds.has(c.sessionId)) return false;
    return reviewerRepliedLast(c, reviewer);
  });
}

/**
 * Whether the last reply on an agent's thread is the reviewer's. A reply's own
 * `agent` stamp decides (#102). One written before the stamp existed counts
 * only when it carries the reviewer's own name (and not the thread author's):
 * "anyone but the thread's author" also matched a second agent, or the same
 * agent under another display name, and sent an agent-to-agent thread (#227).
 * A reviewer who has since renamed themselves loses that old thread from the
 * handoff, which leaves it where it was before agent threads were handed off.
 * `computeUserRepliedLast` cannot answer this: it asks whether the thread's
 * author has the last word, which on an agent's thread is the agent.
 */
function reviewerRepliedLast(c: MdComment, reviewer: string | undefined): boolean {
  const last = c.replies?.[c.replies.length - 1];
  if (last === undefined) return false;
  if (typeof last.agent === 'boolean') return !last.agent;
  return Boolean(reviewer) && last.author === reviewer && last.author !== c.author;
}

/**
 * What a marker's JSON must never hold bare (see escapeMarkerJson in
 * comment-parser). Agents write markers by hand, so the prompts must say it.
 */
const MARKER_ESCAPE_RULE =
  "Whenever you write or edit a marker's JSON, write `-->` as `--\\u003e`, `--!>` as `--!\\u003e` and every `|` as `\\u007c`. " +
  'A bare `-->` or `--!>` ends the marker early and a bare `|` splits a table row; JSON reads the escapes back unchanged.';

// Shared by the Hand off prompt and the resumed-decisions prompt.
const COMMENT_FORMAT_SECTION = `## Comment format

Comments are embedded as HTML comment markers: \`<!-- @comment{JSON} -->\`
Each marker is placed immediately before the text it refers to (the "anchor").
The JSON contains these fields:
- \`anchor\`: the exact text the comment refers to, and the key md-redline uses to find it (see "Keeping anchors valid" below)
- \`text\`: my feedback - this is what I need you to address
- \`replies\`: threaded discussion - read for additional context
- \`contextBefore\` / \`contextAfter\`: optional snippets of the text surrounding the anchor when I wrote the comment, used to disambiguate repeated text

${MARKER_ESCAPE_RULE}`;

const KEEP_ANCHORS_SECTION = `## Keeping anchors valid

The \`anchor\` field is how md-redline locates a comment in the document. It is not a description, it is a lookup key: if the exact text stops existing, the comment detaches from the document and I lose the thread of what it was about.

So whenever an edit rewrites, restructures, or moves the text a marker points at, update that marker's \`anchor\` in the same edit so it quotes the new text that replaced it. This applies to comments you resolve as well as ones you leave open. Never leave an \`anchor\` pointing at text that is no longer in the file.

When you change an \`anchor\`, **delete** that marker's \`contextBefore\` and \`contextAfter\` rather than trying to rewrite them. Both fields are optional. They describe where the OLD anchor sat, so leaving them is actively wrong: md-redline weighs a context match above the marker's own position, and stale context will pull the highlight onto the wrong copy of repeated text. Removing them lets it fall back to the marker position, which is correct by construction.

If the anchored text is deleted outright with nothing replacing it, say so in your reply rather than re-pointing the anchor at unrelated text.`;

const IDENTIFY_SECTION = `## Identifying yourself

Whenever you add a reply to a comment's \`replies\` array, set the \`"author"\` field to your own tool or model name (for example \`"Claude"\`, \`"Codex"\`, or \`"Gemini CLI"\`). Do not use a generic name like \`"Agent"\`.`;

const ORIGINAL_SECTION = `## Important: edit the original files

You MUST edit the files at the exact paths listed above. Do NOT copy them to a different location, do NOT create new files. If you cannot access a file at its given path (e.g. workspace restrictions), stop and tell me immediately instead of working around it.`;

// The reply rule both prompts give an agent, so the two cannot drift.
const REPLY_STEP =
  'For every comment you address, add a reply to the `replies` array: ' +
  '`"replies":[{"id":"<unique-id>","text":"your answer or description of the change","author":"<your tool name>"}]` ' +
  '(append to any existing replies). Do NOT include a `timestamp` field in your reply; ' +
  'md-redline will fill it in automatically when it reads your edit.';

export interface BuildAddressCommentsPromptOptions {
  filePaths: string[];
  commentCounts: Map<string, number>;
  enableResolve: boolean;
  commentIds?: string[];
  /**
   * The review session the agent can post `mdr_ask` questions into. Only a
   * session that stays open after this prompt is delivered qualifies: a
   * clipboard handoff has none, and a send that ends the review closes it, so in
   * both cases the prompt leaves `mdr_ask` out rather than point the agent at
   * a sessionId it does not have.
   */
  askSessionId?: string;
  /**
   * Files among `filePaths` whose text the reader edited themselves, for a
   * handoff by clipboard. A review tells its agent on its own (`editedNote`
   * in server/mcp-stdio/handler.ts).
   */
  editedFiles?: readonly string[];
  /** Comments among `commentIds` that no earlier answer of the agent's settles (`toRevisit`). */
  revisitIds?: readonly string[];
}

const codeList = (items: readonly string[]) => items.map((p) => `\`${p}\``).join(', ');

/**
 * What to do with comments an answer of the agent's own may seem to settle.
 *
 * New words can reach the marker while the agent still works on the old ones,
 * so its resolve lands on something it never read (#525). Nothing in the file
 * tells that resolve from the reader's own, which means "done", but the agent
 * knows whether it was the one to set it. Not one the reader resolved after
 * sending it: the server leaves that out of `ids` (`dropResolvedFromQueue`).
 */
function revisitRule(ids: readonly string[], enableResolve: boolean): string {
  const one = ids.length === 1;
  return (
    `An answer of yours does not settle ${codeList(ids)}, though: I reworded, reopened or replied on ${one ? 'it' : 'them'} since you first got ${one ? 'it' : 'them'}. ` +
    `Unless its marker has \`"status":"resolved"\`, address ${one ? 'it' : 'each one'} again as it reads now, and add a new reply.` +
    (enableResolve
      ? ` A resolve of your own does not settle ${one ? 'it' : 'one of them'} either, if you set it before you had read what the comment says now, my latest reply included: set \`"status":"open"\` and \`"resolved":false\`, and address it too. Leave ${one ? 'it' : 'one'} alone if I resolved it.`
      : '')
  );
}

export function buildAddressCommentsPrompt({
  filePaths,
  commentCounts,
  enableResolve,
  commentIds,
  askSessionId,
  editedFiles = [],
  revisitIds = [],
}: BuildAddressCommentsPromptOptions): string {
  if (filePaths.length === 0) return '';

  // An empty list scopes to nothing, which would read "the following IDs: ."
  // and forbid touching every marker, so it means unscoped instead.
  // Once each: a file and its copy hold the same ids.
  const scopedIds = commentIds && commentIds.length > 0 ? [...new Set(commentIds)] : null;
  const scopeInstruction = scopedIds
    ? `Address ONLY the comments with the following IDs: ${scopedIds.map((id) => `\`${id}\``).join(', ')}. Do not reply to, resolve, or remove any other comment marker in the file. The one exception is when your edit rewrites text another marker points at: then update that marker's \`anchor\` and its context fields as "Keeping anchors valid" below describes, and change nothing else in it.`
    : null;

  // Both modes distinguish "I edited the document" from "I answered a
  // question". Only the first is finished by clearing the marker; the second
  // has to leave the thread standing, or the answer has nowhere to live.
  // Without that split, non-resolve mode instructed an agent to remove the
  // marker for every comment it addressed, which silently destroyed any
  // comment that was a question and recorded no answer anywhere.
  //
  // The test is whether the DOCUMENT CHANGED, never whether a reply was
  // written. An earlier wording said to keep the marker when a comment "only
  // needed a reply", which stopped distinguishing anything the moment the
  // reply step above became unconditional: every comment gets a reply now, so
  // an agent reading that kept every marker. Measured on the deletion-request
  // eval fixture, which went from 100% to 60% until this was reworded.
  const afterAction = enableResolve
    ? 'If addressing the comment changed the document, resolve it by setting `"status":"resolved"` and `"resolved":true` in the marker JSON. If the document did not change, because the comment asked a question and your reply is the answer, leave it open.'
    : 'If addressing the comment changed the document, remove the entire `<!-- @comment{...} -->` marker from the file. If the document did not change, because the comment asked a question and your reply is the answer, leave the marker in place so I can read that answer.';

  // Shared by both modes. The reply is where an answer lives, and in
  // non-resolve mode it is the only place it can live, since the marker for
  // an edit-type comment is about to be removed.
  const replyStep = REPLY_STEP;

  // Resolved markers are settled in either mode (#167): the app shows them as
  // finished and leaves them out of Send, so a reply there is never read.
  // Neither mode said so, and agents answered the reader's closing reply on a
  // resolved thread in 5 of 6 runs (eval cases 22 and 23; 0 of 6 since).
  // Every prompt the app builds now names its comments by id and a resolved
  // one is never among them, so for resolved threads this is a backstop, and
  // cases 22 and 23 pass on the scope line as much as on this rule.
  //
  // Both rules are judged from the file as the agent FIRST read it. Step 3
  // has it reply to every comment it addresses and resolve mode resolves them,
  // so by step 4 a comment it just handled looks settled by either rule. #167
  // blamed that reading for remove mode keeping markers in case 02, but those
  // runs kept the marker open to ask for numbers the document never gave (see
  // the fixture); with the numbers in place both wordings pass. The anchor
  // stays as a guard, not a measured fix.
  const settledRule =
    'Judge what is already settled from the file as you first read it, before any of your edits, and leave those comments exactly as they are, without replying: ' +
    'a comment whose marker has `"status":"resolved"` is finished, even if my reply is the latest in its thread, ' +
    'and a comment that already carried a reply from you, with no later reply from me, was answered in an earlier round. ' +
    'If I replied after your last reply on an open comment, address my latest reply and add a new reply.' +
    (revisitIds.length > 0 ? ` ${revisitRule(revisitIds, enableResolve)}` : '');

  const askSection = askSessionId
    ? `## Asking me a question

If a comment is ambiguous, or you encounter a planning fork while editing where the right answer would meaningfully change your edit, you may call the \`mdr_ask\` tool to post one or more anchored questions to me. Pass \`sessionId\` "${askSessionId}", the file path, the exact text to anchor against, and your question. The tool blocks until I have replied to every question. Prefer asking over guessing when the answer matters.

`
    : '';

  const oneEdited = editedFiles.length === 1;
  const editedSection =
    editedFiles.length > 0
      ? `## I also edited the text

I changed the text of ${codeList(editedFiles)} directly, so the version you remember is out of date. Read ${oneEdited ? 'that file' : 'those files'} again before you change ${oneEdited ? 'it' : 'them'}, and keep my edits unless one of the comments asks you to change them.

`
      : '';

  // Focus decks (mdr_critique) put decision markers in the file. One that still
  // carries a `decision` object belongs to the reader's deck, whether or not
  // the reader has picked a verdict, so it is never part of this review. After
  // a send, the same decision is an ordinary compact thread with `decided`.
  const decisionRule =
    'For this handoff, skip every marker that has a `decision` object, whether its deck is pending or unsent and whether or not it has a verdict: those belong to a decision deck I am still working through, not to this review. A thread that carries `decided` was already sent; treat it like any other comment thread.';

  const isSingle = filePaths.length === 1;
  const fileRef = isSingle ? filePaths[0] : 'the files listed below';
  const fileList = isSingle
    ? ''
    : '\n\n## Files to review\n' +
      filePaths
        .map((path, index) => {
          // Unknown for a file the reader has closed: "0 comments" would say to skip it.
          const count = commentCounts.get(path);
          const told = count === undefined ? '' : ` (${count} comment${count !== 1 ? 's' : ''})`;
          return `${index + 1}. ${path}${told}`;
        })
        .join('\n');

  return `I've left review comments in ${fileRef} using inline comment markers. Please read ${isSingle ? 'the file' : 'each file'} and address them.${fileList}

${COMMENT_FORMAT_SECTION}

${KEEP_ANCHORS_SECTION}

${IDENTIFY_SECTION}

${ORIGINAL_SECTION}

${editedSection}## What to do
${scopeInstruction ? `\n${scopeInstruction}\n` : ''}
1. ${isSingle ? `Read ${filePaths[0]}` : 'For each file listed above,'} ${scopedIds ? 'find the `<!-- @comment{...} -->` markers with the IDs listed above' : 'find all `<!-- @comment{...} -->` markers'}
2. For each comment, read the \`text\` field and address the feedback by editing the document or answering the question. ${settledRule} ${decisionRule}
3. ${replyStep}
4. ${afterAction}
5. If a comment is unclear or you are unsure how to address it, leave the marker in place and ask me about it

${askSection}## How to respond

After you are done, give me a brief summary:
- How many comments you addressed${isSingle ? '' : ' (grouped by file)'}
- For each one, whether you ${enableResolve ? 'resolved it' : 'removed its marker'} (document edit) or left it open with a reply (question/discussion)
- Any comments you left in place and why`;
}

/**
 * What Hand off copies when the reader has only edited the text: nothing to
 * address, but the agent's next edit would otherwise start from its old copy.
 * `commentsGiven` says the files hold open comments from an earlier handoff,
 * which the app cannot tell were ever pasted.
 */
export function buildEditedFilesPrompt({
  filePaths,
  commentsGiven = false,
}: {
  filePaths: readonly string[];
  commentsGiven?: boolean;
}): string {
  const one = filePaths.length === 1;
  return `I edited the text of ${codeList(filePaths)} directly, so the version you remember is out of date.

1. Read ${one ? 'the file' : 'each file'} again now, before you change or rely on ${one ? 'it' : 'them'}.
2. Keep my edits. Do not undo or reword them unless I ask you to.
3. Leave every \`<!-- @comment{...} -->\` marker as it is. Those are review comments, not part of this note.
4. If my edits leave something else out of date (another section, or work you based on the old text), tell me what, and wait for my answer before you change it.

Then tell me in a few lines what follows from my edits, if anything.${
    commentsGiven
      ? '\n\nMy open review comments were handed to you earlier, and this note does not change them. If you never got them, tell me and I will copy them again.'
      : ''
  }`;
}

/**
 * The user-driven way into Focus: copied from md-redline, pasted to an agent.
 * It teaches the tool's shape inline so an agent whose client has not
 * listed mdr_critique yet still writes a valid call.
 */
export function buildTriagePrompt({ filePath }: { filePath: string }): string {
  return `Critique ${filePath}: read it and identify the decisions I have to make about it: gaps, contradictions, unstated choices, scope calls. Do not summarize the document and do not list every issue; pick the decisions that would change what gets built. Leave out a question the document already answers, a duplicate, and a choice the document has settled, unless you can point to a concrete conflict or consequence it leaves unresolved. Stop when you run out of such decisions: 30 is the hard limit, not a target. If none qualify, tell me so and do not call the tool.

Then call the \`mdr_critique\` tool with \`filePath\` set to that exact path, \`author\` set to your own tool or model name, and one entry in \`decisions\` per decision. Each entry has:
- \`anchor\`: the exact text in the file the decision is about (copy it verbatim; it must be found in the file)
- \`question\`: one sentence I can answer by picking an option, without reading the whole document
- \`why\`: two or three sentences on what is at stake and what it conflicts with, written for someone who has not read the section
- \`stakes\`: \`"blocks"\` (must be settled before this ships), \`"shapes"\` (changes scope or design), or \`"minor"\` (nice to settle); be honest, most decisions are not blocks
- \`options\`: 2 to 4 entries of \`{ "label", "detail"? }\` that are genuinely different choices; when the document already states the current behavior and keeping it is a real choice, make "Keep current behavior" one of them
- \`suggested\`: the index of the option you recommend, only when you have a reason, and put the reason in that option's \`detail\`
- \`unless\`: required whenever you set \`suggested\`: what would make your suggestion the wrong call
- \`cites\`: optional list of \`{ "anchor", "note"? }\` naming other passages the decision rests on, at most 5 per decision

If you are already in an md-redline review with me that has this file, pass its \`sessionId\` too: the decisions go into that review instead of a second one beside it.

One decision per card. The tool opens the document in md-redline, shows me the decisions one at a time, and returns my verdicts when I send them. Picked options and own answers are resolved in the file; Discuss threads stay open for your reply; decisions I skip stay in the file for me to decide later, so leave them alone. An own answer is my final call in my own words: apply it as written. For any verdict marked Discuss, answer after the call with \`mdr_ask\`, passing that decision's \`commentId\` and the returned Session ID, then continue.`;
}

function describeResumedDecision(c: MdComment & { decision: DecisionSpec }): string {
  const d = c.decision;
  const lines: string[] = [`### \`${c.id}\``];
  lines.push(`- Anchor: ${JSON.stringify(c.anchor)}`);
  lines.push(`- Question: ${c.text}`);
  lines.push(`- Why it matters: ${d.why}`);
  lines.push('- Options:');
  d.options.forEach((o, i) => {
    lines.push(`  - "${o.label}" (index ${i} in the marker)${o.detail ? `: ${o.detail}` : ''}`);
  });
  const suggested = d.suggested !== undefined ? d.options[d.suggested] : undefined;
  if (suggested) {
    lines.push(
      `- Suggested: "${suggested.label}" (index ${d.suggested} in the marker)${d.unless ? ` (unless ${d.unless})` : ''}`,
    );
  }
  if (d.cites && d.cites.length > 0) {
    lines.push('- Cites:');
    for (const cite of d.cites) {
      lines.push(`  - ${JSON.stringify(cite.anchor)}${cite.note ? `: ${cite.note}` : ''}`);
    }
  }
  const answer = decisionVerdict(c);
  if (answer) {
    const { verdict, note } = answer;
    const label = verdictLabel(verdict, d);
    const kind =
      'discuss' in verdict
        ? 'Discuss (I want you to answer my question, not decide for me)'
        : 'own' in verdict
          ? 'my own answer (final, apply it as written)'
          : `picked ${label ? `"${label}" ` : 'the option at '}(index ${verdict.option} in the marker)`;
    lines.push(`- My verdict: ${kind}`);
    const noteLabel =
      'discuss' in verdict ? 'My question' : 'own' in verdict ? 'My answer' : 'My note';
    if (note) lines.push(`- ${noteLabel}: ${note}`);
  }
  return lines.join('\n');
}

/**
 * What a resumed critique copies for an agent: the reader's answers to cards
 * whose review ended unsent. There is no live session, so the agent edits the
 * file directly, as Hand off asks, and the prompt never mentions `mdr_ask`.
 * The caller passes only the copyable cards.
 */
export function buildResumedDecisionsPrompt({
  filePath,
  decisions,
}: {
  filePath: string;
  decisions: Array<MdComment & { decision: DecisionSpec }>;
}): string {
  const ids = decisions.map((c) => `\`${c.id}\``).join(', ');
  return `I went through a decision deck for ${filePath} and answered ${decisions.length === 1 ? 'one decision' : `${decisions.length} decisions`}. The cards are listed below. Please read the file and carry out my answers.

${COMMENT_FORMAT_SECTION}

Each decision marker also has a \`decision\` object (\`why\`, \`stakes\`, \`options\`, and sometimes \`suggested\`, \`unless\` and \`cites\`). The marker's \`text\` is the question. My answer is a reply carrying a \`verdict\`, and its \`text\` is my note.

${KEEP_ANCHORS_SECTION}

${IDENTIFY_SECTION}

${ORIGINAL_SECTION}

## Decisions

${decisions.map(describeResumedDecision).join('\n\n')}

## What to do

Act only on the listed decision IDs in this file: ${ids}. Leave every other marker as it is. The one exception is when your edit rewrites text another marker points at: then update that marker's \`anchor\` as "Keeping anchors valid" above describes, and change nothing else in it.

1. Read ${filePath} and find the \`<!-- @comment{...} -->\` marker for each listed ID.
2. Before acting on a card, check that its marker still exists, still has a \`decision\` object, is not resolved, and carries the same verdict and note as listed above. If any of that no longer holds, skip the card and report it to me. Do this check again immediately before you write each card, not only once at the start. For a Discuss card, also skip it and report it if it already has a reply after my question from anyone other than me (a reply whose \`agent\` is not \`false\`), because another agent has already answered it.
3. If my verdict is an option or my own answer: apply it to the document, append a reply to the marker's \`replies\` array that says what changed, and set \`"status":"resolved"\` on that marker.
4. If my verdict is Discuss: append a reply that answers my question, and leave the marker open so I can make the final decision.
5. ${REPLY_STEP} Do not set \`"agent": false\` on your replies.
6. If a card is unclear, leave its marker in place and tell me instead of guessing.

## How to respond

After you are done, give me a brief report:
- Which cards you applied and resolved
- Which Discuss questions you answered
- Any cards you skipped because they changed or are missing, and any you left in place and why`;
}
