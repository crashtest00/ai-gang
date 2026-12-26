// The search panel's one read: GET /api/search (Universal Search REQ-02, REQ-07, REQ-08).
import { call } from './api';

/** Which test found a result: its id or external key, its name or path, or the words of its text. */
export type Matched = 'id' | 'name' | 'text';

/** A decision or a work item, as the search names it. */
export interface ItemResult {
  id: string;
  external_key: string | null;
  display_name: string;
  type: string;
  status: string;
  project: string;
  matched: Matched;
}

/** A library document, as the search names it. */
export interface DocumentResult {
  /** What GET /api/documents/<ref> accepts: `git/<repo>/<path>`, or an uploaded document's id. */
  ref: string;
  /** The document's record id; null for a file without a record. */
  id: string | null;
  /** `<repo>/<path>`, the original file name, or the id when there is no file name. */
  name: string;
  documentType: string | null;
  status: string | null;
  matched: Matched;
}

/** One group of the answer: every match's count and at most 20 results in Core's order, or why the group could not be searched. */
export type SearchGroup<T> = { total: number; results: T[] } | { error: string };

/** The answer of GET /api/search: the three groups are always there. */
export interface SearchAnswer {
  decisions: SearchGroup<ItemResult>;
  workItems: SearchGroup<ItemResult>;
  documents: SearchGroup<DocumentResult>;
}

/**
 * Searches for `text`, as given; Core trims it and checks its length. `signal` cancels the request and the read of its body.
 * A 400 rejects with an ApiError whose message is Core's reason; a 401 or a refusing 403 with a GateError.
 */
export async function searchFor(text: string, signal?: AbortSignal): Promise<SearchAnswer> {
  const params = new URLSearchParams({ q: text });
  const response = await call(`/api/search?${params.toString()}`, { signal });
  return (await response.json()) as SearchAnswer;
}
