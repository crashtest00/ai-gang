// A release, as `GET /api/work-items/<id>/release` gives it, and the acts on it (Release REQ-01, REQ-05, REQ-06).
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

export interface ReleaseCriterion {
  position: number;
  criterion: string;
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

/** Creates a release of `project` at `proposed`. Core answers 201 with the new release. */
export function createRelease(project: string, name: string): Promise<Release> {
  return postJson<Release>('/api/releases', { project, name });
}
