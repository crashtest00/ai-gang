// The prototype view's platform layer (Prototype View REQ-01's answer, REQ-03's scheme check): Core's read of a
// project's recorded deploy URLs under /api/.
import { getJson } from './api';

/** One beta deploy, as GET /api/prototypes returns it. */
export interface BetaEntry {
  url: string;
  deployedSha: string;
  buildIdentifier: string;
  /** Null when Core recorded no build URL (Core's `build_url` is nullable). */
  buildUrl: string | null;
  recordedAt: string;
}

/** One release candidate's preview, as GET /api/prototypes returns it. */
export interface PreviewEntry {
  url: string;
  /** Null until the Release item's candidate is cut (Core's `candidate_sha` is nullable). */
  candidateSha: string | null;
  id: string;
  display_name: string;
  status: string;
  updatedAt: string;
}

export interface Prototypes {
  beta: BetaEntry[];
  previews: PreviewEntry[];
}

export function readPrototypes(project: string): Promise<Prototypes> {
  return getJson<Prototypes>(`/api/prototypes?project=${encodeURIComponent(project)}`);
}

/** Whether a recorded URL may be a link: only `http` and `https` (REQ-03). Anything else shows as text. */
export function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
