// A story's acceptance, as `GET /api/work-items/<id>/acceptance` gives it (Story Acceptance REQ-07).
import { getJson } from './api';

/** A verifier's verdict on one criterion, as `qe-report` records it. Core may send another; the view then shows it as itself. */
export type CriterionVerdict = 'pass' | 'fail' | 'ambiguous' | 'unverifiable' | (string & {});

/** The project's newest Beta deployment record. */
export interface AcceptanceDeployment {
  id: string;
  revision: string;
  build: string;
  betaUrl: string;
}

/** The story's current check, with its recorded `qe-verdict`. */
export interface AcceptanceCheck {
  id: string;
  verdict: string;
  verdictAt: string;
}

/** One criterion of the story, with the verifier's verdict on it, or null when it has none. */
export interface AcceptanceCriterion {
  position: number;
  criterion: string;
  verdict: CriterionVerdict | null;
  proof: string | null;
  /** What a verifier needs, for an `unverifiable` criterion. */
  needs: string | null;
  /** The ways an `ambiguous` criterion can be read. */
  readings: string[] | null;
}

/** One entry of an acceptance record: a person's decision on one criterion. */
export interface AcceptanceEntry {
  position: number;
  criterion: string;
  decision: string;
  note: string | null;
  acceptedRisk: string | null;
  verifierVerdict: string | null;
}

/** One acceptance record of the story (REQ-03). The deployment and check fields are null when the record had none. */
export interface AcceptanceRecord {
  id: string;
  workItemId: string;
  projectId: string;
  outcome: string;
  acceptedBy: string;
  recordedAt: string;
  deploymentId: string | null;
  revision: string | null;
  buildIdentifier: string | null;
  betaUrl: string | null;
  checkId: string | null;
  verdict: string | null;
  verdictAt: string | null;
  reviewId: string;
  entries: AcceptanceEntry[];
}

/** The whole answer of the read. */
export interface Acceptance {
  status: string;
  canAccept: boolean;
  /** Why `canAccept` is false, in one sentence; null when it is true. */
  reason: string | null;
  reviewId: string;
  deployment: AcceptanceDeployment | null;
  check: AcceptanceCheck | null;
  criteria: AcceptanceCriterion[];
  /** Newest first. */
  records: AcceptanceRecord[];
}

/** Reads a story's acceptance. An item that is not a story rejects with an ApiError of status 404. */
export function readAcceptance(id: string): Promise<Acceptance> {
  return getJson<Acceptance>(`/api/work-items/${encodeURIComponent(id)}/acceptance`);
}
