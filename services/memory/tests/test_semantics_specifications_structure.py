"""Specification Semantics' parsing rules (REQ-01, REQ-02, REQ-04's four
forms, REQ-05's paths) on text alone: the structure and the raw candidates a
document's lines yield, under AI Gang's built-in profile. The end-to-end
checks, through derivation, the store and the documented queries, are
test_semantics_specifications_derivation.py's."""

import json

import pytest

from semantics import profile
from semantics.specifications.citations import scan
from semantics.specifications.structure import Patterns, anchor, parse

RECOGNITION = profile.load(profile.BUILT_IN).recognition
PATTERNS = Patterns(RECOGNITION.local_identifier_patterns, RECOGNITION.section_number_sign)


def entities(text):
    structure = parse(text, PATTERNS)
    return structure, {e.local: e for e in structure.entities}


def locals_of(text):
    return [e.local for e in parse(text, PATTERNS).entities]


# --- REQ-01: entities, parents, fences ------------------------------------------------

NESTED = '''# Title

## 1. Product Contract
### REQ-01 — Outer
Text.
#### Detail heading without an identifier
- **AC-01** — An item under REQ-01
  continues here.
- **AC-02:** Another item
### REQ-02 — Sibling
```
### REQ-99 — a heading inside a fence
- **AC-99** — an item inside a fence
```
~~~markdown
## REQ-98 — inside a tilde fence
~~~
- **GOAL-01** — Under REQ-02
'''


def test_entities_are_identified_headings_and_bold_items_and_a_fenced_heading_is_not_one():
    structure, found = entities(NESTED)
    assert [e.local for e in structure.entities] == ['§1', 'REQ-01', 'AC-01', 'AC-02', 'REQ-02', 'GOAL-01']
    assert {e.local: e.kind for e in structure.entities} == {
        '§1': 'section', 'REQ-01': 'section', 'AC-01': 'item', 'AC-02': 'item', 'REQ-02': 'section',
        'GOAL-01': 'item'}


def test_parent_is_the_nearest_enclosing_section_that_defines_an_identifier():
    structure, found = entities(NESTED)
    index = {e.local: i for i, e in enumerate(structure.entities)}
    parent = {e.local: (structure.entities[e.parent].local if e.parent is not None else None)
              for e in structure.entities}
    assert parent == {'§1': None, 'REQ-01': '§1', 'AC-01': 'REQ-01', 'AC-02': 'REQ-01', 'REQ-02': '§1',
                      'GOAL-01': 'REQ-02'}
    assert index['REQ-02'] > index['AC-02']


def test_an_item_nested_in_an_item_has_the_section_as_parent_not_the_item():
    structure, _ = entities('## REQ-01 — S\n- **AC-01** — outer\n  - **AC-02** — inner\n')
    assert [(e.local, structure.entities[e.parent].local) for e in structure.entities[1:]] == [
        ('AC-01', 'REQ-01'), ('AC-02', 'REQ-01')]


# --- REQ-02: identity from the document's own conventions -----------------------------

@pytest.mark.parametrize('heading', [
    '### REQ-17 and REQ-18 — adopted',
    '### REQ-19/REQ-20 — Rollup',
    "### SR-20's decision",
    '### REQ-21 (SUCCESS-02) — parenthetical',
    '### REQ-22x9 — not an identifier',
])
def test_a_heading_that_mentions_identifiers_defines_none(heading):
    assert locals_of(heading + '\n') == []


@pytest.mark.parametrize('line', [
    '- **BF-01 row 1.**',
    '- **AC-02 (SUCCESS-02):** text',
    '- **REQ-17 and REQ-18** — adopted',
    '- **REQ-19/REQ-20** — rollup',
])
def test_a_bold_item_that_mentions_identifiers_defines_none(line):
    assert locals_of(line + '\n') == []


