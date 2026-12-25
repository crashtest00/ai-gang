import { render, screen } from '@testing-library/react';
import type { Listing } from '../../platform/library';
import { listedDocuments, SourceList, sourceOfEvidence, sourceOfRow } from './sources';

const lit = (value: string) => ({ type: 'literal' as const, value });

const LISTING: Listing = {
  git: [
    {
      repo: 'library',
      unmerged: 0,
      tree: [
        { name: 'docs', type: 'directory', children: [{ name: 'a.md', type: 'file', ref: 'git/library/docs/a.md', id: 'id-a' }, { name: 'b.md', type: 'file', ref: 'git/library/docs/b.md', id: null }] },
      ],
    },
  ],
  artifacts: [{ id: 'id-u', originalFilename: 'upload.pdf', source: 'upload' }],
};

describe('source references (Ontology View REQ-05)', () => {
  it('lists every document with an artifact id', () => {
    expect(listedDocuments(LISTING)).toEqual([
      { id: 'id-a', ref: 'git/library/docs/a.md', name: 'library/docs/a.md' },
      { id: 'id-u', ref: 'id-u', name: 'upload.pdf' },
    ]);
  });

  it('reads a library reference, a record reference and a bare one from the sources rows', () => {
    expect(sourceOfRow({ artifact: lit('id-a'), lineStart: lit('3'), lineEnd: lit('5') })).toEqual({ kind: 'library', artifactId: 'id-a', lineStart: 3, lineEnd: 5 });
    // Memory sends a record reference with an empty artifact id.
    expect(sourceOfRow({ artifact: lit(''), sourceOwner: lit('core'), recordClass: lit('work_item'), recordId: lit('w-7'), recordField: lit('id') })).toEqual({
      kind: 'record',
      owner: 'core',
      recordClass: 'work_item',
      recordId: 'w-7',
      recordField: 'id',
    });
    expect(sourceOfRow({ coreRecord: lit('core:x:1') })).toEqual({ kind: 'text', text: 'core:x:1' });
    expect(sourceOfRow({})).toBeNull();
    expect(sourceOfEvidence({ kind: 'library', artifactId: 'id-a', lineStart: 1, lineEnd: 2 } as never)).toEqual({ kind: 'library', artifactId: 'id-a', lineStart: 1, lineEnd: 2 });
  });

  it("opens a document at its lines, a work item's modal, and shows anything else as text", () => {
    window.location.hash = '#/graph?node=n';
    render(
      <SourceList
        label="Refs"
        documents={listedDocuments(LISTING)}
        sources={[
          { kind: 'library', artifactId: 'id-a', lineStart: 3, lineEnd: 5 },
          { kind: 'library', artifactId: 'id-gone', lineStart: 7 },
          { kind: 'record', owner: 'core', recordClass: 'work_item', recordId: 'w-7', recordField: 'id' },
          { kind: 'record', owner: 'memory', recordClass: 'assertion', recordId: '1', recordField: 'record' },
        ]}
      />,
    );
    const doc = screen.getByRole('link', { name: 'library/docs/a.md' });
    expect(doc).toHaveAttribute('href', '#/documents?ref=git%2Flibrary%2Fdocs%2Fa.md');
    expect(doc.parentElement).toHaveTextContent('library/docs/a.md, lines 3–5');
    expect(screen.getByText('Artifact id-gone').parentElement).toHaveTextContent('Artifact id-gone, line 7');
    expect(screen.getByRole('link', { name: 'Work item w-7' })).toHaveAttribute('href', '#/graph?node=n&item=w-7');
    expect(screen.getByText('memory:assertion:1#record')).toHaveAttribute('data-source', 'text');
  });
});
