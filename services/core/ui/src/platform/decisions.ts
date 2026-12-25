// The decisions a person answers in the UI: the two reads and the answer write (Decision Card REQ-01, REQ-06, REQ-14).
import { getJson, postJson } from './api';
import type { WorkItem, WorkItemComment } from './workItems';

/** What Core derives from stored facts about a decision (REQ-02). */
export type Outcome = 'recorded' | 're-presented' | 'answer-taken' | 'open';

/** The comment that the record task's agent reads as the answer; `body` is the text as it was written. */
export interface DecisionAnswer {
  body: string;
  author: string;
  createdAt: string;
  /** The username that passed on an answer given in chat (REQ-10), or null. */
  relayedBy: string | null;
}

/** A decision as GET /api/decisions and GET /api/decisions/<id> return it: the work item's fields and these. */
export interface Decision extends WorkItem {
  /** The number a person says and types (REQ-13): 1, 2, 3 across the installation. An older Core sends none. */
  decisionNumber?: number;
  description: string | null;
  created_at: string;
  /** Oldest first. */
  comments: WorkItemComment[];
  outcome: Outcome;
  answer: DecisionAnswer | null;
  /** `status` is the baseline status, and `statusSince` the time the task took it. */
  recordTask: { id: string; status: string; statusSince: string };
  record: { id: string; chosenOptionNumber: number; whatHappens: string; reason: string } | null;
  /** The id of the decision that puts this one again, or null. */
  rePresentedBy: string | null;
}

export interface DecisionQuery {
  project?: string;
  /** Only the value `me`: the decisions put to the session's person. */
  assignee?: 'me';
  /** `all` adds the closed decisions; Core's default is `open`. */
  state?: 'open' | 'all';
}

/** Reads the decisions matching every parameter given, oldest first. */
export function readDecisions(query: DecisionQuery = {}): Promise<Decision[]> {
  const params = new URLSearchParams();
  if (query.project !== undefined) params.set('project', query.project);
  if (query.assignee !== undefined) params.set('assignee', query.assignee);
  if (query.state !== undefined) params.set('state', query.state);
  const search = params.toString();
  return getJson<Decision[]>(`/api/decisions${search === '' ? '' : `?${search}`}`);
}

/** Reads one decision, open or closed. */
export function readDecision(id: string): Promise<Decision> {
  return getJson<Decision>(`/api/decisions/${encodeURIComponent(id)}`);
}

/** One option with the text in the box as its reason, or the person's own answer in that text (REQ-14). */
export type DecisionChoice = { option: number; reason: string } | { own: string };

/**
 * Answers a decision with one option, where blank text is no reason and is not sent, or with an own answer, which never
 * carries a reason. Resolves the decision as it then reads.
 */
export function answerDecision(id: string, choice: DecisionChoice): Promise<Decision> {
  const body = 'own' in choice ? { own: choice.own } : choice.reason.trim() === '' ? { option: choice.option } : choice;
  return postJson<Decision>(`/api/decisions/${encodeURIComponent(id)}/answer`, body);
}

/** "Decision N" for a decision that has a number, else null: an older Core sends none (REQ-13). */
export function decisionLabel(decision: Pick<Decision, 'decisionNumber'>): string | null {
  const n = decision.decisionNumber;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? `Decision ${n}` : null;
}
