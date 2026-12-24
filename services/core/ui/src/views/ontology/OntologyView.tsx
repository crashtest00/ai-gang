import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GateError } from '../../platform/api';
import { readListing } from '../../platform/library';
import { query, readProfile, semanticsRefusal, type Profile, type QueryAnswer } from '../../platform/semantics';
import type { Route } from '../../route';
import { GraphCanvas, Legend, type Selection } from './GraphCanvas';
import { addPage, clearAround, loadedOffsets, nextOffset, startGraph, type Graph } from './graph';
import { layout, type Point } from './layout';
import { EdgePanel, NodePanel } from './Panels';
import { neighboursQuery, nodeQuery, searchQuery } from './queries';
import { listedDocuments, type ListedDocument } from './sources';
import { VocabularyPanel } from './VocabularyPanel';
import { compact, termLabel } from './vocabulary';

type GraphRoute = Extract<Route, { view: 'graph' }>;

interface Match {
  iri: string;
  label: string;
}

/**
 * The ontology view (Ontology View REQ-04 … REQ-07). It starts from one node, picked by a search or named in the
 * fragment, draws that node and its neighbours one hop away, and draws more only when a person asks: one node's next
 * hop, or the next page of its neighbours. Every read is one bounded query through Core's relay.
 */
export function OntologyView({ route, go }: { route: GraphRoute; go: (next: Route) => void }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [documents, setDocuments] = useState<ListedDocument[]>([]);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [signal, setSignal] = useState<{ incomplete: boolean; reasons: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [term, setTerm] = useState('');
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [showVocabulary, setShowVocabulary] = useState(false);
  const graphRef = useRef<Graph | null>(null);
  const positionsRef = useRef<Record<string, Point>>({});
  const generation = useRef(0);

  const update = useCallback((next: (g: Graph) => Graph) => {
    if (graphRef.current === null) return;
    graphRef.current = next(graphRef.current);
    setGraph(graphRef.current);
  }, []);

  /**
   * Sends one query; the answer's incompleteness signal is the view's. A refusal is shown and answers null. A query
   * may be passed as its builder, so that a builder's refusal (a malformed IRI from the fragment) is shown the same way.
   */
  const run = useCallback(async (sparql: string | (() => string)): Promise<QueryAnswer | null> => {
    try {
      const answer = await query(typeof sparql === 'string' ? sparql : sparql());
      setSignal({ incomplete: answer.incomplete, reasons: answer.reasons });
      return answer;
    } catch (e) {
      if (!(e instanceof GateError)) setError(semanticsRefusal(e));
      return null;
    }
  }, []);

  useEffect(() => {
    let live = true;
    const failed = (e: unknown) => live && !(e instanceof GateError) && setError(semanticsRefusal(e));
    readProfile().then((p) => live && setProfile(p), failed);
    readListing().then((l) => live && setDocuments(listedDocuments(l)), failed);
    return () => {
      live = false;
    };
  }, []);

  /** Reads one more page of `iri`'s neighbours, if any is left. */
  const expand = useCallback(
    async (iri: string) => {
      const g = graphRef.current;
      if (g === null) return;
      const offset = nextOffset(g, iri);
      if (offset === null) return;
      const mine = generation.current;
      const answer = await run(neighboursQuery(iri, offset));
      if (answer === null || mine !== generation.current) return;
      update((current) => addPage(current, iri, offset, answer.rows));
    },
    [run, update],
  );

  /** Reads again every page read for `iri`, after an assertion call changed what is about it. */
  const refresh = useCallback(
    async (iri: string) => {
      const g = graphRef.current;
      if (g === null) return;
      const offsets = loadedOffsets(g, iri);
      const mine = generation.current;
      const answers: { offset: number; answer: QueryAnswer }[] = [];
      for (const offset of offsets) {
        const answer = await run(neighboursQuery(iri, offset));
        if (answer === null || mine !== generation.current) return;
        answers.push({ offset, answer });
      }
      update((current) => answers.reduce((acc, { offset, answer }) => addPage(acc, iri, offset, answer.rows), clearAround(current, iri)));
    },
    [run, update],
  );

  // The start node: its own read, then its first page of neighbours.
  useEffect(() => {
    const start = route.node;
    generation.current++;
    const mine = generation.current;
    graphRef.current = null;
    positionsRef.current = {};
    setGraph(null);
    setSelection(null);
    setError(null);
    if (start === undefined) return;
    void (async () => {
      const own = await run(() => nodeQuery(start));
      if (own === null || mine !== generation.current) return;
      graphRef.current = startGraph(start, own.rows);
      setGraph(graphRef.current);
      setSelection({ kind: 'node', iri: start });
      await expand(start);
    })();
  }, [route.node, run, expand]);

  const positions = useMemo(() => {
    if (graph === null) return {};
    positionsRef.current = layout(graph, positionsRef.current);
    return positionsRef.current;
  }, [graph]);

  const search = async () => {
    setMatches(null);
    const answer = await run(() => searchQuery(term.trim(), route.class));
    if (answer === null) return;
    const seen = new Set<string>();
    const out: Match[] = [];
    for (const row of answer.rows) {
      const iri = row.node?.value;
      if (iri === undefined || seen.has(iri)) continue;
      seen.add(iri);
      out.push({ iri, label: row.label?.value ?? compact(iri) });
    }
    setMatches(out);
  };

  const selectedEdge = selection?.kind === 'edge' && graph !== null ? graph.edges[selection.key] : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-4">
      <h1 className="score-title m-0 mb-3">Ontology</h1>
      {error !== null && (
        <p role="alert" className="mb-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {signal?.incomplete === true && (
        <p role="status" aria-label="Incomplete" className="mb-3 rounded-control border border-caution px-3 py-2">
          The graph is incomplete: {signal.reasons === '' ? 'Memory gave no reason.' : signal.reasons}
        </p>
      )}
      <div className="flex min-h-0 flex-1 gap-4">
        <aside className="flex w-[260px] shrink-0 flex-col gap-3 overflow-y-auto">
          <form
            aria-label="Search the graph"
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <label className="flex flex-col gap-1">
              Title or identifier
              <input type="search" value={term} onChange={(e) => setTerm(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-1" />
            </label>
            {route.class !== undefined && (
              <p className="m-0 text-[12px]" data-field="class-filter">
                Only instances of {termLabel(profile, route.class)}.{' '}
                <button type="button" onClick={() => go({ ...route, class: undefined })} className="text-primary underline">
                  Search every class
                </button>
              </p>
            )}
            <button type="submit" className="score-ui self-start rounded-control border border-border px-2 py-1">
              Search
            </button>
          </form>
          {matches !== null && (
            <ul aria-label="Matches" className="m-0 flex list-none flex-col gap-1 p-0">
              {matches.length === 0 && <li className="text-muted-foreground">No matches.</li>}
              {matches.map((m) => (
                <li key={m.iri}>
                  <button type="button" onClick={() => go({ view: 'graph', node: m.iri, class: route.class })} className="text-left text-primary underline">
                    {m.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button type="button" aria-expanded={showVocabulary} onClick={() => setShowVocabulary((v) => !v)} className="score-ui self-start rounded-control border border-border px-2 py-1">
            Vocabulary
          </button>
          {showVocabulary && profile !== null && (
            <VocabularyPanel profile={profile} selected={route.class} onSelectClass={(iri) => go({ ...route, class: iri })} />
          )}
        </aside>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Legend />
          <div className="min-h-0 flex-1 rounded-container border border-border bg-surface">
            {graph === null ? (
              <p className="m-4 text-muted-foreground">{route.node === undefined ? 'Search for a node to start from.' : error === null ? 'Loading…' : 'No graph to draw.'}</p>
            ) : (
              <GraphCanvas graph={graph} positions={positions} profile={profile} selection={selection} onSelect={setSelection} />
            )}
          </div>
        </div>
        <aside aria-label="Panel" className="w-[340px] shrink-0 overflow-y-auto">
          {graph !== null && selection?.kind === 'node' && (
            <NodePanel key={selection.iri} iri={selection.iri} graph={graph} profile={profile} documents={documents} run={run} onExpand={expand} onChanged={refresh} />
          )}
          {graph !== null && selectedEdge !== undefined && (
            <EdgePanel
              key={selectedEdge.key}
              edge={selectedEdge}
              graph={graph}
              profile={profile}
              documents={documents}
              run={run}
              onSelectNode={(iri) => setSelection({ kind: 'node', iri })}
            />
          )}
        </aside>
      </div>
    </div>
  );
}
