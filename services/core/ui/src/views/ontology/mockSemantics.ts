import type { MockApi } from '../../testing/mockApi';
import type { Assertion, Evidence, Profile, Row, Term } from '../../platform/semantics';
import { AIG, RDF_TYPE, neighboursQuery, nodeQuery, searchQuery, sourcesQuery, type StatementPattern } from './queries';

/**
 * A stand-in for Core's ontology routes as their specification states them (Ontology View REQ-01 … REQ-03 and the
 * assertion relay's three writes, REQ-07): status codes, bodies, the `Vertair-` headers and the CSRF header on a POST.
 * The view and its calls run for real; only Core and Memory are replaced.
 *
 * The query relay is answered from an in-memory set of statements, each in its own graph with a category and source
 * references, as Memory's store holds them. The mock answers only the four queries the view builds: it reads the
 * query's kind and parameters, builds the query again from them with the view's own builders, and refuses with 400 a
 * text that differs, or one that carries no LIMIT. So every query a test sends is checked to be one the view builds.
 *
 * The profile answer's field names are the orchestrator's, shared by the tracks that build REQ-02. The assertion
 * relay's refusals carry Memory's codes and messages (services/memory/semantics/assertions/record.py).
 */

export type Object_ = { iri: string } | { literal: string };

export type MockSource =
  | { artifactId: string; lineStart: number; lineEnd: number }
  | { owner: string; recordClass: string; recordId: string; recordField: string };

export interface MockStatement {
  subject: string;
  property: string;
  object: Object_;
  /** The category's IRI; derived facts by default. */
  category?: string;
  sources?: MockSource[];
}

export interface MockSemanticsOptions {
  statements: MockStatement[];
  profile?: Profile;
  /** Assertions already recorded. */
  assertions?: Assertion[];
  /** The documents' artifact ids an evidence reference may name, with their line counts. */
  artifacts?: Record<string, number>;
  /** Derivation lags: every query answers `Vertair-Incomplete: true` with these reasons. */
  incomplete?: string;
}

const DERIVED = `${AIG}DerivedFact`;
const ASSERTION = `${AIG}Assertion`;
const PROMOTED = `${AIG}PromotedFact`;
const CLAIM = `${AIG}Claim`;
const ABOUT = `${AIG}about`;
const CLAIM_TEXT = `${AIG}claimText`;
const CATEGORY = `${AIG}category`;
const IRI_PREFIX = 'urn:vertair:assertion:';
const AT = '2026-12-23T10:00:00+00:00';

const uri = (value: string): Term => ({ type: 'uri', value });
const lit = (value: string): Term => ({ type: 'literal', value });
const int = (value: number): Term => ({ type: 'literal', value: String(value), datatype: 'http://www.w3.org/2001/XMLSchema#integer' });

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

