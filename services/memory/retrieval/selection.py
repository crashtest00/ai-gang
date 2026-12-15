"""Semantic selection: passages selected through the semantic layer's
relations (Semantic Retrieval REQ-01 … REQ-06, REQ-09, REQ-13's degraded
selection).

``select`` takes a request's seeds (``retrieval.seeds``), runs the one
documented query ``semantics/queries/related.rq`` through the semantic query
interface (``retrieval.interface``), turns each path's end into units of V6's
index (``retrieval.units``) and returns the relation ranking ``ranking.fuse``
fuses with V6's two, with every path that selected each unit.

**Paths.** Each is a seed and up to two steps, as ``related.rq`` returns them;
a step is the relation, the identity of what it reached, its category
(``derived fact`` or ``promoted fact``) and its source reference. A path
carries identities and relation names only, never the text of a statement or
claim (REQ-05).

**Ordering** (``order``), declared at build (REQ-04): a path of one hop,
then of two, then a seed's own units (0 hops) last; then the seed's place
(the request's work item, then the identifiers the question names in their
order, then V6's ranking's passages in theirs); then the path's relations in
``RELATIONS``' order; then the unit's place in its source. The first path to
reach a unit places it. A seed's own units come last because they add least:
a ranking seed's are the passage V6 already ranks and its neighbours, and
the request's work item's are its authored fields, which the dispatched
prompt already holds (BF-039).

Values recorded at build (REQ-04): the seed count K is SEED_COUNT, 1, and
the ordering above. Measured on REQ-13's set (tests/test_semantic_retrieval_
evalset.py: retrieval recall@10 through this route, and the prompt recall
estimated within the 6,000-character bound, since the prompt is
ScrumMaster's). Over three runs (equal scores tie by unit id, which a run
assigns afresh) the layer off scored 0.693 and between 0.493 and 0.517; the
declared values 0.787 and between 0.600 and 0.642. K 3 and K 5 scored
0.787 and 0.517: a second and third ranking seed only crowded the prompt.
Fewer hops first with a seed's own units first scored 0.680 and 0.493 at K 3,
below the layer off: the seeds' own units, already ranked or already in the
prompt, displaced the passages relations add. A work item's own units
(BF-039) fall at a mean rank of 1.29 in its dispatch query's result with the
layer on and 1.0 with it off, and all 14 are placed in the estimated prompt
either way: V6's query, built from the work item's own text, already ranks
them first. The degraded selection scored 0.633 and between 0.445 and 0.469,
failing REQ-13's condition 1, and lowered abstention from 0.2 to 0.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from index.models import CLASS_SESSION

from . import interface, ranking, seeds as seeding, units

SEED_COUNT = 1
RELATIONS = ('implements', 'cited-by', 'promoted-fact', 'evidence')
QUERY = Path(__file__).resolve().parents[1] / 'semantics' / 'queries' / 'related.rq'
CATEGORY = {'urn:aigang:ontology:DerivedFact': 'derived fact', 'urn:aigang:ontology:PromotedFact': 'promoted fact'}
_SOURCE_FIELDS = (('artifact', 'artifactId'), ('sourceUpdatedAt', 'sourceUpdatedAt'),
                  ('sourceSha256', 'sourceSha256'), ('lineStart', 'lineStart'), ('lineEnd', 'lineEnd'),
                  ('coreRecord', 'coreRecord'), ('sourceOwner', 'sourceOwner'), ('recordClass', 'recordClass'),
                  ('recordId', 'recordId'), ('recordField', 'recordField'))


def bind(seed_rows: list, passage_rows: list) -> str:
    """related.rq's text with its two parameters written (its header)."""
    text = QUERY.read_text()
    seeds = ' '.join(f'({s.key} {seeding.literal(s.origin)})' for s in seed_rows)
    passages = ' '.join(f'({s.key} {seeding.literal(s.origin)} {s.passage[0]} {s.passage[1]} {s.passage[2]})'
                        for s in passage_rows)
    text = re.sub(r'(?m)^(\s*)# \$seeds$', lambda m: m.group(1) + seeds, text)
    return re.sub(r'(?m)^(\s*)# \$passages$', lambda m: m.group(1) + passages, text)


