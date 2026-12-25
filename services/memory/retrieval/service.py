"""Answering a question (Knowledge Retrieval REQ-01 … REQ-07).

``answer`` is what the ``memory-api`` route calls: validate the request,
rank within the declared scope (``ranking.rank``), mark each passage derived
with its age and source status (``sources``), say whether the index may be
incomplete (``index.status.index_status``, REQ-07), and record the query and
exactly what was returned (``QueryLog``, REQ-03).

**Copies and refill** (Evidence De-duplication; ``retrieval.duplicates``).
Every ranked candidate is considered in order: a withheld one is listed as
withheld, a copy of a passage already placed joins it, and any other is placed
until the answer holds ``limit``. A passage that stands for several candidates
lists them all in ``sources``, itself first. ``sessionCap`` counts the session
passages placed.

Retrieval writes nothing to the corpus (REQ-02): the only write is the
query-log row, a table the index never reads.

**Semantic selection** (Semantic Retrieval; ``retrieval.selection``). With
``MEMORY_SEMANTIC_SELECTION`` ``on`` (the default) the route also selects
passages through the semantic layer's relations: from the request's
``workItemId``, the identifiers its question names and the entities holding
V6's top passages, it runs ``related.rq`` through the semantic query
interface and fuses the passages the relations reach with V6's two rankings
(``ranking.fuse``). Every passage then carries ``selectedBy`` (``"text"``
when V6's rankings selected it, and each relation path that did), and the
response carries ``semantic``: whether the layer was used, the seeds and
where each came from, the ``workItemId`` that named no entity
(``unresolvedSeeds``) and the semantic query records the selection made
(``queryRecords``). A request declaring scope ``platform`` sends the
interface nothing (REQ-10). When the step cannot complete, the passages are
V6's alone and ``incompleteReasons`` says why (REQ-09). With the setting
``off`` the route is V6's exactly: it sends the interface nothing and its
response holds v7.0.0's keys (REQ-08). ``degraded`` seeds from random
entities (REQ-13). The setting's state is in each query-log row's
``parameters`` as ``semanticSelection``, with the request's ``workItemId``.
"""

from __future__ import annotations

import logging
import re
from typing import Optional

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from index.embedding import ModelUnavailable
from index.models import CLASS_SESSION, SCOPES
from index.status import index_status

from . import duplicates, ranking, seeds, selection, sources
from .models import QueryLog

log = logging.getLogger(__name__)
MODEL_UNAVAILABLE_REASON = 'embedding model unavailable'

DEFAULT_LIMIT = 10
MAX_LIMIT = 50

NOTICE = ('Each passage is derived from a source record and is not authoritative. Where a passage and the '
          'source record disagree, the source record governs: check sourceStatus, and read the source '
          'through source.read before acting on a passage.')

# The fields a request may carry. There is deliberately no project, tenant
# or instance field (REQ-06): an instance hosts one project, so a request
# naming one is refused rather than ignored.
REQUEST_FIELDS = ('question', 'scope', 'limit', 'sessionWeight', 'sessionCap', 'workItemId')
# Core's canonical work item id is a UUID (services/core/workitems/models.py).
_CANONICAL_ID = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')


class Refused(Exception):
    """The request is refused, with the reason; it is not searched."""


def parse(body: dict) -> dict:
    """Validate a request body into ``question``, ``scope``, ``limit`` and
    the ranking parameters, or raise ``Refused``."""
    unknown = sorted(set(body) - set(REQUEST_FIELDS))
    if unknown:
        raise Refused(f"unknown field(s) {', '.join(unknown)}; a request has only "
                      f"{', '.join(REQUEST_FIELDS)}. An instance hosts one project, so no request can name "
                      f"another project, tenant or instance")
    question = body.get('question')
    if not isinstance(question, str) or not question.strip():
        raise Refused('question is required: a question or a description of the context, as text')
    scope = body.get('scope')
    if scope is not None and scope not in SCOPES:
        raise Refused(f"scope {scope!r} is not a retrieval scope; declare {' or '.join(repr(s) for s in SCOPES)}, "
                      f"or declare none to search both")
    limit = body.get('limit', DEFAULT_LIMIT)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_LIMIT:
        raise Refused(f'limit must be a whole number from 1 to {MAX_LIMIT}')
    weight = body.get('sessionWeight', ranking.SESSION_WEIGHT)
    if isinstance(weight, bool) or not isinstance(weight, (int, float)) or weight < 0:
        raise Refused('sessionWeight must be a number, zero or more')
    cap = body.get('sessionCap')
    if cap is not None and (isinstance(cap, bool) or not isinstance(cap, int) or cap < 0):
        raise Refused('sessionCap must be a whole number, zero or more')
    work_item_id = body.get('workItemId')
    if work_item_id is not None:
        if not isinstance(work_item_id, str) or not _CANONICAL_ID.match(work_item_id):
            raise Refused(f'workItemId must be a work item\'s canonical id, a UUID '
                          f'(xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx), not {work_item_id!r}')
        work_item_id = work_item_id.lower()
    return {'question': question, 'scope': scope, 'limit': limit, 'workItemId': work_item_id,
            'params': ranking.Params(session_weight=float(weight), session_cap=cap)}


