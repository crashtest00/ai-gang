import type { Assertion, Profile } from '../../platform/semantics';
import type { MockOptions } from '../../testing/mockApi';
import type { MockSemanticsOptions, MockStatement } from './mockSemantics';
import { AIG, RDF_TYPE as TYPE } from './queries';

/**
 * The ontology view tests' graph: a specification document with three items, a release brief that cites it, a work
 * item that implements one of the items, and one diagnostic. The shapes follow what Memory derives at the pin: a
 * document is `urn:vertair:artifact:<id>`, typed and titled from its own text with a library source reference; a work
 * item is `urn:vertair:work-item:<id>`, typed with its identity from Core's record, and states neither a title nor a
 * local identifier (services/memory/semantics/records/derive.py). An assertion is a claim node, `urn:vertair:assertion:<id>`
 * (services/memory/semantics/assertions/source.py), which the mock writes from the assertion record.
 */

export const SPEC_ID = '0a1b2c3d-0000-4000-8000-000000000001';
export const BRIEF_ID = '0a1b2c3d-0000-4000-8000-000000000002';
export const SPEC = `urn:vertair:artifact:${SPEC_ID}`;
const BRIEF = `urn:vertair:artifact:${BRIEF_ID}`;
export const REQ04 = `${SPEC}#REQ-04`;
export const REQ05 = `${SPEC}#REQ-05`;
export const REQ06 = `${SPEC}#REQ-06`;
export const WORK_ITEM = 'urn:vertair:work-item:w-7';
export const SPEC_REF = 'git/library/strategy/v9.3/features/ontology-view.md';
export const BRIEF_REF = 'git/library/strategy/v9.3/RELEASE.md';

const lib = (artifactId: string, lineStart: number, lineEnd = lineStart) => ({ artifactId, lineStart, lineEnd });
const iri = (value: string) => ({ iri: value });
const literal = (value: string) => ({ literal: value });

function item(node: string, id: string, title: string, line: number): MockStatement[] {
  const sources = [lib(SPEC_ID, line, line + 12)];
  return [
    { subject: node, property: TYPE, object: iri(`${AIG}Item`), sources },
    { subject: node, property: `${AIG}localIdentifier`, object: literal(id), sources },
    { subject: node, property: `${AIG}title`, object: literal(title), sources },
    { subject: node, property: `${AIG}inDocument`, object: iri(SPEC), sources },
  ];
}

/** `extraItems` more items in the specification, for a node with more neighbours than one page. */
export function statements(extraItems = 0): MockStatement[] {
  const spec = [lib(SPEC_ID, 1, 3)];
  const brief = [lib(BRIEF_ID, 12)];
  const record = (field: string) => [{ owner: 'core', recordClass: 'work_item', recordId: 'w-7', recordField: field }];
  const out: MockStatement[] = [
    { subject: SPEC, property: TYPE, object: iri(`${AIG}SpecificationDocument`), sources: spec },
    { subject: SPEC, property: TYPE, object: iri(`${AIG}Document`), sources: spec },
    { subject: SPEC, property: `${AIG}title`, object: literal('Ontology View'), sources: spec },
    { subject: SPEC, property: `${AIG}documentIdentifier`, object: literal('FEATURE-ONTOLOGY-VIEW'), sources: spec },
    ...item(REQ04, 'REQ-04', 'The graph view starts from a node', 40),
    ...item(REQ05, 'REQ-05', 'Every node and edge opens its source', 60),
    ...item(REQ06, 'REQ-06', 'The vocabulary view lists classes', 80),
    { subject: BRIEF, property: TYPE, object: iri(`${AIG}Document`), sources: brief },
    { subject: BRIEF, property: `${AIG}title`, object: literal('Release brief'), sources: brief },
    { subject: BRIEF, property: `${AIG}cites`, object: iri(SPEC), sources: brief },
    { subject: WORK_ITEM, property: TYPE, object: iri(`${AIG}WorkItem`), sources: record('id') },
    { subject: WORK_ITEM, property: `${AIG}identity`, object: literal('w-7'), sources: record('id') },
    { subject: WORK_ITEM, property: `${AIG}implements`, object: iri(REQ04), sources: record('specification_links[3]') },
    // A diagnostic states the local identifier it is about; the search leaves it out.
    { subject: 'urn:vertair:semantics:diagnostic:d1', property: TYPE, object: iri(`${AIG}Diagnostic`) },
    { subject: 'urn:vertair:semantics:diagnostic:d1', property: `${AIG}localIdentifier`, object: literal('REQ-04') },
  ];
  for (let n = 0; n < extraItems; n++) {
    const id = `REQ-X${String(n).padStart(2, '0')}`;
    out.push(...item(`${SPEC}#${id}`, id, `Extra item ${n}`, 100 + n));
  }
  return out;
}