@dataclass
class Selection:
    """What the semantic step returns to the route."""
    used: bool = False
    seeds: list = field(default_factory=list)          # [{'entity', 'from'}]
    unresolved: list = field(default_factory=list)     # workItemId values that named no entity
    records: list = field(default_factory=list)        # semantic query record ids
    related: list = field(default_factory=list)        # [(unit id, is a session unit)], best first
    paths: dict = field(default_factory=dict)          # unit id -> [path, ...]
    reasons: list = field(default_factory=list)        # possible incompleteness
    failed: bool = False


def _source(row: dict, n: int) -> dict:
    out = {}
    for variable, name in _SOURCE_FIELDS:
        value = row.get(f'{variable}{n}')
        if value not in (None, ''):
            out[name] = value
    return out


def _step(row: dict, n: int) -> dict:
    return {'relation': row[f'rel{n}'], 'entity': row[f'identity{n}'],
            'category': CATEGORY.get(row.get(f'cat{n}'), row.get(f'cat{n}')), 'source': _source(row, n)}


def _key(value):
    """A hashable form of a path, for removing duplicates."""
    if isinstance(value, dict):
        return tuple(sorted((k, _key(v)) for k, v in value.items()))
    if isinstance(value, list):
        return tuple(_key(v) for v in value)
    return value


@dataclass
class _Reach:
    """One path and what its end is, as the rows describe it."""
    seed_key: str
    origin: str
    path: dict
    hops: int
    relations: tuple
    last: Optional[str]
    last_source: dict
    types: set = field(default_factory=set)
    identity: Optional[str] = None
    line: Optional[int] = None
    span_next: Optional[int] = None
    artifact: Optional[str] = None
    updated_at: Optional[str] = None
    sha256: Optional[str] = None
    produced: set = field(default_factory=set)


def _reaches(rows: list) -> dict:
    found: dict = {}
    for row in rows:
        hops = int(row['hops'])
        steps = [_step(row, n) for n in (1, 2)[:hops]]
        path = {'seed': row['seedIdentity'], 'steps': steps}
        key = (row['seedKey'], row['seedFrom'], _key(path))
        reach = found.get(key)
        if reach is None:
            reach = found[key] = _Reach(row['seedKey'], row['seedFrom'], path, hops,
                                        tuple(s['relation'] for s in steps),
                                        steps[-1]['relation'] if steps else None,
                                        steps[-1]['source'] if steps else {})
        if row.get('targetType'):
            reach.types.add(row['targetType'])
        reach.identity = reach.identity or row.get('targetIdentity')
        if row.get('targetLine') is not None:
            reach.line, reach.artifact = int(row['targetLine']), row.get('targetArtifact')
            reach.updated_at, reach.sha256 = row.get('targetUpdatedAt'), row.get('targetSha256')
            if row.get('spanNext') is not None:
                reach.span_next = int(row['spanNext'])
        if row.get('producedRecord'):
            reach.produced.add(row['producedRecord'])
    return found


def _units_of(reach: _Reach) -> units.Mapped:
    if reach.last == 'cited-by':
        return units.of_statement(reach.last_source, evidence=False)
    if reach.last == 'evidence':
        return units.of_statement(reach.last_source, evidence=True)
    return units.of_entity(reach.types, reach.identity, reach.line, reach.span_next, reach.artifact,
                           reach.updated_at, reach.sha256, reach.produced)


def order(reach: _Reach, seed_place: dict) -> tuple:
    """A path's place in the relation ranking (the module's docstring)."""
    return (reach.hops == 0, reach.hops, seed_place.get((reach.seed_key, reach.origin), len(seed_place)),
            tuple(RELATIONS.index(r) for r in reach.relations))


def _mismatch_reason(artifact: str) -> str:
    return (f'the semantic layer and the index hold different extractions of artifact {artifact}, so passages '
            'related through it were not selected')