def _place(candidates: list, limit: int, session_cap: Optional[int], core: sources.CoreReads) -> tuple:
    """The passages of the answer, best first, and the withheld entries. Each
    passage is the list of its members as ``(candidate, source status)``: the
    returned one, then the copies of it that ranked lower (Evidence
    De-duplication REQ-04 … REQ-06).

    A withheld candidate is a member of nothing. A session passage beyond the
    session cap can only join a placed one. So can any candidate once ``limit``
    passages are placed: one that joins none is then ignored, and its source
    is not read from Core."""
    placed, compared, withheld, sessions = [], [], [], 0
    for candidate in candidates:
        words = duplicates.comparison_words(candidate.source_class, candidate.text, candidate.reference)
        copied = next((n for n, other in enumerate(compared) if duplicates.near_duplicates(words, other)), None)
        if copied is None and len(placed) == limit:
            continue
        status, entry = _check(candidate, core)
        if entry is not None:
            withheld.append(entry)
        elif copied is not None:
            placed[copied].append((candidate, status))
        elif candidate.source_class != CLASS_SESSION or session_cap is None or sessions < session_cap:
            sessions += candidate.source_class == CLASS_SESSION
            placed.append([(candidate, status)])
            compared.append(words)
    return placed, withheld


def _source(candidate: ranking.Candidate, status: Optional[dict]) -> dict:
    """Which record a passage is from, as an entry of ``sources`` says it."""
    return {
        'unitId': candidate.unit_id,
        'class': candidate.source_class,
        'scope': candidate.scope,
        'reference': candidate.reference,
        'source': sources.address(candidate.source_class, candidate.reference),
        'writtenAt': candidate.written_at.isoformat() if candidate.written_at else None,
        'sourceStatus': status,
    }


def _seed_candidates(fused: list, parsed: dict) -> list:
    """The candidates a seed is chosen from: the first ``limit * 2`` of
    V6's, counted after the session cap (Evidence De-duplication REQ-06)."""
    cap, sessions, kept = parsed['params'].session_cap, 0, []
    for candidate in fused:
        if candidate.source_class == CLASS_SESSION:
            if cap is not None and sessions >= cap:
                continue
            sessions += 1
        kept.append(candidate)
    return kept[:parsed['limit'] * 2]


def _passage(rank_number: int, candidate: ranking.Candidate, status: Optional[dict], now) -> dict:
    written = candidate.written_at
    return {
        **_source(candidate, status),
        'rank': rank_number,
        'score': round(candidate.score, 4),
        'text': candidate.text,
        'ageSeconds': int((now - written).total_seconds()) if written else None,
        # REQ-05: said outright, so a missing time is never read as "just written".
        'writtenAtKnown': written is not None,
        'derived': True,
        'authoritative': False,
    }


def _check(candidate: ranking.Candidate, core: sources.CoreReads) -> tuple:
    """``(source status, None)`` for a candidate that may be returned, or
    ``(None, its withheld entry)``. A document that is both superseded and out
    of date is withheld as superseded: its entry names the replacement."""
    if not sources.resolvable(candidate.source_class, candidate.reference):
        return None, {'unitId': candidate.unit_id, 'reason': 'its reference does not resolve to a source'}
    entry = {'unitId': candidate.unit_id, 'class': candidate.source_class, 'reference': candidate.reference}
    superseded = sources.superseded_by(candidate.source_class, candidate.reference, core)
    if superseded is not None:
        reason = 'its document is superseded: read the document that replaced it (supersededBy)'
        if superseded.unread:
            reason += f"; the status of {', '.join(superseded.unread)} could not be read"
        return None, {**entry, 'reason': reason, 'supersededBy': superseded.by}
    status = sources.source_status(candidate.source_class, candidate.reference, core)
    if status is not None and status.get('current') is False:
        return None, {**entry, 'reason': 'the passage is from an extraction that is not current against the '
                                         "artifact's present record" if status['state'] == 'known'
                                         else 'its source no longer exists'}
    return status, None


def _seeds(parsed: dict, mode: str, v6: list) -> list:
    """The seeds of a request, best first (``retrieval.seeds``)."""
    if mode == 'degraded':
        count = (1 if parsed['workItemId'] else 0) + len(seeds.from_question(parsed['question'])) + selection.SEED_COUNT
        return seeds.at_random(count, f"{parsed['question']}\n{parsed['workItemId'] or ''}")
    found = [seeds.work_item(parsed['workItemId'])] if parsed['workItemId'] else []
    return (found + seeds.from_question(parsed['question'])
            + seeds.from_ranking(_seed_candidates(v6, parsed), selection.SEED_COUNT))


