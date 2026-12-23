// Source references, and where each opens (Ontology View REQ-05). A library reference opens its document in the
// document view, found by its artifact id in GET /api/documents, with its lines named beside the link. A Core work
// item's record opens the item's admin page, as the task view's cards do. Any other reference is text.
import type { Listing, TreeEntry } from '../../platform/library';
import type { Evidence, Row } from '../../platform/semantics';
import { formatRoute } from '../../route';

export type SourceRef =
  | { kind: 'library'; artifactId: string; lineStart?: number; lineEnd?: number }
  | { kind: 'record'; owner: string; recordClass: string; recordId: string; recordField?: string }
  | { kind: 'text'; text: string };

/** A document the listing holds: its ref, which the document view opens, and the name it is shown by. */
export interface ListedDocument {
  id: string;
  ref: string;
  name: string;
}

/** Every listed document with an artifact id: each repository's registered files, then the other artifacts. */
export function listedDocuments(listing: Listing): ListedDocument[] {
  const out: ListedDocument[] = [];
  const walk = (entries: TreeEntry[]) => {
    for (const e of entries) {
      if (e.type === 'directory') walk(e.children);
      else if (e.id !== null) out.push({ id: e.id, ref: e.ref, name: e.ref.replace(/^git\//, '') });
    }
  };
  for (const repo of listing.git) walk(repo.tree);
  for (const a of listing.artifacts) out.push({ id: a.id, ref: a.id, name: a.originalFilename });
  return out;
}

const num = (row: Row, name: string) => (row[name] === undefined ? undefined : Number(row[name]!.value));

/** The source reference one row of the sources query names, or null for a statement with none. */
export function sourceOfRow(row: Row): SourceRef | null {
  const v = (name: string) => row[name]?.value;
  const artifact = v('artifact');
  if (artifact !== undefined) return { kind: 'library', artifactId: artifact, lineStart: num(row, 'lineStart'), lineEnd: num(row, 'lineEnd') };
  const owner = v('sourceOwner');
  const recordClass = v('recordClass');
  const recordId = v('recordId');
  if (owner !== undefined && recordClass !== undefined && recordId !== undefined) return { kind: 'record', owner, recordClass, recordId, recordField: v('recordField') };
  const text = v('coreRecord') ?? v('source');
  return text === undefined ? null : { kind: 'text', text };
}

export function sourceOfEvidence(e: Evidence): SourceRef {
  return e.kind === 'library'
    ? { kind: 'library', artifactId: e.artifactId, lineStart: e.lineStart, lineEnd: e.lineEnd }
    : { kind: 'record', owner: e.owner, recordClass: e.recordClass, recordId: e.recordId, recordField: e.recordField };
}

const adminItemHref = (id: string) => `/django-admin/workitems/workitem/${encodeURIComponent(id)}/change/`;

function lines(ref: { lineStart?: number; lineEnd?: number }): string | null {
  if (ref.lineStart === undefined) return null;
  return ref.lineEnd === undefined || ref.lineEnd === ref.lineStart ? `line ${ref.lineStart}` : `lines ${ref.lineStart}–${ref.lineEnd}`;
}

export function SourceLink({ source, documents }: { source: SourceRef; documents: ListedDocument[] }) {
  if (source.kind === 'library') {
    const doc = documents.find((d) => d.id === source.artifactId);
    const at = lines(source);
    return (
      <span data-source="library">
        {doc === undefined ? (
          <span>Artifact {source.artifactId}</span>
        ) : (
          <a href={formatRoute({ view: 'documents', ref: doc.ref })} className="text-primary">
            {doc.name}
          </a>
        )}
        {at !== null && <span className="text-muted-foreground">, {at}</span>}
      </span>
    );
  }
  if (source.kind === 'record' && source.owner === 'core' && source.recordClass === 'work_item') {
    return (
      <span data-source="work-item">
        <a href={adminItemHref(source.recordId)} className="text-primary">
          Work item {source.recordId}
        </a>
        {source.recordField !== undefined && <span className="text-muted-foreground">, {source.recordField}</span>}
      </span>
    );
  }
  const text = source.kind === 'text' ? source.text : `${source.owner}:${source.recordClass}:${source.recordId}${source.recordField === undefined ? '' : `#${source.recordField}`}`;
  return <span data-source="text">{text}</span>;
}

export function SourceList({ sources, documents, label }: { sources: SourceRef[]; documents: ListedDocument[]; label: string }) {
  if (sources.length === 0) return <p className="m-0 text-muted-foreground">None.</p>;
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-col gap-1 p-0">
      {sources.map((s, i) => (
        <li key={i}>
          <SourceLink source={s} documents={documents} />
        </li>
      ))}
    </ul>
  );
}
