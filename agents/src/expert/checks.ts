// What code does with the model's final turn and with cannot_answer, as pure functions over what the run has
// shown the model. Nothing here calls anything or reads a clock: the same text and the same passages always give
// the same reply and citations.
//
// The answer is the model's own prose. Code checks nothing it says: it rewrites the passage handles the model
// wrote in square brackets into citation numbers, and copies each passage so named into a citation. The number
// rule below is not applied to the answer; the orchestrator and the evaluation use it.

import type { Citation } from '../../../shared/agent-contract.ts';

// ---------- The number rule ----------

const FOOTNOTE_MARK = /\[\^[^\]]*\]/g;

export function withoutFootnoteMarks(text: string): string {
  return text.replace(FOOTNOTE_MARK, '');
}

// A text as its numbers are read: footnote marks removed, then ^{x} and _{x} written as x, then thousands
// separators removed. So 10^{6} reads as 106, on both sides alike.
export function numberForm(text: string): string {
  return withoutFootnoteMarks(text)
    .replace(/\^\{([^}]*)\}/g, '$1')
    .replace(/_\{([^}]*)\}/g, '$1')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}

const NUMBER = /\d+(?:\.\d+)?/g;

// Every number in a text: a run of digits with an optional decimal part, as written.
export function numbersIn(text: string): string[] {
  return numberForm(text).match(NUMBER) ?? [];
}

// ---------- The answer ----------

// A passage the model has been shown, and what a citation of it carries.
export type ShownPassage = {
  handle: string;
  passageId: string;
  text: string;
  names: string[];
  section: string;
  setId: string;
  version: number;
  effectiveDate: string;
  source: string;
};

// A marker group: "[", one or more handles separated by a comma and any spaces or tabs, then "]". A handle is P and a
// positive whole number with no leading zero. Nothing else is a marker: [p1], [P01], [ P1 ], [P1-P3], [P1; P3] and a
// bare P1 are text. A run of groups written directly one after another ([P9][P1]) is read as one unit, with the
// spaces or tabs directly before it.
const GROUP = String.raw`\[(?:P[1-9]\d*(?:,[ \t]*P[1-9]\d*)*)\]`;
const MARKER_RUN = new RegExp(String.raw`([ \t]*)((?:${GROUP})+)`, 'g');
const GROUP_HANDLES = /\[([^\]]*)\]/g;

export type CitedReply = { reply: string; citations: Citation[] };

// The reply for the model's final text. Each handle of a passage shown in this run (by handle) is written as that
// passage's citation number, numbered from 1 in the order first named, and each other handle is removed. A group
// becomes one [n] for each distinct shown passage it names, in the order written. A run of groups that keeps no
// handle is removed with the spaces or tabs directly before it; a run that keeps one keeps them. The result is then
// trimmed. The citations are the passages named, each once, in citation-number order, each with the passage's whole
// text as its quote.
export function citedReply(finalText: string, shown: ReadonlyMap<string, ShownPassage>): CitedReply {
  const numbers = new Map<string, number>();
  const cited: ShownPassage[] = [];
  const numberOf = (handle: string): string | undefined => {
    const passage = shown.get(handle);
    if (passage === undefined) return undefined;
    let number = numbers.get(handle);
    if (number === undefined) {
      cited.push(passage);
      number = cited.length;
      numbers.set(handle, number);
    }
    return `[${number}]`;
  };
  const rewritten = finalText.replace(MARKER_RUN, (_whole, before: string, groups: string) => {
    const kept = [...groups.matchAll(GROUP_HANDLES)]
      .flatMap((group) => [...new Set((group[1] ?? '').split(/,[ \t]*/))].map(numberOf))
      .filter((number): number is string => number !== undefined);
    return kept.length === 0 ? '' : `${before}${kept.join('')}`;
  });
  const reply = rewritten.trim();
  return { reply, citations: cited.map(citationOf) };
}

function citationOf(passage: ShownPassage): Citation {
  return {
    drug: passage.names.join(', '),
    section: passage.section,
    quote: passage.text,
    set_id: passage.setId,
    version: passage.version,
    effective_date: passage.effectiveDate,
    source: passage.source,
    passage: passage.passageId,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------- cannot_answer ----------

export const CANNOT_ANSWER_REASONS = ['no_label', 'label_does_not_answer', 'not_a_label_question'] as const;
export type CannotAnswerReason = (typeof CANNOT_ANSWER_REASONS)[number];

// What the run knows that decides whether a reason is accepted. Only calls the retrieval service answered count.
export type RetrievalHistory = {
  // Each find_labels call answered, with how many labels it returned.
  finds: Array<{ labels: number }>;
  // Each label a search was answered for, once, in the order first searched.
  searched: Array<{ names: string[]; version: number; effectiveDate: string }>;
};

export type CannotAnswerVerdict = { accepted: true; reason: CannotAnswerReason; reply: string } | { accepted: false; problem: string };

function dated(yyyymmdd: string): string {
  return /^\d{8}$/.test(yyyymmdd) ? `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6)}` : yyyymmdd;
}

export function checkCannotAnswer(input: unknown, history: RetrievalHistory): CannotAnswerVerdict {
  const given = isRecord(input) ? input['reason'] : undefined;
  const reason = CANNOT_ANSWER_REASONS.find((candidate) => candidate === given);
  if (reason === undefined) {
    return { accepted: false, problem: `The reason must be one of ${CANNOT_ANSWER_REASONS.join(', ')}.` };
  }

  if (reason === 'not_a_label_question') {
    return { accepted: true, reason, reply: 'The message does not ask what a drug label says, so it was not answered from the labels.' };
  }

  if (reason === 'no_label') {
    if (history.finds.length === 0) {
      return { accepted: false, problem: 'Reason "no_label" needs find_labels to have been called in this run. Call find_labels first.' };
    }
    if (history.finds.some((find) => find.labels > 0)) {
      return { accepted: false, problem: 'Reason "no_label" is not accepted: find_labels returned a label in this run. Search that label.' };
    }
    // The name searched is not repeated here: the model wrote it, and a message can steer what the model writes.
    // It is in the find_labels tool step.
    return {
      accepted: true,
      reason,
      reply: 'No approved label was found for the drug named in the message, so the question cannot be answered from a label.',
    };
  }

  if (history.searched.length === 0) {
    return { accepted: false, problem: 'Reason "label_does_not_answer" needs at least one search of a label in this run. Call search_label first.' };
  }
  const labels = history.searched.map((label) => `${label.names.join(', ')} (version ${label.version}, dated ${dated(label.effectiveDate)})`);
  return {
    accepted: true,
    reason,
    reply:
      labels.length === 1
        ? `The label searched, ${labels[0] ?? ''}, does not answer this question.`
        : `The labels searched, ${labels.join('; ')}, do not answer this question.`,
  };
}

// ---------- A reply placed after others ----------

// A reply with every citation number in it, [n] for a positive whole number n, moved on by `by`, wherever it stands
// and however many stand together ([1][2]), for a reply placed after others whose citations come first in one list.
// Nothing else in the reply changes: a footnote mark such as [^1] is not a citation number.
export function withCitationsMovedBy(reply: string, by: number): string {
  return reply.replace(/\[([1-9]\d*)\]/g, (_whole, number: string) => `[${Number(number) + by}]`);
}
