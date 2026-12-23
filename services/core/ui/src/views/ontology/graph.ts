// The part of the semantic layer's graph the view has drawn so far (Ontology View REQ-04): the nodes, the edges between
// them and, for each node whose neighbours were read, how many of them are drawn. It grows one page at a time and is
// never the whole graph.
import type { Row } from '../../platform/semantics';
import { AIG, PAGE_SIZE } from './queries';

/** A statement's category, as its metadata graph gives it (`aig:category`). */
export type Category = 'derived' | 'open' | 'promoted' | 'other';

export const CATEGORY_IRIS: Record<string, Category> = {
  [`${AIG}DerivedFact`]: 'derived',
  [`${AIG}Assertion`]: 'open',
  [`${AIG}PromotedFact`]: 'promoted',
};

/** What the legend and the panel call each category. */
export const CATEGORY_NAMES: Record<Category, string> = {
  derived: 'Derived fact',
  open: 'Open assertion',
  promoted: 'Promoted fact',
  other: 'Other category',
};

export function categoryOf(iri: string | undefined): Category {
  return iri === undefined ? 'other' : (CATEGORY_IRIS[iri] ?? 'other');
}

export interface GraphNode {
  iri: string;
  types: string[];
  /** Its title, local identifier, document identifier or claim text, in that order; null when it has none. */
  label: string | null;
  /** A claim's own category (open or promoted); null for any other node. */
  category: Category | null;
}

export interface GraphEdge {
  key: string;
  subject: string;
  property: string;
  object: string;
  category: Category;
  /** The category's IRI as Memory gave it. */
  categoryIri: string;
}

/** For a node whose neighbours were read: how many neighbour rows are drawn, of how many. */
export interface Paging {
  loaded: number;
  total: number;
}

export interface Graph {
  start: string;
  nodes: Record<string, GraphNode>;
  edges: Record<string, GraphEdge>;
  paging: Record<string, Paging>;
}

const CLAIM = `${AIG}Claim`;

const value = (row: Row, name: string) => row[name]?.value;

function labelOf(row: Row): string | null {
  return value(row, 'title') ?? value(row, 'local') ?? value(row, 'documentIdentifier') ?? value(row, 'text') ?? null;
}

/** The graph holding the start node alone, as its own read describes it. */
export function startGraph(iri: string, rows: Row[]): Graph {
  const types = [...new Set(rows.map((r) => value(r, 'type')).filter((t): t is string => t !== undefined))].sort();
  const claim = types.includes(CLAIM);
  const categoryRow = rows.find((r) => value(r, 'type') === CLAIM);
  const node: GraphNode = {
    iri,
    types,
    label: rows.map(labelOf).find((l) => l !== null) ?? null,
    category: claim ? categoryOf(categoryRow === undefined ? undefined : value(categoryRow, 'category')) : null,
  };
  return { start: iri, nodes: { [iri]: node }, edges: {}, paging: {} };
}

export const edgeKey = (subject: string, property: string, object: string, category: string) => `${subject}\u0000${property}\u0000${object}\u0000${category}`;

/** Adds one page of `iri`'s neighbours read from `offset`. A node already drawn keeps what it had and gains a type or label. */
export function addPage(graph: Graph, iri: string, offset: number, rows: Row[]): Graph {
  const nodes = { ...graph.nodes };
  const edges = { ...graph.edges };
  let total = graph.paging[iri]?.total ?? 0;
  let drawn = 0;
  for (const row of rows) {
    const t = value(row, 'total');
    if (t !== undefined) total = Number(t);
    const neighbour = value(row, 'neighbour');
    const property = value(row, 'property');
    const categoryIri = value(row, 'category');
    if (neighbour === undefined || property === undefined || categoryIri === undefined) continue;
    drawn++;
    const types = (value(row, 'types') ?? '').split(' ').filter((s) => s !== '').sort();
    const category = categoryOf(categoryIri);
    const before = nodes[neighbour];
    nodes[neighbour] = {
      iri: neighbour,
      types: before === undefined ? types : [...new Set([...before.types, ...types])].sort(),
      label: before?.label ?? labelOf(row),
      category: types.includes(CLAIM) || before?.category != null ? category : null,
    };
    const [subject, object] = value(row, 'direction') === 'in' ? [neighbour, iri] : [iri, neighbour];
    const key = edgeKey(subject, property, object, categoryIri);
    edges[key] = { key, subject, property, object, category, categoryIri };
  }
  const loaded = Math.min(total, Math.max(graph.paging[iri]?.loaded ?? 0, offset + drawn));
  return { ...graph, nodes, edges, paging: { ...graph.paging, [iri]: { loaded, total } } };
}

/** The offset of the next page to read for `iri`, or null when every neighbour is drawn. */
export function nextOffset(graph: Graph, iri: string): number | null {
  const p = graph.paging[iri];
  if (p === undefined) return 0;
  return p.loaded < p.total ? p.loaded : null;
}

/** The offsets of the pages read so far for `iri`, which a refresh reads again. */
export function loadedOffsets(graph: Graph, iri: string): number[] {
  const loaded = graph.paging[iri]?.loaded ?? 0;
  const out = [0];
  for (let o = PAGE_SIZE; o < loaded; o += PAGE_SIZE) out.push(o);
  return out;
}

/**
 * Forgets `iri`'s edges and paging before its pages are read again, after an assertion call changed what is about it.
 * A node left with no edge is dropped, unless it is the start node or `iri` itself.
 */
export function clearAround(graph: Graph, iri: string): Graph {
  const edges = Object.fromEntries(Object.entries(graph.edges).filter(([, e]) => e.subject !== iri && e.object !== iri));
  const linked = new Set(Object.values(edges).flatMap((e) => [e.subject, e.object]));
  const nodes = Object.fromEntries(Object.entries(graph.nodes).filter(([n]) => n === graph.start || n === iri || linked.has(n)));
  const paging = Object.fromEntries(Object.entries(graph.paging).filter(([n]) => n !== iri && n in nodes));
  return { ...graph, nodes, edges, paging };
}
