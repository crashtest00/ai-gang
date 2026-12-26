// A release, as `GET /api/work-items/<id>/release` gives it, and the acts on it (Release REQ-01, REQ-05 to REQ-07; Verdict REQ-04 to REQ-06).
import type { AcceptanceCriterion, AcceptanceWriteEntry } from './acceptance';
import { getJson, postJson } from './api';

/** Why the proposed version is what it is. Core may send another; the view then shows it as itself. */
export type ProposalRule = 'declared' | 'first-release' | 'major' | 'minor' | 'patch' | (string & {});

/** A story or a work item of the release, with its status at the cut. */
export interface ReleaseItem {
  id: string;
  name: string;
  status: string;
}

/** A pull request of the release that belongs to no work item. */
export interface ReleasePullRequest {
  url: string;
  commit: string;
  branch: string;
}

/** What the release holds, recorded when the candidate is cut. */
export interface ReleaseContents {
  stories: ReleaseItem[];
  /** Work items that belong to no story. */
  items: ReleaseItem[];
  pullRequests: ReleasePullRequest[];
  /** Commits that belong to no work item, as their full SHA. */
  commits: string[];
}

/** One criterion of the release, with the verifier's verdict on it, as a story's criterion has it. */
export type ReleaseCriterion = AcceptanceCriterion;

/** The check of the release's candidate. `verdict` and its time are null while it has no verdict that counts. */
export interface ReleaseCheck {
  id: string;
  status: string;
  verdict: string | null;
  /** Sent back as Core gave it, and never parsed into a date for that, which would lose its microseconds. */
  verdictAt: string | null;
}

/** The whole answer of the read and of each act. */
export interface Release {
  id: string;
  project: string;
  name: string;
  status: string;
  /** False when the project's statuses live in an external tracker. */
  recorded: boolean;
  canRequest: boolean;
  canCancel: boolean;
  canApprove: boolean;
  /** True when the check ended with no verdict and can run again. */
  canCheck: boolean;
  /** Why the person may not approve; null when they may. */
  reason: string | null;
  notes: string | null;
  candidateSha: string | null;
  buildIdentifier: string | null;
  previewUrl: string | null;
  baseSha: string | null;
  lastVersionTag: string | null;
  proposedVersion: string | null;
  proposalRule: ProposalRule | null;
  version: string | null;
  mergeSha: string | null;
  deployedAt: string | null;
  tag: string | null;
  /** Null before the cut. */
  contents: ReleaseContents | null;
  /** Null when the candidate has no check. */
  check: ReleaseCheck | null;
  criteria: ReleaseCriterion[];
}

const path = (id: string) => `/api/work-items/${encodeURIComponent(id)}/release`;

/** Reads a release. An item that is not a release rejects with an ApiError of status 404. */
export function readRelease(id: string): Promise<Release> {
  return getJson<Release>(path(id));
}

/** Requests the release. `status` is the status the person read; Core refuses with 409 when it has moved since. */
export function requestRelease(id: string, status: string): Promise<Release> {
  return postJson<Release>(`${path(id)}/request`, { status });
}

/** Cancels the release, with the status the person read, as `requestRelease` does. */
export function cancelRelease(id: string, status: string): Promise<Release> {
  return postJson<Release>(`${path(id)}/cancel`, { status });
}

/** One entry of an approval. A person who does not accept a release cancels it, so no entry is `rejected` (Release REQ-07). */
export interface ReleaseEntry extends AcceptanceWriteEntry {
  decision: 'accepted' | 'accepted-with-qualification';
}

/** The body of an approval. The status, the candidate, the check and the verdict's time are those that the page showed. */
export interface ReleaseApprovalWrite {
  status: string;
  candidateSha: string;
  version: string;
  notes: string;
  checkId: string | null;
  verdictAt: string | null;
  entries: ReleaseEntry[];
}

/** Approves the release. Core refuses with 409, and writes nothing, when what the page showed has changed. */
export function approveRelease(id: string, body: ReleaseApprovalWrite): Promise<Release> {
  return postJson<Release>(`${path(id)}/approve`, body);
}

/** Runs the release's check again. `status` is the check's, as the person read it. */
export function runCheckAgain(id: string, status: string): Promise<Release> {
  return postJson<Release>(`${path(id)}/check`, { status });
}

/** Creates a release of `project` at `proposed`. Core answers 201 with the new release. */
export function createRelease(project: string, name: string): Promise<Release> {
  return postJson<Release>('/api/releases', { project, name });
}
