// The assertions about a node, and the editor (Ontology View REQ-07): each assertion's state, text, evidence and
// history; entering one about the node; promoting or rejecting an open one. A refused call shows Memory's error, and a
// call that changed the record is drawn once it returns.
import { useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import {
  enterAssertion,
  promoteAssertion,
  readAssertionsAbout,
  rejectAssertion,
  semanticsRefusal,
  type Assertion,
  type LineRange,
} from '../../platform/semantics';
import { SourceList, sourceOfEvidence, type ListedDocument, type SourceRef } from './sources';

interface EvidenceRow {
  artifactId: string;
  lineStart: string;
  lineEnd: string;
}

const STATE_NAMES: Record<Assertion['state'], string> = { open: 'Open', promoted: 'Promoted', rejected: 'Rejected' };

function History({ a }: { a: Assertion }) {
  return (
    <ol aria-label="History" className="m-0 list-none p-0 text-[12px] text-muted-foreground">
      <li>{a.origin.kind === 'entered' ? `Entered by ${a.origin.actor}, ${a.createdAt}` : `Proposed by run ${a.origin.run}, ${a.createdAt}`}</li>
      {a.history.map((h, i) => (
        <li key={i}>
          {`${h.from} → ${h.to} by ${h.actor}, ${h.at}`}
          {h.reason !== null && h.reason !== '' && `. Reason: ${h.reason}`}
        </li>
      ))}
    </ol>
  );
}

function AssertionItem({ a, documents, onDecided }: { a: Assertion; documents: ListedDocument[]; onDecided: () => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const decide = async (act: () => Promise<Assertion>) => {
    setBusy(true);
    setError(null);
    try {
      await act();
      await onDecided();
    } catch (e) {
      if (!(e instanceof GateError)) setError(semanticsRefusal(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li aria-label={`Assertion ${a.id}`} className="rounded-control border border-border p-2">
      <p className="m-0 mb-1">
        <span data-field="state" className="score-label mr-2 uppercase">
          {STATE_NAMES[a.state]}
        </span>
        <span data-field="text">{a.text}</span>
      </p>
      <p className="score-label m-0 mt-1 text-muted-foreground">Evidence</p>
      <SourceList sources={a.evidence.map(sourceOfEvidence)} documents={documents} label={`Evidence of assertion ${a.id}`} />
      <History a={a} />
      {error !== null && (
        <p role="alert" className="m-0 mt-1 text-destructive">
          {error}
        </p>
      )}
      {a.state === 'open' && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={() => void decide(() => promoteAssertion(a.id))} className="score-ui rounded-control border border-border px-2 py-1">
            Promote
          </button>
          <input
            aria-label={`Reason for rejecting assertion ${a.id}`}
            placeholder="Reason (optional)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="rounded-control border border-border bg-surface-sunken px-2 py-1"
          />
          <button type="button" disabled={busy} onClick={() => void decide(() => rejectAssertion(a.id, reason))} className="score-ui rounded-control border border-border px-2 py-1">
            Reject
          </button>
        </div>
      )}
    </li>
  );
}

function Editor({ iri, documents, prefill, onEntered }: { iri: string; documents: ListedDocument[]; prefill: SourceRef[]; onEntered: () => Promise<void> }) {
  const initial = (): EvidenceRow[] =>
    prefill.flatMap((s) =>
      s.kind === 'library' && s.lineStart !== undefined ? [{ artifactId: s.artifactId, lineStart: String(s.lineStart), lineEnd: String(s.lineEnd ?? s.lineStart) }] : [],
    );
  const [text, setText] = useState('');
  const [further, setFurther] = useState('');
  const [evidence, setEvidence] = useState<EvidenceRow[]>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const prefillKey = JSON.stringify(prefill);
  useEffect(() => setEvidence(initial()), [iri, prefillKey]);

  const change = (i: number, patch: Partial<EvidenceRow>) => setEvidence((rows) => rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  const submit = async () => {
    setBusy(true);
    setError(null);
    const about = [iri, ...further.split('\n').map((s) => s.trim()).filter((s) => s !== '' && s !== iri)];
    // A row with no document chosen is no reference; the rest go as entered, and Memory checks each.
    const refs: LineRange[] = evidence.filter((r) => r.artifactId !== '').map((r) => ({ artifactId: r.artifactId, lineStart: Number(r.lineStart), lineEnd: Number(r.lineEnd) }));
    try {
      await enterAssertion({ text, about: [...new Set(about)], evidence: refs });
      setText('');
      setFurther('');
      await onEntered();
    } catch (e) {
      if (!(e instanceof GateError)) setError(semanticsRefusal(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      aria-label="Enter an assertion"
      className="mt-3 flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3 className="score-subheading m-0">Enter an assertion about this node</h3>
      <label className="flex flex-col gap-1">
        Text
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} className="rounded-control border border-border bg-surface-sunken px-2 py-1" />
      </label>
      <label className="flex flex-col gap-1">
        Further nodes it is about, one IRI per line
        <textarea value={further} onChange={(e) => setFurther(e.target.value)} rows={2} className="rounded-control border border-border bg-surface-sunken px-2 py-1 font-mono text-[12px]" />
      </label>
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1 p-0">Evidence: a document and its lines</legend>
        {evidence.map((r, i) => (
          <div key={i} role="group" aria-label={`Evidence ${i + 1}`} className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              Document
              <select value={r.artifactId} onChange={(e) => change(i, { artifactId: e.target.value })} className="max-w-[220px] rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">Choose…</option>
                {documents.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
                {r.artifactId !== '' && !documents.some((d) => d.id === r.artifactId) && <option value={r.artifactId}>Artifact {r.artifactId}</option>}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              First line
              <input type="number" min={1} value={r.lineStart} onChange={(e) => change(i, { lineStart: e.target.value })} className="w-[80px] rounded-control border border-border bg-surface-sunken px-2 py-1" />
            </label>
            <label className="flex flex-col gap-1">
              Last line
              <input type="number" min={1} value={r.lineEnd} onChange={(e) => change(i, { lineEnd: e.target.value })} className="w-[80px] rounded-control border border-border bg-surface-sunken px-2 py-1" />
            </label>
            <button type="button" onClick={() => setEvidence((rows) => rows.filter((_, n) => n !== i))} className="score-ui rounded-control border border-border px-2 py-1">
              Remove evidence {i + 1}
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setEvidence((rows) => [...rows, { artifactId: '', lineStart: '1', lineEnd: '1' }])}
          className="score-ui self-start rounded-control border border-border px-2 py-1"
        >
          Add evidence
        </button>
      </fieldset>
      {error !== null && (
        <p role="alert" className="m-0 text-destructive">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy} className="score-ui self-start rounded-control bg-primary px-3 py-1 text-primary-foreground">
        Enter assertion
      </button>
    </form>
  );
}

interface Props {
  iri: string;
  documents: ListedDocument[];
  /** The node's own source references; its library ones pre-fill the editor's evidence. */
  sources: SourceRef[];
  /** Called once a call that changed the record returns, so the graph is drawn again around the node. */
  onChanged: () => Promise<void>;
}

export function AssertionPanel({ iri, documents, sources, onChanged }: Props) {
  const [assertions, setAssertions] = useState<Assertion[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = async () => {
    try {
      setAssertions(await readAssertionsAbout(iri));
    } catch (e) {
      if (!(e instanceof GateError)) setError(semanticsRefusal(e));
    }
  };
  useEffect(() => {
    setAssertions(null);
    setError(null);
    void reload();
  }, [iri]);

  const changed = async () => {
    await Promise.all([reload(), onChanged()]);
  };

  return (
    <section aria-label="Assertions" className="mt-4">
      <h3 className="score-subheading m-0 mb-2">Assertions</h3>
      {error !== null && (
        <p role="alert" className="m-0 mb-2 text-destructive">
          {error}
        </p>
      )}
      {assertions === null ? (
        <p className="m-0 text-muted-foreground">Loading…</p>
      ) : assertions.length === 0 ? (
        <p className="m-0 text-muted-foreground">No assertions about this node.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {assertions.map((a) => (
            <AssertionItem key={a.id} a={a} documents={documents} onDecided={changed} />
          ))}
        </ul>
      )}
      <Editor iri={iri} documents={documents} prefill={sources} onEntered={changed} />
    </section>
  );
}
