import {
  CAD_BRIEF_PROPOSAL_MAX_LINES,
  CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
  CAD_BRIEF_PROPOSED_ACTIVITY,
  CADSENSE_DESIGN_BRIEF_TEMPLATE,
  CadBriefProposalCard,
  CadBriefProposalResolved,
  type CadBriefProposalId,
  type CadBriefProposalOutcome,
  type CadBriefProposeInput,
  type TurnId,
} from "@cadsense/contracts";
import { stripDesignBriefComments } from "@cadsense/shared/designBrief";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/*
 * Rules for agent proposals to the design brief ("Agent proposals" in CadDesignBriefSpec.md).
 * CadViewing runs them for `cad_brief_propose` and for the student's save or dismiss.
 */

/**
 * Text folded for comparing a quote with what the user wrote. These do not matter: case, runs of
 * whitespace, end punctuation, the Unicode form of a letter, curly quotes, which dash was typed,
 * zero-width characters, and the emphasis marks of Markdown. An agent retyping a quote changes
 * these without changing a word.
 */
export const foldBriefText = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replaceAll(/[*`~]/g, "")
    .replaceAll(/[‘’]/g, "'")
    .replaceAll(/[“”]/g, '"')
    .replaceAll(/[\u2010-\u2015\u2212]/g, "-")
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^["'.,;:!?\s]+|["'.,;:!?\s]+$/g, "");

/** Fewest words a quote may have, unless it is the user's whole message. */
export const CAD_BRIEF_QUOTE_MIN_WORDS = 3;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** Punctuation that joins the two halves of one word or number: "2.5", "fore-arm", "it's", "1/2". */
const WORD_JOINER = /[.,'\-/]/;

const isWordAt = (text: string, index: number) => {
  const character = text[index];
  return character !== undefined && WORD_CHARACTER.test(character);
};

/**
 * Whether the word or number at `edge` runs on past it in direction `step`: a word character
 * there, or a joiner with a word character beyond it.
 */
const runsOn = (text: string, edge: number, step: 1 | -1) =>
  isWordAt(text, edge) || (WORD_JOINER.test(text[edge] ?? "") && isWordAt(text, edge + step));

/**
 * Whether a folded quote is the user's own words in one of their folded messages: whole words, and
 * at least CAD_BRIEF_QUOTE_MIN_WORDS of them unless it is the entire message. Without both limits
 * "the", or the "rate" inside "separate", would pass as the source of any sentence. A number or a
 * hyphenated word counts as one word, so "5 inch" does not quote "2.5 inch".
 */
const quotesMessage = (quote: string, messages: ReadonlyArray<string>) => {
  if (quote.length === 0) return false;
  const longEnough = quote.split(" ").length >= CAD_BRIEF_QUOTE_MIN_WORDS;
  return messages.some((message) => {
    if (message === quote) return true;
    if (!longEnough) return false;
    for (let at = message.indexOf(quote); at >= 0; at = message.indexOf(quote, at + 1)) {
      if (!runsOn(message, at - 1, -1) && !runsOn(message, at + quote.length, 1)) return true;
    }
    return false;
  });
};

/** What a new proposal is checked against. */
export interface BriefProposalContext {
  /** Text of the user's messages in this chat. */
  readonly userMessages: ReadonlyArray<string>;
  /** Non-empty lines of the brief as agents read it (comments removed), trimmed. */
  readonly briefLines: ReadonlyArray<string>;
  /** Folded text of lines from proposals the student dismissed in this chat. */
  readonly dismissed: ReadonlySet<string>;
}

/** How many times `text` occurs inside the brief's lines; a match never spans two lines. */
const occurrences = (lines: ReadonlyArray<string>, text: string) =>
  lines.reduce((count, line) => count + line.split(text).length - 1, 0);

/**
 * Whether `text` already reads `to` around the `from` found at `at`. True after a save of a
 * replacement whose new text holds the old ("pivots" to "pivots freely"), where the old text is
 * still found inside the new.
 */
const readsAs = (text: string, at: number, from: string, to: string) => {
  for (let offset = to.indexOf(from); offset >= 0; offset = to.indexOf(from, offset + 1))
    if (at >= offset && text.startsWith(to, at - offset)) return true;
  return false;
};

/** Whether some line still has `from` in a place that does not read `to` yet. */
const stillReads = (lines: ReadonlyArray<string>, from: string, to: string) =>
  lines.some((line) => {
    for (let at = line.indexOf(from); at >= 0; at = line.indexOf(from, at + 1))
      if (!readsAs(line, at, from, to)) return true;
    return false;
  });

/** Whether one of two texts holds the other, so a change to one changes the other's words. */
const overlaps = (a: string, b: string) => a.includes(b) || b.includes(a);

/**
 * Why a set of changes cannot share one card, written for the agent, or null when they can. No
 * change's new text may hold the words another change replaces or removes: saving applies changes
 * one after another, so the second would edit the first's result (two swapped sizes would leave
 * the brief as it was) and a second save would edit the lines the first one added. For the same
 * reason no two changes may replace or remove text where one holds the other: the second would
 * edit what the first left of the sentence. checkBriefProposal runs it on a new proposal, and
 * CadViewing on the proposal folded into the undecided card.
 */
export const briefChangeConflict = (changes: CadBriefProposeInput): string | null => {
  const replace = changes.replace ?? [];
  const added = [
    ...(changes.add ?? []).map((line) => ({ text: line.text, own: null as string | null })),
    ...replace.map((change) => ({ text: change.to, own: change.from as string | null })),
  ];
  const old = [...(changes.remove ?? []).map((line) => line.text), ...replace.map((c) => c.from)];
  for (const { text, own } of added)
    for (const gone of old)
      if (gone !== own && text.includes(gone))
        return `"${text}" holds "${gone}", which another change on the card replaces or removes. Give each change more of its own sentence so no two share words.`;
  for (const [index, gone] of old.entries())
    for (const other of old.slice(index + 1))
      if (overlaps(gone, other))
        return `"${gone}" and "${other}" share words, and another change on the card already replaces or removes them. Make them one change.`;
  return null;
};

/**
 * Why a proposal cannot be shown, written for the agent, or null when it can. Every addition and
 * replacement must quote one of the user's messages in this chat (quotesMessage), so the agent
 * cannot present its own reading of the model as the student's intent. The check proves the words
 * are the student's, not that the sentence means what they said; the card shows both for that. Removed and replaced text must occur exactly
 * once in the brief, a whole line or a sentence within one, so a stale sentence changes without
 * the agent restating the true ones beside it. Every text is one line, and new text has no HTML
 * comment marker, which would hide it or the sentences after it from the brief's reader while the
 * save counted it as applied. Last, the changes are saved to a copy of the brief, twice: every one
 * must hold, and the second save must change nothing, which catches changes that overlap and text
 * that reads as its own old text again after the edit ("very very fast" to "very fast").
 */
export const checkBriefProposal = (
  input: CadBriefProposeInput,
  context: BriefProposalContext,
): string | null => {
  const add = input.add ?? [];
  const remove = input.remove ?? [];
  const replace = input.replace ?? [];
  const total = add.length + remove.length + replace.length;
  if (total === 0) return "The proposal has nothing to add, remove, or replace.";
  if (total > CAD_BRIEF_PROPOSAL_MAX_LINES)
    return `Propose at most ${CAD_BRIEF_PROPOSAL_MAX_LINES} changes at a time.`;
  const newTexts = [...add.map((line) => line.text), ...replace.map((change) => change.to)];
  for (const text of [
    ...newTexts,
    ...remove.map((line) => line.text),
    ...replace.map((change) => change.from),
  ])
    if (/[\r\n]/.test(text))
      return `"${text}" spans lines. Each change is one line of the brief, or one sentence within one line.`;
  for (const text of newTexts)
    if (text.includes("<!--") || text.includes("-->"))
      return `"${text}" has an HTML comment marker, which hides brief text from reviews. Leave the marker out.`;
  const messages = context.userMessages.map(foldBriefText);
  const quoted = (quote: string) => quotesMessage(foldBriefText(quote), messages);
  const briefLines = new Set(context.briefLines.map(foldBriefText));
  const existing = (text: string) => {
    const count = occurrences(context.briefLines, text);
    return count === 0
      ? `"${text}" is not in the current brief. Copy a whole line or one sentence exactly as the project design brief in your instructions reads.`
      : count > 1
        ? `"${text}" appears more than once in the brief. Include more of the sentence so it matches one place.`
        : null;
  };
  for (const line of add) {
    if (!quoted(line.quote))
      return `The quote for "${line.text}" is not in any of the user's messages in this chat. Quote at least ${CAD_BRIEF_QUOTE_MIN_WORDS} of the user's own words in a row, or do not propose the line.`;
    if (briefLines.has(foldBriefText(line.text))) return `"${line.text}" is already in the brief.`;
  }
  for (const line of remove) {
    const problem = existing(line.text);
    if (problem) return problem;
  }
  for (const change of replace) {
    const problem = existing(change.from);
    if (problem) return problem;
    // `from` occurs once, so when the new text holds it and is there too, that one place is it.
    if (change.to.includes(change.from) && occurrences(context.briefLines, change.to) > 0)
      return `The brief already reads "${change.to}".`;
    if (!quoted(change.quote))
      return `The quote for changing "${change.from}" is not in any of the user's messages in this chat. Quote at least ${CAD_BRIEF_QUOTE_MIN_WORDS} of the user's own words in a row, or do not propose the change.`;
  }
  for (const text of [
    ...add.map((line) => line.text),
    ...remove.map((line) => line.text),
    ...replace.map((change) => change.to),
  ])
    if (context.dismissed.has(foldBriefText(text)))
      return `The student dismissed "${text}" in this chat. Do not propose it again.`;
  const conflict = briefChangeConflict(input);
  if (conflict) return conflict;
  const changes = { add, remove, replace };
  const once = applyBriefProposal(`${context.briefLines.join("\n")}\n`, changes);
  if (applyBriefProposal(once.contents, changes).contents !== once.contents)
    return "Saving these changes a second time would change the brief again, because the text they change repeats in its line. Include more of the sentence in each change.";
  if (once.applied < total)
    return "These changes overlap in the brief, so saving one leaves another with no text to change. Make them one change.";
  return null;
};

/**
 * The changes a new proposal shows when the chat already has an undecided one: the open card's
 * changes first, then the new ones. A line both carry appears once. A newer change replaces every
 * older change to text it overlaps: the same sentence, a part of it, or a sentence around it.
 * Saved first, the older change would take the words the newer one needs. Students often ignore a
 * card and keep talking, so a later fact must not be lost to an earlier card nobody decided.
 */
export const mergeBriefProposals = (
  open: CadBriefProposalCard | null,
  input: CadBriefProposeInput,
): Required<CadBriefProposeInput> => {
  const add = [...(open?.add ?? [])];
  for (const line of input.add ?? [])
    if (!add.some((kept) => foldBriefText(kept.text) === foldBriefText(line.text))) add.push(line);
  const newerRemove = input.remove ?? [];
  const newerReplace = input.replace ?? [];
  const newerOld = [
    ...newerRemove.map((line) => line.text),
    ...newerReplace.map((change) => change.from),
  ];
  const stands = (old: string) => !newerOld.some((newer) => overlaps(newer, old));
  return {
    add,
    remove: [...(open?.remove ?? []).filter((line) => stands(line.text)), ...newerRemove],
    replace: [...(open?.replace ?? []).filter((change) => stands(change.from)), ...newerReplace],
  };
};

/** A line that is only a Markdown list or quote marker, as a list item is after its text is removed. */
const MARKER_ONLY = /^(?:[-*+>]|\d+[.)])(?:\s+\[[ xX]\])?$/;

/**
 * Replaces `from` at `at` in a line with `to`. An empty `to` removes it along with the space that
 * separated it from its neighbors, and a line left empty, or with only its list marker, is
 * dropped (null).
 */
const editLine = (line: string, at: number, from: string, to: string): string | null => {
  const before = line.slice(0, at);
  const after = line.slice(at + from.length);
  if (to.length > 0) return `${before}${to}${after}`;
  const kept = `${before.trimEnd()}${before.trim() && after.trim() ? " " : ""}${after.trimStart()}`;
  const rest = kept.trim();
  return rest.length === 0 || MARKER_ONLY.test(rest) ? null : kept;
};

/**
 * Where `text` first occurs outside every `<!-- ... -->` comment in a place that does not read
 * `to` yet (readsAs), or -1.
 */
const indexOutsideComments = (brief: string, text: string, to: string) => {
  const comments = [...brief.matchAll(/<!--[\s\S]*?-->/g)].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  for (let at = brief.indexOf(text); at >= 0; at = brief.indexOf(text, at + 1))
    if (
      !comments.some(([start, end]) => at < end && at + text.length > start) &&
      !readsAs(brief, at, text, to)
    )
      return at;
  return -1;
};

/** The brief's lines as agents read them: comments removed, trimmed, empty lines dropped. */
export const briefLinesOf = (brief: string) =>
  stripDesignBriefComments(brief)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/**
 * The brief after saving a proposal, applied to the file as it is now so the student's own later
 * edits stay, and how many of the card's changes hold in it. Removals and replacements change
 * their text where it first occurs outside a comment; one whose text is gone, or already reads
 * its new text, is skipped. Added lines go at the end, except a line the brief already has. So
 * saving the same card twice changes nothing the second time, given changes that
 * checkBriefProposal and briefChangeConflict accept. With no file, it starts from the template, as
 * the app's entry points do. A line keeps its ending, and added lines use the file's (CRLF or LF).
 *
 * `applied` counts by result, as agents will read the brief: an added line is there, removed text
 * is gone (also when the student deleted it first), and a replacement's new text stands where the
 * old was. A replacement whose sentence the student rewrote in the meantime is the usual miss.
 */
export const applyBriefProposal = (
  current: string | null,
  card: Pick<CadBriefProposalCard, "add" | "remove" | "replace">,
) => {
  let contents = current ?? CADSENSE_DESIGN_BRIEF_TEMPLATE;
  const replaced = new Set<CadBriefProposalCard["replace"][number]>();
  for (const edit of [
    ...card.remove.map((line) => ({ from: line.text, to: "", change: null })),
    ...card.replace.map((change) => ({ from: change.from, to: change.to, change })),
  ]) {
    const at = indexOutsideComments(contents, edit.from, edit.to);
    if (at < 0) continue;
    const lineStart = contents.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = contents.indexOf("\n", at);
    const end = lineEnd < 0 ? contents.length : lineEnd;
    const whole = contents.slice(lineStart, end);
    const carriageReturn = whole.endsWith("\r") ? "\r" : "";
    const line = editLine(
      carriageReturn ? whole.slice(0, -1) : whole,
      at - lineStart,
      edit.from,
      edit.to,
    );
    contents =
      line === null
        ? `${contents.slice(0, lineStart)}${contents.slice(lineEnd < 0 ? end : end + 1)}`
        : `${contents.slice(0, lineStart)}${line}${carriageReturn}${contents.slice(end)}`;
    if (edit.change) replaced.add(edit.change);
  }
  const has = new Set(briefLinesOf(contents).map(foldBriefText));
  const added = card.add.filter((line) => !has.has(foldBriefText(line.text)));
  if (added.length > 0) {
    const lineEnding = contents.includes("\r\n") ? "\r\n" : "\n";
    contents = `${contents.endsWith("\n") || contents.length === 0 ? contents : `${contents}${lineEnding}`}${added
      .map((line) => `${line.text}${lineEnding}`)
      .join("")}`;
  }
  const lines = briefLinesOf(contents);
  const applied =
    card.add.length +
    card.remove.filter((line) => occurrences(lines, line.text) === 0).length +
    card.replace.filter(
      (change) =>
        replaced.has(change) ||
        (!stillReads(lines, change.from, change.to) && occurrences(lines, change.to) > 0),
    ).length;
  return { contents, applied };
};

const decodeCard = Schema.decodeUnknownOption(CadBriefProposalCard);
const decodeResolved = Schema.decodeUnknownOption(CadBriefProposalResolved);

/**
 * The proposals in a chat and the student's decision on each, from every proposal activity of the
 * chat (readCadBriefActivities), oldest first.
 */
export const briefProposalsOf = (
  activities: ReadonlyArray<{
    readonly kind: string;
    readonly turnId: TurnId | null;
    readonly payload: unknown;
  }>,
) => {
  const cards = new Map<CadBriefProposalId, CadBriefProposalCard>();
  const turnIds = new Map<CadBriefProposalId, TurnId | null>();
  const outcomes = new Map<CadBriefProposalId, CadBriefProposalOutcome>();
  const applied = new Map<CadBriefProposalId, number>();
  for (const activity of activities) {
    if (activity.kind === CAD_BRIEF_PROPOSED_ACTIVITY) {
      const card = decodeCard(activity.payload);
      if (Option.isSome(card)) {
        cards.set(card.value.proposalId, card.value);
        turnIds.set(card.value.proposalId, activity.turnId);
      }
    } else if (activity.kind === CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY) {
      const resolved = decodeResolved(activity.payload);
      // The first decision stands; resolve never records a second one.
      if (Option.isSome(resolved) && !outcomes.has(resolved.value.proposalId)) {
        outcomes.set(resolved.value.proposalId, resolved.value.outcome);
        if (resolved.value.applied !== undefined)
          applied.set(resolved.value.proposalId, resolved.value.applied);
      }
    }
  }
  const dismissed = new Set<string>();
  for (const [id, card] of cards)
    if (outcomes.get(id) === "dismissed")
      for (const text of [
        ...card.add.map((line) => line.text),
        ...card.remove.map((line) => line.text),
        ...card.replace.map((change) => change.to),
      ])
        dismissed.add(foldBriefText(text));
  return {
    cards,
    /** The turn each proposal was made in, so its decision is filed under the same turn. */
    turnIds,
    outcomes,
    /** How many of a saved card's changes the save applied (applyBriefProposal). */
    applied,
    /** The card still waiting for the student. A new proposal folds into it, so there is one. */
    open: [...cards.values()].findLast((card) => !outcomes.has(card.proposalId)) ?? null,
    dismissed,
  };
};