@pytest.mark.parametrize('heading, local, title', [
    ('### REQ-03 — Title', 'REQ-03', 'Title'),
    ('### REQ-03 – Title', 'REQ-03', 'Title'),
    ('### REQ-03: Title', 'REQ-03', 'Title'),
    ('### REQ-03 - Title', 'REQ-03', 'Title'),
    ('### REQ-03', 'REQ-03', ''),
    ('### REQ-03a — suffix', 'REQ-03a', 'suffix'),
    ('## 1. Product Contract', '§1', 'Product Contract'),
    ('### 7.1 Sub-section', '§7.1', 'Sub-section'),
    ('### 7.1. Sub-section', '§7.1', 'Sub-section'),
])
def test_a_heading_defines_an_identifier_that_stands_alone_before_the_separator(heading, local, title):
    structure = parse(heading + '\n', PATTERNS)
    assert [(e.local, e.title) for e in structure.entities] == [(local, title)]


@pytest.mark.parametrize('line, local, title', [
    ('- **AC-02** — Title', 'AC-02', 'Title'),
    ('- **AC-02:** Title', 'AC-02', 'Title'),
    ('- **AC-02.** Title', 'AC-02', 'Title'),
    ('- **AC-02 — Title** rest', 'AC-02', 'Title rest'),
    ('* **AC-02** - Title', 'AC-02', 'Title'),
    ('1. **AC-02** – Title', 'AC-02', 'Title'),
    ('- **AC-02**', 'AC-02', ''),
])
def test_a_bold_item_defines_an_identifier_that_stands_alone(line, local, title):
    structure = parse(line + '\n', PATTERNS)
    assert [(e.local, e.title) for e in structure.entities] == [(local, title)]


def test_the_title_is_not_part_of_the_local_identifier():
    one = parse('### REQ-03 — First title\n', PATTERNS).entities[0]
    two = parse('### REQ-03 — A retitled heading\n', PATTERNS).entities[0]
    assert one.local == two.local == 'REQ-03' and one.title != two.title


def test_a_numbered_heading_inside_a_fence_or_without_the_sign_is_nothing():
    assert locals_of('```\n## 1. Hidden\n```\n') == []
    bare = Patterns(RECOGNITION.local_identifier_patterns, None)
    assert [e.local for e in parse('## 1. Heading\n', bare).entities] == []


# --- anchors (I-100) ------------------------------------------------------------------

def test_a_heading_anchor_is_githubs_and_a_repeat_gains_a_numeric_suffix():
    assert anchor('REQ-03 — Title') == 'req-03--title'
    assert anchor("What's `new` (v2)?") == 'whats-new-v2'
    assert anchor('See [the link](x.md) now') == 'see-the-link-now'
    structure = parse('## Notes\n### REQ-01 — Notes\n## Notes\n## Notes\n```\n## Notes\n```\n', PATTERNS)
    assert [a for _, a, _ in structure.anchors] == ['notes', 'req-01--notes', 'notes-1', 'notes-2']


# --- line ownership and attribution (REQ-04, REQ-05) ----------------------------------

OWNERS = '''Preamble line.

## REQ-01 — Section
Section text.
- **AC-01** — Item text
  continuation of the item
- unidentified sibling
  still unidentified

After the list.
### Unidentified heading
under an unidentified heading, inside REQ-01
'''


def test_a_line_belongs_to_the_innermost_identified_entity_that_contains_it():
    structure = parse(OWNERS, PATTERNS)
    names = {n: (structure.entities[i].local if i is not None else None) for n, i in structure.owner.items()}
    assert names[1] == None                              # before any entity: the document
    assert names[4] == 'REQ-01'                          # section text
    assert names[5] == names[6] == 'AC-01'               # the item and its continuation
    assert names[7] == names[8] == 'REQ-01'              # an unidentified item ends the identified one
    assert names[10] == 'REQ-01'                         # after the list, back in the section
    assert names[12] == 'REQ-01'                         # under an unidentified heading, still REQ-01


def test_a_fenced_line_has_no_owner():
    structure = parse('## REQ-01 — S\n```\nREQ-02\n```\nafter\n', PATTERNS)
    assert 3 not in structure.owner and 2 not in structure.owner and structure.owner[5] == 0


# --- citations and paths: the four forms and what is not a citation -------------------