/** A part of the built-in profile, in the profile answer's shape (each list sorted by IRI, a missing label `null`). */
export const PROFILE: Profile = {
  classes: [
    { iri: `${AIG}Claim`, label: 'claim', comment: null, subClassOf: [] },
    { iri: `${AIG}Document`, label: 'document', comment: 'A stored document.', subClassOf: [`${AIG}Entity`] },
    { iri: `${AIG}Entity`, label: 'entity', comment: null, subClassOf: [] },
    { iri: `${AIG}Item`, label: 'item', comment: null, subClassOf: [`${AIG}Entity`] },
    { iri: `${AIG}Section`, label: 'section', comment: null, subClassOf: [`${AIG}Entity`] },
    { iri: `${AIG}SpecificationDocument`, label: 'specification document', comment: null, subClassOf: [`${AIG}Document`] },
    { iri: `${AIG}WorkItem`, label: 'work item', comment: null, subClassOf: [`${AIG}Entity`] },
  ],
  properties: [
    { iri: `${AIG}about`, kind: 'object', label: 'about', comment: null, subPropertyOf: [], domain: [], range: [] },
    { iri: `${AIG}cites`, kind: 'object', label: 'cites', comment: null, subPropertyOf: ['http://purl.org/dc/terms/references'], domain: [], range: [] },
    { iri: `${AIG}implements`, kind: 'object', label: 'implements', comment: null, subPropertyOf: [], domain: [`${AIG}WorkItem`], range: [`${AIG}Item`] },
    { iri: `${AIG}inDocument`, kind: 'object', label: 'in document', comment: null, subPropertyOf: [], domain: [], range: [] },
    { iri: `${AIG}title`, kind: 'datatype', label: 'title', comment: null, subPropertyOf: ['http://purl.org/dc/terms/title'], domain: [], range: [] },
    { iri: `${AIG}value`, kind: 'property', label: 'value', comment: null, subPropertyOf: [], domain: [], range: [] },
  ],
};

/** An open assertion about the specification, and a promoted fact about it and the brief. */
const ASSERTIONS: Assertion[] = [
  {
    id: 1,
    iri: 'urn:vertair:assertion:1',
    text: 'The view never reads the whole graph.',
    about: [SPEC],
    evidence: [{ kind: 'library', artifactId: SPEC_ID, lineStart: 40, lineEnd: 41 }],
    origin: { kind: 'entered', actor: 'bob' },
    state: 'open',
    createdAt: '2026-12-22T09:00:00+00:00',
    history: [],
  },
  {
    id: 2,
    iri: 'urn:vertair:assertion:2',
    text: 'The release brief governs this specification.',
    about: [SPEC, BRIEF],
    evidence: [{ kind: 'library', artifactId: BRIEF_ID, lineStart: 12, lineEnd: 12 }],
    origin: { kind: 'entered', actor: 'bob' },
    state: 'promoted',
    createdAt: '2026-12-22T09:05:00+00:00',
    history: [{ at: '2026-12-22T09:30:00+00:00', actor: 'carol', from: 'open', to: 'promoted', reason: null }],
  },
];

/** The listing's two registered documents, so a library reference finds its document by artifact id. */
export const FILES: MockOptions['files'] = {
  [SPEC_REF]: { bytes: new TextEncoder().encode('# Ontology View\n'), id: SPEC_ID },
  [BRIEF_REF]: { bytes: new TextEncoder().encode('# Release brief\n'), id: BRIEF_ID },
};

export function semanticsOptions(patch: Partial<MockSemanticsOptions> = {}): MockSemanticsOptions {
  return { statements: statements(), profile: PROFILE, assertions: ASSERTIONS, artifacts: { [SPEC_ID]: 200, [BRIEF_ID]: 50 }, ...patch };
}
