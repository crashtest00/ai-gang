// The ontology view's platform layer (Ontology View REQ-01 … REQ-03, REQ-07): Core's relays of the semantic layer's
// query operation, its vocabulary and its assertion reads, all under /api/, and the assertion relay's three writes.
import { ApiError, call, getJson, postJson } from './api';

/** One SPARQL result term, as the SPARQL 1.1 JSON results format gives it. */
export interface Term {
  type: 'uri' | 'literal' | 'bnode' | 'triple';
  value: string;
  datatype?: string;
  'xml:lang'?: string;
}

export type Row = Record<string, Term | undefined>;

/** A query's rows and the incompleteness signal Memory sent with them (`Vertair-Incomplete`, its reasons). */
export interface QueryAnswer {
  rows: Row[];
  incomplete: boolean;
  reasons: string;
}

/** Sends one SPARQL query through Core's relay (REQ-01). A refusal, a bound reached included, rejects with ApiError. */
export async function query(sparql: string): Promise<QueryAnswer> {
  const response = await call('/api/semantics/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
    body: sparql,
  });
  const body = (await response.json()) as { results?: { bindings?: Row[] } };
  return {
    rows: body.results?.bindings ?? [],
    incomplete: response.headers.get('Vertair-Incomplete') === 'true',
    reasons: response.headers.get('Vertair-Incomplete-Reasons') ?? '',
  };
}

/** A class of the built-in profile, as GET /api/semantics/profile lists it (REQ-02). */
export interface ProfileClass {
  iri: string;
  label: string | null;
  comment: string | null;
  subClassOf: string[];
}

/** A typed property of the built-in profile (REQ-02). */
export interface ProfileProperty {
  iri: string;
  kind: 'object' | 'datatype' | 'property';
  label: string | null;
  comment: string | null;
  subPropertyOf: string[];
  domain: string[];
  range: string[];
}

export interface Profile {
  classes: ProfileClass[];
  properties: ProfileProperty[];
}

export function readProfile(): Promise<Profile> {
  return getJson<Profile>('/api/semantics/profile');
}

/** An evidence reference as the assertion record gives it (Assertions REQ-01). */
export type Evidence =
  | { kind: 'library'; artifactId: string; lineStart: number; lineEnd: number; sourceUpdatedAt?: string; digest?: string }
  | { kind: 'record'; owner: string; recordClass: string; recordId: string; recordField: string; digest?: string };

export interface HistoryEntry {
  at: string;
  actor: string;
  from: string;
  to: string;
  reason: string | null;
}

/** One assertion, in every state, as Memory's read returns it. */
export interface Assertion {
  id: number;
  iri: string;
  text: string;
  about: string[];
  evidence: Evidence[];
  origin: { kind: 'entered'; actor: string } | { kind: 'proposed'; run: string };
  state: 'open' | 'promoted' | 'rejected';
  createdAt: string;
  history: HistoryEntry[];
}

/** The assertions about one node, oldest first (REQ-03's relay of `GET /assertions?about=`). */
export async function readAssertionsAbout(iri: string): Promise<Assertion[]> {
  const body = await getJson<{ about: string; assertions: Assertion[] }>(`/api/semantics/assertions?about=${encodeURIComponent(iri)}`);
  return body.assertions;
}

/** A library line range, the one evidence form the editor enters (REQ-07). */
export interface LineRange {
  artifactId: string;
  lineStart: number;
  lineEnd: number;
}

/** Enters an assertion through Core's relay, `POST /assertions`; resolves the recorded assertion. */
export function enterAssertion(entry: { text: string; about: string[]; evidence: LineRange[] }): Promise<Assertion> {
  return postJson<Assertion>('/assertions', entry);
}

export function promoteAssertion(id: number): Promise<Assertion> {
  return postJson<Assertion>(`/assertions/${id}/promote`, {});
}

/** Rejects an open assertion, with the reason when one is given. */
export function rejectAssertion(id: number, reason: string): Promise<Assertion> {
  return postJson<Assertion>(`/assertions/${id}/reject`, reason.trim() === '' ? {} : { reason: reason.trim() });
}

/** What the page shows for a refused call: Memory's (or Core's) message, with its error code when it has one. */
export function semanticsRefusal(e: unknown): string {
  if (e instanceof ApiError) {
    const { error, message } = e.body;
    if (typeof message === 'string' && typeof error === 'string') return `${message} (${error})`;
    if (typeof error === 'string') return error;
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}
