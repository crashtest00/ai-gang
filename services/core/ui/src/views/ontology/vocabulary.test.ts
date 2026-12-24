import type { Profile } from '../../platform/semantics';
import { PROFILE } from './ontologyFixture';
import { AIG } from './queries';
import { classTree, compact, primaryTypes, termLabel, type ClassBranch } from './vocabulary';

const flat = (bs: ClassBranch[], depth = 0): string[] => bs.flatMap((b) => [`${'  '.repeat(depth)}${compact(b.cls.iri)}`, ...flat(b.children, depth + 1)]);

describe('the vocabulary helpers (Ontology View REQ-06)', () => {
  it('names an IRI by its prefix, and the profile by its label', () => {
    expect(compact(`${AIG}WorkItem`)).toBe('aig:WorkItem');
    expect(compact('http://purl.org/dc/terms/title')).toBe('dcterms:title');
    expect(compact('urn:other:x')).toBe('urn:other:x');
    expect(termLabel(PROFILE, `${AIG}WorkItem`)).toBe('work item');
    expect(termLabel(PROFILE, `${AIG}cites`)).toBe('cites');
    expect(termLabel(null, `${AIG}cites`)).toBe('aig:cites');
  });

  it('builds the class tree by subclass, with every class in it', () => {
    expect(flat(classTree(PROFILE))).toEqual([
      'aig:Claim',
      'aig:Entity',
      '  aig:Document',
      '    aig:SpecificationDocument',
      '  aig:Item',
      '  aig:Section',
      '  aig:WorkItem',
    ]);
  });

  it('shows a class with two parents under each, and a class in a cycle once', () => {
    const p: Profile = {
      properties: [],
      classes: [
        { iri: 'x:A', label: null, comment: null, subClassOf: [] },
        { iri: 'x:B', label: null, comment: null, subClassOf: [] },
        { iri: 'x:C', label: null, comment: null, subClassOf: ['x:A', 'x:B'] },
        { iri: 'x:D', label: null, comment: null, subClassOf: ['x:E'] },
        { iri: 'x:E', label: null, comment: null, subClassOf: ['x:D'] },
      ],
    };
    expect(flat(classTree(p))).toEqual(['x:A', '  x:C', 'x:B', '  x:C', 'x:D', '  x:E']);
  });

  it("draws a node by its most specific class", () => {
    expect(primaryTypes(PROFILE, [`${AIG}Document`, `${AIG}SpecificationDocument`])).toEqual([`${AIG}SpecificationDocument`]);
    expect(primaryTypes(null, [`${AIG}Document`])).toEqual([`${AIG}Document`]);
  });
});
