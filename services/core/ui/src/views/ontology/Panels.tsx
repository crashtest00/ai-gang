// The panel a selected node or edge opens (Ontology View REQ-05): its IRI, its class or property, its label, its
// category and its source references. A node's panel also offers the next hop and the node's assertions (REQ-07).
import { useEffect, useState, type ReactNode } from 'react';
import { GateError } from '../../platform/api';
import { semanticsRefusal, type Profile, type QueryAnswer } from '../../platform/semantics';
import { AssertionPanel } from './AssertionPanel';
import { nodeName } from './GraphCanvas';
import { CATEGORY_NAMES, categoryOf, nextOffset, type Graph, type GraphEdge } from './graph';
import { PAGE_SIZE, RDF_TYPE, sourcesQuery, type StatementPattern } from './queries';
import { SourceList, sourceOfRow, type ListedDocument, type SourceRef } from './sources';
import { compact, termLabel } from './vocabulary';

type Run = (sparql: string) => Promise<QueryAnswer | null>;

/** One graph's statement: its category's IRI and one of its source references (null for a graph with none). */
interface Entry {
  category: string;
  source: SourceRef | null;
}

/** The categories and source references of the statements a pattern matches, read when the pattern changes. */
function useSources(run: Run, pattern: StatementPattern): Entry[] | null {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const key = JSON.stringify(pattern);
  useEffect(() => {
    let live = true;
    setEntries(null);
    run(sourcesQuery(pattern)).then((answer) => {
      if (!live || answer === null) return;
      setEntries(answer.rows.flatMap((row) => (row.category === undefined ? [] : [{ category: row.category.value, source: sourceOfRow(row) }])));
    });
    return () => {
      live = false;
    };
  }, [key]); // the pattern's own value, not its object identity
  return entries;
}

/** Each source reference once, in the order read. */
function distinctSources(entries: Entry[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const { source } of entries) {
    if (source === null || seen.has(JSON.stringify(source))) continue;
    seen.add(JSON.stringify(source));
    out.push(source);
  }
  return out;
}

const categoryText = (entries: Entry[]) => {
  const categories = [...new Set(entries.map((e) => e.category))];
  return categories.length === 0 ? 'None' : categories.map((c) => CATEGORY_NAMES[categoryOf(c)]).join(', ');
};

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="mb-2">
      <dt className="score-label text-muted-foreground">{name}</dt>
      <dd className="m-0 break-all">{children}</dd>
    </div>
  );
}

interface NodeProps {
  iri: string;
  graph: Graph;
  profile: Profile | null;
  documents: ListedDocument[];
  run: Run;
  onExpand: (iri: string) => Promise<void>;
  onChanged: (iri: string) => Promise<void>;
}

export function NodePanel({ iri, graph, profile, documents, run, onExpand, onChanged }: NodeProps) {
  const node = graph.nodes[iri];
  const read = useSources(run, { subject: iri, property: RDF_TYPE });
  const sources = read === null ? null : distinctSources(read);
  const paging = graph.paging[iri];
  const next = nextOffset(graph, iri);
  const [error, setError] = useState<string | null>(null);
  const expand = () => onExpand(iri).catch((e: unknown) => !(e instanceof GateError) && setError(semanticsRefusal(e)));
  const left = paging === undefined ? null : paging.total - paging.loaded;

  return (
    <section aria-label="Node" className="flex flex-col">
      <h2 className="score-heading m-0 mb-3 break-all">{nodeName(node, iri)}</h2>
      <dl className="m-0">
        <Field name="IRI">
          <code data-field="iri">{iri}</code>
        </Field>
        <Field name="Class">
          <span data-field="class">{node === undefined || node.types.length === 0 ? 'None declared' : node.types.map((t) => `${termLabel(profile, t)} (${compact(t)})`).join(', ')}</span>
        </Field>
        <Field name="Label">
          <span data-field="label">{node?.label ?? 'None'}</span>
        </Field>
        <Field name="Category">
          <span data-field="category">{read === null ? 'Loading…' : categoryText(read)}</span>
        </Field>
        <Field name="Source references">
          {read === null ? <span className="text-muted-foreground">Loading…</span> : <SourceList sources={sources ?? []} documents={documents} label="Source references" />}
        </Field>
      </dl>
      {paging === undefined ? (
        <button type="button" onClick={() => void expand()} className="score-ui self-start rounded-control border border-border px-2 py-1">
          Expand one hop
        </button>
      ) : (
        <p className="m-0" data-field="paging">
          {left === 0 ? `All ${paging.total} neighbour statements drawn.` : `${left} of ${paging.total} neighbour statements not drawn.`}
          {next !== null && (
            <button type="button" onClick={() => void expand()} className="score-ui ml-2 rounded-control border border-border px-2 py-1">
              Load the next {Math.min(PAGE_SIZE, left ?? PAGE_SIZE)}
            </button>
          )}
        </p>
      )}
      {error !== null && (
        <p role="alert" className="m-0 mt-2 text-destructive">
          {error}
        </p>
      )}
      <AssertionPanel iri={iri} documents={documents} sources={sources ?? []} onChanged={() => onChanged(iri)} />
    </section>
  );
}

interface EdgeProps {
  edge: GraphEdge;
  graph: Graph;
  profile: Profile | null;
  documents: ListedDocument[];
  run: Run;
  onSelectNode: (iri: string) => void;
}

export function EdgePanel({ edge, graph, profile, documents, run, onSelectNode }: EdgeProps) {
  const read = useSources(run, { subject: edge.subject, property: edge.property, object: edge.object });
  // A statement in several graphs may have several categories; the edge is drawn once per category, and its panel shows
  // the sources of the graphs of its own.
  const sources = read === null ? null : distinctSources(read.filter((e) => e.category === edge.categoryIri));
  const end = (iri: string) => (
    <button type="button" onClick={() => onSelectNode(iri)} className="text-left text-primary underline">
      {nodeName(graph.nodes[iri], iri)}
    </button>
  );
  return (
    <section aria-label="Edge" className="flex flex-col">
      <h2 className="score-heading m-0 mb-3">{termLabel(profile, edge.property)}</h2>
      <dl className="m-0">
        <Field name="Property">
          <code data-field="iri">{edge.property}</code>
        </Field>
        <Field name="Label">
          <span data-field="label">{termLabel(profile, edge.property)}</span>
        </Field>
        <Field name="From">{end(edge.subject)}</Field>
        <Field name="To">{end(edge.object)}</Field>
        <Field name="Category">
          <span data-field="category">{CATEGORY_NAMES[edge.category]}</span>
        </Field>
        <Field name="Source references">
          {sources === null ? <span className="text-muted-foreground">Loading…</span> : <SourceList sources={sources} documents={documents} label="Source references" />}
        </Field>
      </dl>
    </section>
  );
}
