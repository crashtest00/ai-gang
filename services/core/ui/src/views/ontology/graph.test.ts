import type { Row, Term } from '../../platform/semantics';
import { addPage, categoryOf, clearAround, loadedOffsets, nextOffset, startGraph } from './graph';
import { AIG } from './queries';

const uri = (value: string): Term => ({ type: 'uri', value });
const lit = (value: string): Term => ({ type: 'literal', value });
const DERIVED = `${AIG}DerivedFact`;
const OPEN = `${AIG}Assertion`;

const row = (neighbour: string, direction: 'in' | 'out', category = DERIVED, total = 3, extra: Row = {}): Row => ({
  total: lit(String(total)),
  direction: lit(direction),
  property: uri(`${AIG}cites`),
  neighbour: uri(neighbour),
  category: uri(category),
  types: lit(`${AIG}Document`),
  ...extra,
});

describe('the drawn part of the graph (Ontology View REQ-04)', () => {
  it('starts from one node, named by its title, with its types', () => {
    const g = startGraph('n:a', [
      { type: uri(`${AIG}Item`), category: uri(DERIVED), local: lit('REQ-01'), title: lit('First') },
      { type: uri(`${AIG}Entity`), category: uri(DERIVED), title: lit('First') },
    ]);
    expect(g.nodes['n:a']).toEqual({ iri: 'n:a', types: [`${AIG}Entity`, `${AIG}Item`], label: 'First', category: null });
    expect(g.paging).toEqual({});
    expect(nextOffset(g, 'n:a')).toBe(0);
  });

  it("gives a claim node its own category, and a node with nothing its IRI's place", () => {
    const claim = startGraph('urn:vertair:assertion:1', [{ type: uri(`${AIG}Claim`), category: uri(OPEN), text: lit('A claim') }]);
    expect(claim.nodes['urn:vertair:assertion:1']).toMatchObject({ label: 'A claim', category: 'open' });
    expect(startGraph('n:z', [{}]).nodes['n:z']).toEqual({ iri: 'n:z', types: [], label: null, category: null });
  });

  it('adds a page: an in-edge points at the node, an out-edge away, and the paging counts what is drawn', () => {
    let g = startGraph('n:a', [{}]);
    g = addPage(g, 'n:a', 0, [row('n:b', 'in', DERIVED, 3, { title: lit('B') }), row('n:c', 'out')]);
    expect(Object.values(g.edges).map((e) => `${e.subject} ${e.object} ${e.category}`).sort()).toEqual(['n:a n:c derived', 'n:b n:a derived']);
    expect(g.nodes['n:b']).toMatchObject({ label: 'B', types: [`${AIG}Document`] });
    expect(g.paging['n:a']).toEqual({ loaded: 2, total: 3 });
    expect(nextOffset(g, 'n:a')).toBe(2);
    g = addPage(g, 'n:a', 2, [row('n:d', 'out')]);
    expect(g.paging['n:a']).toEqual({ loaded: 3, total: 3 });
    expect(nextOffset(g, 'n:a')).toBeNull();
  });

  it('reads a page past the end as the count alone', () => {
    const g = addPage(startGraph('n:a', [{}]), 'n:a', 0, [{ total: lit('0') }]);
    expect(g.paging['n:a']).toEqual({ loaded: 0, total: 0 });
    expect(Object.keys(g.edges)).toEqual([]);
    expect(nextOffset(g, 'n:a')).toBeNull();
  });

  it('draws one statement in two categories as two edges', () => {
    const g = addPage(startGraph('n:a', [{}]), 'n:a', 0, [row('n:b', 'out', DERIVED, 2), row('n:b', 'out', OPEN, 2)]);
    expect(Object.values(g.edges).map((e) => e.category).sort()).toEqual(['derived', 'open']);
  });

  it('knows the three categories, and calls any other one other', () => {
    expect([categoryOf(DERIVED), categoryOf(OPEN), categoryOf(`${AIG}PromotedFact`), categoryOf(`${AIG}Else`), categoryOf(undefined)]).toEqual([
      'derived',
      'open',
      'promoted',
      'other',
      'other',
    ]);
  });

  it('reads again every loaded page, and clears a node before its pages are read again', () => {
    let g = startGraph('n:a', [{}]);
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => row(`n:x${from + i}`, 'out', DERIVED, 60));
    g = addPage(g, 'n:a', 0, page(0, 25));
    g = addPage(g, 'n:a', 25, page(25, 25));
    expect(loadedOffsets(g, 'n:a')).toEqual([0, 25]);
    g = addPage(g, 'n:x0', 0, [row('n:far', 'out', DERIVED, 1)]);
    const cleared = clearAround(g, 'n:a');
    expect(Object.keys(cleared.nodes).sort()).toEqual(['n:a', 'n:far', 'n:x0']);
    expect(cleared.paging['n:a']).toBeUndefined();
    expect(cleared.paging['n:x0']).toEqual({ loaded: 1, total: 1 });
  });
});