def candidates(text, forms=RECOGNITION.citation_forms):
    structure = parse(text, PATTERNS)
    found = scan(structure, PATTERNS, RECOGNITION.repository_path_pattern, forms)
    return [(n, r) for n, _, r in found.citations], [(n, p) for n, _, p in found.paths]


def test_the_four_forms_are_each_found():
    citations, _ = candidates(
        '## REQ-01 — S\n'
        'Qualified FEATURE-FIXTURE#REQ-03 here.\n'
        'Link ids [fixture.md](fixture.md) REQ-02, REQ-03 there.\n'
        'Anchor [text](fixture.md#req-03--title) there.\n'
        'Bare REQ-04 there.\n')
    assert [(n, r['form']) for n, r in citations] == [(2, 'qualified'), (3, 'link'), (4, 'link'), (5, 'bare')]
    assert citations[0][1] == {'form': 'qualified', 'document': 'FEATURE-FIXTURE', 'local': 'REQ-03'}
    assert citations[1][1]['locals'] == ['REQ-02', 'REQ-03'] and 'fragment' not in citations[1][1]
    assert citations[2][1]['fragment'] == 'req-03--title' and citations[2][1]['locals'] == []
    assert citations[3][1] == {'form': 'bare', 'local': 'REQ-04'}


def test_a_token_one_form_takes_is_not_read_again_by_another():
    citations, _ = candidates('## REQ-01 — S\nSee FEATURE-X#REQ-03 and [x](x.md) REQ-05. Then REQ-06.\n')
    forms = [(r['form'], r.get('local') or r.get('locals')) for _, r in citations]
    assert forms == [('link', ['REQ-05']), ('qualified', 'REQ-03'), ('bare', 'REQ-06')]


def test_a_backtick_ends_a_qualified_token_and_a_defining_token_is_not_a_citation():
    citations, _ = candidates('### REQ-01 — Title\nSee `FEATURE-X#REQ-03` and `FEATURE-X#§7.1`.\n')
    assert [(r['form'], r['document'], r['local']) for _, r in citations] == [
        ('qualified', 'FEATURE-X', 'REQ-03'), ('qualified', 'FEATURE-X', '§7.1')]


def test_a_bare_section_number_and_unlinked_prose_names_nothing_but_a_bare_identifier():
    citations, _ = candidates('## REQ-01 — S\nSee §10 and §7.1, and section 3.\n')
    assert citations == []


def test_nothing_inside_a_fenced_code_block_is_a_citation_or_a_path():
    citations, paths = candidates('## REQ-01 — S\n```\nREQ-02 FEATURE-X#REQ-03 services/core/models.py\n```\n')
    assert citations == [] and paths == []


def test_a_link_to_a_web_address_or_an_image_is_not_a_document_link():
    citations, _ = candidates('## REQ-01 — S\n[a](https://example.org/a.md) ![b](b.png) [c](mailto:x@y.z)\n')
    assert citations == []


def test_a_fragment_only_link_is_an_anchor_in_the_same_document():
    citations, _ = candidates('## REQ-01 — S\nSee [below](#req-02--other).\n')
    assert citations[0][1] == {'form': 'link', 'href': '', 'locals': [], 'fragment': 'req-02--other'}


def test_paths_are_found_outside_links_and_a_link_target_is_not_a_path():
    _, paths = candidates('## REQ-01 — S\nSee `services/core/artifacts/models.py:213-241` and '
                          '[doc](features/other.md) and services/memory/index/store.py.\n')
    assert [p for _, p in paths] == ['services/core/artifacts/models.py', 'services/memory/index/store.py']


def test_a_form_the_profile_does_not_declare_is_not_derived():
    citations, _ = candidates('## REQ-01 — S\nFEATURE-X#REQ-03 REQ-04 [x](x.md) REQ-05\n', forms=frozenset({'bare'}))
    assert [r['form'] for _, r in citations] == ['bare', 'bare']
    only_links, _ = candidates('## REQ-01 — S\nFEATURE-X#REQ-03 REQ-04 [x](x.md#a) REQ-05\n',
                               forms=frozenset({'anchor'}))
    assert [r['form'] for _, r in only_links] == ['link'] and 'locals' in only_links[0][1]