export function mockSemantics(api: MockApi, options: MockSemanticsOptions) {
  const assertions: Assertion[] = (options.assertions ?? []).map((a) => structuredClone(a));
  let nextId = Math.max(0, ...assertions.map((a) => a.id)) + 1;
  let queryRecord = 0;
  let callRecord = 0;
  const state = {
    /** The SPARQL text of every query sent, in order. */
    queries: [] as string[],
    assertions,
    /** Every assertion relay call, as `METHOD path`. */
    relayCalls: [] as string[],
    /** The next query answers 422, the result-size bound reached. */
    boundNext: false,
    incomplete: options.incomplete,
  };

  /** The statements as Memory's store holds them now: the fixture's, and each open or promoted assertion's node. */
  function statements(): Required<MockStatement>[] {
    const out: Required<MockStatement>[] = options.statements.map((s) => ({ category: DERIVED, sources: [], ...s }));
    for (const a of assertions) {
      if (a.state === 'rejected') continue;
      const category = a.state === 'promoted' ? PROMOTED : ASSERTION;
      const sources: MockSource[] = [{ owner: 'memory', recordClass: 'assertion', recordId: String(a.id), recordField: 'record' }];
      const claim = (property: string, object: Object_) => out.push({ subject: a.iri, property, object, category, sources });
      claim(RDF_TYPE, { iri: CLAIM });
      claim(CATEGORY, { iri: category });
      claim(CLAIM_TEXT, { literal: a.text });
      for (const e of a.about) claim(ABOUT, { iri: e });
    }
    return out;
  }

  const literalOf = (iri: string, property: string) => {
    for (const s of statements()) if (s.subject === iri && s.property === property && 'literal' in s.object) return s.object.literal;
    return undefined;
  };
  const typesOf = (iri: string) => [...new Set(statements().filter((s) => s.subject === iri && s.property === RDF_TYPE && 'iri' in s.object).map((s) => (s.object as { iri: string }).iri))];
  const names = (iri: string): Row => {
    const row: Row = {};
    for (const [name, p] of [['title', 'title'], ['local', 'localIdentifier'], ['documentIdentifier', 'documentIdentifier'], ['text', 'claimText']] as const) {
      const v = literalOf(iri, `${AIG}${p}`);
      if (v !== undefined) row[name] = lit(v);
    }
    return row;
  };
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  function search(term: string, cls: string | undefined): Row[] {
    const rows = new Map<string, Row>();
    for (const s of statements()) {
      if (!(s.property === `${AIG}title` || s.property === `${AIG}localIdentifier`) || !('literal' in s.object)) continue;
      if (!s.object.literal.toLowerCase().includes(term.toLowerCase())) continue;
      const types = typesOf(s.subject);
      if (types.includes(`${AIG}Diagnostic`) || (cls !== undefined && !types.includes(cls))) continue;
      rows.set(`${s.subject}\u0000${s.object.literal}`, { node: uri(s.subject), label: lit(s.object.literal) });
    }
    return [...rows.entries()].sort(([a], [b]) => cmp(a, b)).map(([, r]) => r);
  }

  function node(iri: string): Row[] {
    const typed = statements().filter((s) => s.subject === iri && s.property === RDF_TYPE && 'iri' in s.object);
    const pairs = [...new Set(typed.map((s) => `${(s.object as { iri: string }).iri}\u0000${s.category}`))].sort();
    if (pairs.length === 0) return [names(iri)];
    return pairs.map((p) => {
      const [type, category] = p.split('\u0000');
      return { type: uri(type), category: uri(category), ...names(iri) };
    });
  }

  function neighbours(iri: string, offset: number, size: number): Row[] {
    const seen = new Map<string, { direction: string; property: string; neighbour: string; category: string }>();
    for (const s of statements()) {
      if (s.property === RDF_TYPE || s.property === CATEGORY || !('iri' in s.object)) continue;
      const found =
        s.subject === iri ? { direction: 'out', neighbour: s.object.iri } : s.object.iri === iri ? { direction: 'in', neighbour: s.subject } : null;
      if (found === null) continue;
      const row = { ...found, property: s.property, category: s.category };
      seen.set([row.neighbour, row.property, row.direction, row.category].join('\u0000'), row);
    }
    const all = [...seen.entries()].sort(([a], [b]) => cmp(a, b)).map(([, r]) => r);
    const total = int(all.length);
    const page = all.slice(offset, offset + size);
    if (page.length === 0) return [{ total }];
    return page.map((r) => {
      const types = typesOf(r.neighbour);
      return {
        total,
        direction: lit(r.direction),
        property: uri(r.property),
        neighbour: uri(r.neighbour),
        category: uri(r.category),
        types: lit(types.join(' ')),
        ...names(r.neighbour),
      };
    });
  }

  function sources(p: StatementPattern): Row[] {
    const rows: Row[] = [];
    for (const s of statements()) {
      if (s.subject !== p.subject || s.property !== p.property) continue;
      if (p.object !== undefined && !('iri' in s.object && s.object.iri === p.object)) continue;
      if (s.sources.length === 0) rows.push({ category: uri(s.category) });
      s.sources.forEach((src, n) => {
        const row: Row = { category: uri(s.category), source: uri(`urn:vertair:semantics:source:${rows.length}:${n}`) };
        if ('artifactId' in src) Object.assign(row, { artifact: lit(src.artifactId), lineStart: int(src.lineStart), lineEnd: int(src.lineEnd) });
        else
          Object.assign(row, {
            // Memory states every source reference's artifact id, and a record's is the empty string.
            artifact: lit(''),
            sourceOwner: lit(src.owner),
            recordClass: lit(src.recordClass),
            recordId: lit(src.recordId),
            recordField: lit(src.recordField),
            coreRecord: lit(`${src.owner}:${src.recordClass}:${src.recordId}#${src.recordField}`),
          });
        rows.push(row);
      });
    }
    return rows;
  }

  const unescape = (s: string) => s.replace(/\\(.)/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);

  /** The rows for one query the view builds, or a refusal for any other text. */
  function answerQuery(text: string): Answer {
    const refuse = (error: string): Answer => ({ status: 400, body: { error } });
    const limit = /\nLIMIT (\d+)\n?$/.exec(text);
    if (limit === null) return refuse('mock: the query carries no LIMIT');
    const kind = /^# Ontology view: (\w+)\n/.exec(text)?.[1];
    const focus = /VALUES \?focus \{ <([^>]+)> \}/.exec(text)?.[1];
    let rows: Row[];
    let rebuilt: string;
    if (kind === 'search') {
      const term = unescape(/VALUES \?term \{ "((?:[^"\\]|\\.)*)" \}/.exec(text)?.[1] ?? '');
      const cls = /\?node rdf:type <([^>]+)> \./.exec(text)?.[1];
      rebuilt = searchQuery(term, cls);
      rows = search(term, cls);
    } else if (kind === 'node' && focus !== undefined) {
      rebuilt = nodeQuery(focus);
      rows = node(focus);
    } else if (kind === 'neighbours' && focus !== undefined) {
      const offset = Number(/OFFSET (\d+)/.exec(text)?.[1] ?? NaN);
      const size = Number(/LIMIT (\d+)\n\s+OFFSET/.exec(text)?.[1] ?? NaN);
      rebuilt = neighboursQuery(focus, offset);
      rows = neighbours(focus, offset, size);
    } else if (kind === 'sources') {
      const m = /VALUES \(\?subject \?property(?: \?object)?\) \{ \(<([^>]+)> <([^>]+)>(?: <([^>]+)>)?\) \}/.exec(text);
      if (m === null) return refuse('mock: a sources query names no statement');
      const pattern = { subject: m[1], property: m[2], object: m[3] };
      rebuilt = sourcesQuery(pattern);
      rows = sources(pattern);
    } else {
      return refuse('mock: not a query the ontology view builds');
    }
    if (rebuilt !== text) return refuse('mock: the query differs from the one the view builds for its parameters');
    rows = rows.slice(0, Number(limit[1]));
    return { status: 200, body: { head: { vars: [] }, results: { bindings: rows } }, headers: { 'Content-Type': 'application/sparql-results+json' } };
  }

  function signal(): Record<string, string> {
    const headers: Record<string, string> = { 'Vertair-Incomplete': state.incomplete === undefined ? 'false' : 'true' };
    if (state.incomplete !== undefined) headers['Vertair-Incomplete-Reasons'] = state.incomplete;
    return headers;
  }

  /** Memory's `holds`: some derived statement is about the entity. An assertion's own node is no entity. */
  const held = (entity: string) => !entity.startsWith(IRI_PREFIX) && options.statements.some((s) => s.subject === entity);

  const invalid = (message: string): Answer => ({ status: 400, body: { error: 'invalid-request', message } });

  function enter(body: unknown, actor: string): Answer {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalid('the request body is a JSON object');
    const { text, about, evidence } = body as Record<string, unknown>;
    if (typeof text !== 'string' || text.trim() === '') return invalid("text: the claim's text is a non-empty string");
    if (!Array.isArray(about) || about.length === 0 || !about.every((e) => typeof e === 'string' && e !== '')) return invalid('about: one or more entity IRIs');
    if (new Set(about).size !== about.length) return invalid('about: each entity once');
    if (!Array.isArray(evidence) || evidence.length === 0) return invalid('evidence: one or more evidence references');
    const refs: Evidence[] = [];
    for (const [n, raw] of evidence.entries()) {
      const r = raw as Record<string, unknown>;
      const lines = options.artifacts?.[String(r.artifactId)];
      const ok = Number.isInteger(r.lineStart) && Number.isInteger(r.lineEnd) && 1 <= (r.lineStart as number) && (r.lineStart as number) <= (r.lineEnd as number);
      if (!ok || lines === undefined || (r.lineEnd as number) > lines) {
        return { status: 422, body: { error: 'evidence-unresolved', message: `evidence[${n}]: the location does not exist`, reference: raw, index: n } };
      }
      refs.push({ kind: 'library', artifactId: String(r.artifactId), lineStart: r.lineStart as number, lineEnd: r.lineEnd as number });
    }
    for (const entity of about as string[]) {
      if (!held(entity)) return { status: 422, body: { error: 'unknown-entity', message: `the semantic layer holds no entity ${entity}`, entity } };
    }
    const id = nextId++;
    const a: Assertion = {
      id,
      iri: `${IRI_PREFIX}${id}`,
      text,
      about: about as string[],
      evidence: refs,
      origin: { kind: 'entered', actor },
      state: 'open',
      createdAt: AT,
      history: [],
    };
    assertions.push(a);
    return { status: 201, body: a };
  }

  function decide(id: number, actor: string, to: 'promoted' | 'rejected', reason: string | null): Answer {
    const a = assertions.find((x) => x.id === id);
    if (a === undefined) return { status: 404, body: { error: 'not-found', message: `no assertion ${id}`, assertion: id } };
    const verb = to === 'promoted' ? 'promoted' : 'rejected';
    if (a.state !== 'open') {
      return { status: 409, body: { error: 'invalid-state', message: `assertion ${id} is ${a.state}; only an open assertion can be ${verb}`, assertion: id, state: a.state } };
    }
    a.history.push({ at: AT, actor, from: 'open', to, reason });
    a.state = to;
    return { status: 200, body: a };
  }

  api.on((req): Answer | undefined => {
    const csrf = req.headers.get('X-CSRFToken') === 'tok';
    if (req.path === '/api/semantics/query') {
      if (req.method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
      if (!csrf) return { status: 403, body: { error: 'CSRF token missing or incorrect.' } };
      if (req.headers.get('Content-Type') !== 'application/sparql-query') return { status: 415, body: { error: 'send application/sparql-query' } };
      const text = String(req.body);
      state.queries.push(text);
      const headers: Record<string, string> = { ...signal(), 'Vertair-Query-Record': String(++queryRecord) };
      if (state.boundNext) {
        state.boundNext = false;
        return {
          status: 422,
          body: { error: 'the result passed the result-size bound of 10000 rows; no result is returned, because a result cut short is not complete', bound: 'result-size', limit: 10000, unit: 'rows' },
          headers: { ...headers, 'Vertair-Bound': 'result-size' },
        };
      }
      const a = answerQuery(text);
      return { ...a, headers: { ...headers, ...(a.headers ?? {}) } };
    }
    if (req.path === '/api/semantics/profile' && req.method === 'GET') return { status: 200, body: options.profile ?? { classes: [], properties: [] } };
    const about = /^\/api\/semantics\/assertions\?about=(.+)$/.exec(req.path);
    if (about !== null && req.method === 'GET') {
      const iri = decodeURIComponent(about[1]);
      return { status: 200, body: { about: iri, assertions: assertions.filter((a) => a.about.includes(iri)).sort((x, y) => x.id - y.id) } };
    }
    const relay = /^\/(assertions|proposals)(?:\/(\d+)\/(promote|reject))?$/.exec(req.path);
    if (relay === null) return undefined;
    state.relayCalls.push(`${req.method} ${req.path}`);
    if (req.method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
    if (!csrf) return { status: 403, body: { error: 'CSRF token missing or incorrect.' } };
    if (relay[1] === 'proposals') return { status: 500, body: { error: 'mock: the view never requests proposals' } };
    const body = typeof req.body === 'string' && req.body !== '' ? (JSON.parse(req.body) as unknown) : null;
    let a: Answer;
    if (relay[2] === undefined) a = enter(body, api.username);
    else if (relay[3] === 'promote') a = decide(Number(relay[2]), api.username, 'promoted', null);
    else {
      const reason = (body as { reason?: unknown } | null)?.reason;
      if (reason !== undefined && typeof reason !== 'string') a = invalid('reason: a string, when given');
      else a = decide(Number(relay[2]), api.username, 'rejected', reason ?? null);
    }
    return { ...a, headers: { 'Vertair-Assertion-Call': String(++callRecord) } };
  });

  return state;
}

export type MockSemantics = ReturnType<typeof mockSemantics>;