def select(seed_list: list, *, work_item_id: Optional[str] = None) -> Selection:
    """Run the selection from ``seed_list`` (``retrieval.seeds.Seed``), best
    seed first. ``work_item_id`` is the request's, reported unresolved when
    it names no entity. Raises nothing: a failed step is ``failed`` with its
    reason, and the route answers from V6's rankings alone (REQ-09)."""
    out = Selection()
    if not seed_list:
        if work_item_id:
            out.unresolved.append(work_item_id)
        return out
    seed_place = {(s.key.strip('<>"'), s.origin): place for place, s in enumerate(seed_list)}
    by_unit = {s.unit: s for s in seed_list if s.unit is not None}
    try:
        answer = interface.ask(bind([s for s in seed_list if s.passage is None],
                                    [s for s in seed_list if s.passage is not None]))
    except interface.Failed as failure:
        out.failed = True
        out.reasons.append(failure.reason)
        out.records = [failure.record] if failure.record is not None else []
        return out
    out.used = True
    out.records = [answer.record] if answer.record is not None else []
    if answer.incomplete:
        out.reasons.append('the semantic layer reports that its results may be incomplete'
                           + (': ' + '; '.join(answer.reasons) if answer.reasons else ''))
    reaches = sorted(_reaches(answer.rows).values(), key=lambda r: order(r, seed_place))

    # A passage that seeded by its lines seeds only when the index and the
    # layer read the same extraction of its document (REQ-03's stamp check).
    refused = set()
    for reach in reaches:
        seed = by_unit.get(_unit_of_key(reach.seed_key))
        if reach.hops == 0 and seed is not None and seed.passage is not None:
            check = units.of_entity(reach.types, reach.identity, reach.line, reach.span_next, reach.artifact,
                                    reach.updated_at, reach.sha256, reach.produced)
            if check.mismatched:
                refused.add((reach.seed_key, reach.origin))
                out.reasons += [_mismatch_reason(a) for a in sorted(check.mismatched)]
    reaches = [r for r in reaches if (r.seed_key, r.origin) not in refused]

    listed = set()
    for reach in reaches:
        if reach.hops == 0 and (reach.path['seed'], reach.origin) not in listed:
            listed.add((reach.path['seed'], reach.origin))
            out.seeds.append({'entity': reach.path['seed'], 'from': reach.origin})
    if work_item_id and not any(r.origin == seeding.FROM_WORK_ITEM for r in reaches):
        out.unresolved.append(work_item_id)

    session_units = set()
    seen_units: dict = {}
    mapped: dict = {}
    for reach in reaches:
        target = (reach.last, _key(reach.last_source) if reach.last in ('cited-by', 'evidence') else None,
                  tuple(sorted(reach.types)), reach.identity, reach.line, reach.span_next, reach.artifact,
                  reach.updated_at, reach.sha256, tuple(sorted(reach.produced)))
        if target not in mapped:
            mapped[target] = _units_of(reach)
        result = mapped[target]
        for artifact in sorted(result.mismatched):
            reason = _mismatch_reason(artifact)
            if reason not in out.reasons:
                out.reasons.append(reason)
        for unit_id in result.units:
            paths = out.paths.setdefault(unit_id, [])
            if _key(reach.path) not in {_key(p) for p in paths}:
                paths.append(reach.path)
            if unit_id not in seen_units:
                seen_units[unit_id] = len(seen_units)
    if seen_units:
        session_units = _sessions(list(seen_units))
    # REQ-04's cap: at most RELATED_CAP units of each weight class enter the
    # ranking; a unit beyond it was not selected through a relation.
    counts = {True: 0, False: 0}
    for unit_id in seen_units:
        session = unit_id in session_units
        if counts[session] < ranking.RELATED_CAP:
            counts[session] += 1
            out.related.append((unit_id, session))
        else:
            out.paths.pop(unit_id, None)
    return out


def _unit_of_key(key: str) -> Optional[int]:
    text = key.strip('"')
    return int(text[len('unit:'):]) if text.startswith('unit:') and text[len('unit:'):].isdigit() else None


def _sessions(unit_ids: list) -> set:
    from django.db import connection
    with connection.cursor() as cur:
        cur.execute('SELECT id FROM index_unit WHERE id = ANY(%s) AND source_class = %s', [unit_ids, CLASS_SESSION])
        return {row[0] for row in cur.fetchall()}