def answer(request: dict, *, core: Optional[sources.CoreReads] = None) -> dict:
    parsed = parse(request)
    mode = settings.MEMORY_SEMANTIC_SELECTION
    core = core or sources.CoreReads()
    lag = index_status()
    now = timezone.now()
    params = parsed['params']
    # Twice the limit sets how deep each ranking goes, so that a withheld
    # passage does not leave the result short of passages that exist. The
    # rankings are fused whole: ``_place`` walks every candidate they hold.
    model_unavailable = False
    semantic = text = None
    try:
        if mode == 'off':
            candidates = ranking.rank(parsed['question'], scope=parsed['scope'], limit=parsed['limit'] * 2,
                                      params=params)
        else:
            found = ranking.rankings(parsed['question'], scope=parsed['scope'], limit=parsed['limit'] * 2,
                                     params=params)
    except ModelUnavailable as err:
        # Answered from the full-text ranking alone and flagged incomplete
        # (REQ-07); every such query is logged.
        log.warning('embedding model unavailable; retrieval answers from full-text ranking only: %s', err)
        model_unavailable = True
        if mode == 'off':
            candidates = ranking.rank(parsed['question'], scope=parsed['scope'], limit=parsed['limit'] * 2,
                                      params=params, lexical_only=True)
        else:
            found = ranking.rankings(parsed['question'], scope=parsed['scope'], limit=parsed['limit'] * 2,
                                     params=params, lexical_only=True)
    if mode != 'off':
        candidates = ranking.fuse(found, scope=parsed['scope'], params=params)
        text = {c.unit_id for c in found.lexical} | {unit_id for unit_id, _, _ in found.similar}
        # REQ-10: a request declaring the platform scope reads no relation.
        # The degraded selection never seeds from the work item, so it cannot
        # say whether the id names one: it reports nothing unresolved.
        semantic = (selection.Selection() if parsed['scope'] == 'platform'
                    else selection.select(_seeds(parsed, mode, candidates),
                                          work_item_id=None if mode == 'degraded' else parsed['workItemId']))
        if semantic.related:
            candidates = ranking.fuse(found, scope=parsed['scope'], params=params, related=semantic.related)

    placed, withheld = _place(candidates, parsed['limit'], params.session_cap, core)
    passages = []
    for members in placed:
        candidate, status = members[0]
        passage = _passage(len(passages) + 1, candidate, status, now)
        if len(members) > 1:
            passage['sources'] = [_source(*member) for member in members]
        if semantic is not None:
            passage['selectedBy'] = (['text'] if candidate.unit_id in text else []) + list(
                semantic.paths.get(candidate.unit_id, []))
        passages.append(passage)

    semantic_reasons = semantic.reasons if semantic is not None else []
    incomplete = bool(lag['incomplete']) or model_unavailable or bool(semantic_reasons)
    reasons = list(lag['reasons']) + ([MODEL_UNAVAILABLE_REASON] if model_unavailable else []) + semantic_reasons
    body = {
        'question': parsed['question'],
        'scope': parsed['scope'],
        'scopesSearched': [parsed['scope']] if parsed['scope'] else list(SCOPES),
        'passages': passages,
        'withheld': withheld,
        'incomplete': incomplete,
        'incompleteReasons': reasons,
        # REQ-07: an empty result means "nothing relevant" only when the
        # index was not behind and no passage was withheld as not current.
        'nothingRelevant': not passages and not incomplete and not withheld,
        'statusUnavailable': any((status or {}).get('state') == 'unavailable'
                                 for members in placed for _, status in members),
        'notice': NOTICE,
    }
    if semantic is not None:
        body['semantic'] = {'used': semantic.used, 'seeds': semantic.seeds, 'unresolvedSeeds': semantic.unresolved,
                            'queryRecords': semantic.records}
    parameters = {'limit': parsed['limit'], 'sessionWeight': params.session_weight,
                  'sessionCap': params.session_cap, 'semanticSelection': mode,
                  'nearDuplicateMaxChangedWords': duplicates.MAX_CHANGED_WORDS}
    if parsed['workItemId'] is not None:
        parameters['workItemId'] = parsed['workItemId']
    with transaction.atomic():
        entry = QueryLog.objects.create(
            question=parsed['question'], scope_declared=parsed['scope'], scopes_searched=body['scopesSearched'],
            parameters=parameters, response={}, index_incomplete=incomplete)
        body['queryId'] = entry.id
        entry.response = body
        entry.save(update_fields=['response'])
    return body
