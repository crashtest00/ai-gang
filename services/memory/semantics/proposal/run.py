"""One proposal request, from the relayed call to its record (Assertions
REQ-04, REQ-05, REQ-06).

The steps, each refusing before the next begins:

1. the body: ``{"sources": [...]}``, at least one (``invalid-request``, 400);
2. the sources (``sources.resolve``): a source that is not a typed library
   document with a current extraction, or a work item, is refused by name
   (``invalid-source``, 422); a work item's record unreadable is
   ``source-unavailable`` (503);
3. availability: ``memory-proposer``'s reporter says the model is not
   available (``proposal-unavailable``, 503, with its ``reason``, the
   ``capacity`` it compared and its ``detail``, the load error) (REQ-05);
4. the model: the prompt (``proposer/prompt.txt``) with the sources' text
   numbered from 1 and the entities derived from them, sent to the runtime
   outside any transaction, as a run takes minutes. A runtime that fails,
   answers nothing, or answers something that is not the schema's JSON ends
   the run ``proposal-failed`` (502), its raw output recorded when it
   answered;
5. each candidate: ``candidates.check``, then ``record.record`` as an
   ``open`` assertion of origin ``proposed`` that names the run; one that
   either refuses is dropped with its reason.

Every request that reaches step 1 is recorded in one transaction: the run
(``ProposalRun``, whatever came of it), each kept candidate's assertion and
the call (``AssertionCall``, operation ``propose``, with the response). A
request refused ``relay-required`` or ``actor-required`` is recorded
nowhere (REQ-14).
"""

from __future__ import annotations

import json
import logging
import uuid
from string import Template
from typing import Optional

from django.db import transaction
from django.utils import timezone

from ..assertions import record
from ..assertions.record import Refused
from ..assertions.routes import holds
from ..models import AssertionCall, ProposalRun
from . import candidates, client, sources

log = logging.getLogger('memory.semantics')

INVALID = record.INVALID
PROPOSAL_UNAVAILABLE = 'proposal-unavailable'
PROPOSAL_FAILED = 'proposal-failed'


def render_prompt(template: str, resolved: sources.Resolved) -> str:
    """The prompt template with the entities derived from the sources, then
    the sources' text, each line as ``<number>: <text>``."""
    listed = '\n'.join(f'- {e.identity} — {e.title}' for e in resolved.entities)
    blocks = []
    for block in resolved.blocks:
        numbered = '\n'.join(f'{n}: {text}' for n, text in enumerate(block.lines, start=1))
        blocks.append(f'Source: {block.name}\n{numbered}')
    return Template(template).substitute(entities=listed, sources='\n\n'.join(blocks))


def run_json(run: ProposalRun) -> dict:
    """The run record, in full: what the call returns for a run that ran and
    what ``GET /proposals/<id>`` returns for any run."""
    return {
        'run': run.pk,
        'recordedAt': run.created_at.isoformat(),
        'requester': run.requester,
        'status': run.status,
        'refusal': run.refusal,
        'message': run.message,
        'sources': run.sources,
        'model': run.model,
        'rawOutput': run.raw_output,
        'kept': [{**k, 'iri': record.iri(k['assertion'])} for k in run.kept],
        'dropped': run.dropped,
    }


def _named(body) -> list:
    named = body.get('sources') if isinstance(body, dict) else None
    if not isinstance(named, list) or not named:
        raise Refused(400, INVALID, 'sources: one or more named sources, {"sources": [{"artifactId": ...} | '
                                    '{"workItemId": ...}, ...]}')
    return named


def propose(store, actor: str, body) -> tuple[int, dict, int]:
    """Run the request and record it. Returns ``(status, body, call id)``."""
    run = _Run(store, actor, body)
    try:
        run.ask()
    except Refused as refused:
        run.refused = refused
    return run.record()


class _Run:
    def __init__(self, store, actor: str, body):
        self.store, self.actor, self.body = store, actor, body
        self.id, self.started = str(uuid.uuid4()), timezone.now()
        self.resolved: Optional[sources.Resolved] = None
        self.state: Optional[dict] = None
        self.raw: Optional[str] = None
        self.found: list = []
        self.refused: Optional[Refused] = None

    def ask(self) -> None:
        self.resolved = sources.resolve(self.store, _named(self.body))
        self.state = state = client.availability()
        if not state['available']:
            raise Refused(503, PROPOSAL_UNAVAILABLE, f'memory-proposer cannot propose: {state["reason"]}',
                          {'reason': state['reason'], 'state': state['state'], 'capacity': state['capacity'],
                           'detail': state['error']})
        prompt = render_prompt(client.prompt_template(), self.resolved)
        try:
            self.raw = client.complete(prompt, state['decoding'] or client.default_decoding())
        except client.ProposerError as err:
            raise Refused(502, PROPOSAL_FAILED, f'the proposal model returned no usable answer: {err}') from None
        try:
            self.found = json.loads(self.raw)['candidates']
            if not isinstance(self.found, list):
                raise TypeError('"candidates" is not a list')
        except (ValueError, KeyError, TypeError) as err:
            raise Refused(502, PROPOSAL_FAILED, f'the proposal model\'s output is not the schema\'s JSON '
                                                f'({type(err).__name__}: {err})') from None

    def _judge(self) -> tuple[list, list]:
        """Check each candidate and record the ones kept as assertions. Runs
        inside the recording transaction."""
        by_name = {b.name: b for b in self.resolved.blocks}
        kept, dropped = [], []
        for candidate in self.found:
            outcome = candidates.check(candidate, by_name, self.resolved.entities)
            if isinstance(outcome, candidates.Dropped):
                dropped.append({'candidate': candidate, 'reason': outcome.reason, 'detail': outcome.detail})
                continue
            try:
                with transaction.atomic():
                    assertion = record.record(outcome, exists=lambda entity: holds(self.store, entity),
                                              proposal_run=self.id)
            except Refused as err:
                drop = candidates.Dropped.from_refusal(err)
                dropped.append({'candidate': candidate, 'reason': drop.reason, 'detail': drop.detail})
            else:
                kept.append({'candidate': candidate, 'assertion': assertion.pk})
        return kept, dropped

    def record(self) -> tuple[int, dict, int]:
        body, refused, state = self.body, self.refused, self.state
        named = body.get('sources') if isinstance(body, dict) and isinstance(body.get('sources'), list) else []
        with transaction.atomic():
            kept, dropped = ([], []) if refused else self._judge()
            run = ProposalRun.objects.create(
                id=self.id, created_at=self.started, requester=self.actor,
                status='ran' if not refused else ('failed' if refused.code == PROPOSAL_FAILED else 'refused'),
                refusal=refused.code if refused else None, message=refused.message if refused else None,
                sources=self.resolved.sources if self.resolved else named,
                model=None if state is None or state['model'] is None else {
                    'model': state['model'], 'runtime': state['runtime'], 'decoding': state['decoding']},
                raw_output=self.raw, kept=kept, dropped=dropped)
            if refused:
                status, payload = refused.status, {**refused.body(), 'run': run.pk}
            else:
                status, payload = 201, run_json(run)
            entry = AssertionCall.objects.create(
                operation='propose', actor=self.actor, assertion=None, request=body, status=status,
                response=payload, refusal=refused.code if refused else None)
        return status, payload, entry.pk
