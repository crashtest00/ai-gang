"""
A person's decision calls through the library API (Decision Card):

  GET  /api/decisions              the open decisions, or all of them (REQ-01)
  POST /api/decisions              put a decision (REQ-09)
  GET  /api/decisions/<id>         one decision, open or closed (REQ-01)
  POST /api/decisions/<id>/answer  answer it, or relay the answer its User
                                   Assignee gave in chat (REQ-06, REQ-08,
                                   REQ-10)

Each is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the views name no scope.
Every refusal made here carries ``error``, a fixed code, and ``message``, a
sentence for the person: the UI replaces its whole page on a 403 without one.

A **decision** is what ``library.decision_state`` says it is. Who **put** it is
the actor of its first status history row. An agent's actor has the form
``<agentId>:<sessionId>``, so it never equals a username.

Both writes use the origin ``ADMIN_UI``, under which the write gate records
the write or refuses it, and never forwards it.
"""

from __future__ import annotations

import re
import uuid

from django.db import IntegrityError, transaction
from django.db.models import F, Func, TextField, Value
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from workitems import readstore, status_vocabulary, store, write_gate
from workitems.models import (
    DecisionOption, DecisionWorkItem, ProjectStatusConfig, WorkItem, WorkItemComment, WorkItemHistory, WorkItemLink,
)
from workitems.serializers import serialize_comment

from . import decision_state
from .views import _is_storable, _json_object, library_view
from .work_items import library_work_items

RECORDED = 'recorded'
RE_PRESENTED = 're-presented'
ANSWER_TAKEN = 'answer-taken'
OPEN = 'open'

LIST_PARAMETERS = ('project', 'assignee', 'state')
LIST_VALUES = {'assignee': ('me',), 'state': ('open', 'all')}
ANSWER_KEYS = {'option', 'own', 'reason', 'relay'}
# REQ-14: the fixed start of an own answer's comment. It keeps an answer such
# as "2 containers at most" from being read as option 2.
OWN_ANSWER_START = 'Own answer: '
PUT_TEXTS = ('project', 'assignee', 'question', 'block')
PUT_KEYS = {'id', 'rePresents', *PUT_TEXTS}
PUT_PERMISSION = 'workitems.add_workitem'
RECORD_AGENT = 'pm-adjudicating-agent'

# REQ-02: the marker lines that may lead a description. PostgreSQL's `^`
# matches at the start of the text only, so a later line never counts, and
# `substring` returns the one capturing group.
RE_PRESENTS_LINE = rf'Re-presents: ({UUIDConverter.regex})[ \t]*\r?(?:\n|$)'
RE_PRESENTS_MARKER = rf'(?i)^Question key: {UUIDConverter.regex}[ \t]*\r?\n{RE_PRESENTS_LINE}'


class Refused(Exception):
    """A refusal by a write's own checks. Raised, so that it also rolls back
    the transaction it is raised in."""

    def __init__(self, status: int, error: str, message: str):
        super().__init__(message)
        self.response = JsonResponse({'error': error, 'message': message}, status=status)


def _malformed(message: str) -> Refused:
    return Refused(400, 'INVALID_REQUEST', message)


def _not_a_decision() -> Refused:
    return Refused(404, 'NOT_A_DECISION', 'There is no decision with this id.')


def _body(request, keys: set[str]) -> dict:
    try:
        body = _json_object(request)
    except ValueError as err:
        raise _malformed(f'The request body could not be read: {err}.') from err
    unknown = sorted(set(body) - keys)
    if unknown:
        raise _malformed(f'The request has unknown keys: {unknown}.')
    return body


# -------------------------------------------------------------------- reads

def _first_moves(history) -> dict:
    """Each task's first move from ``proposed`` to ``ready``. ``history`` is
    in order of time."""
    moves = {}
    for row in history:
        if (row.old_value, row.new_value) == ('proposed', 'ready'):
            moves.setdefault(row.work_item_id, row.occurred_at)
    return moves


def _re_presenters(ids) -> dict:
    """The latest created decision that re-presents each of ``ids``."""
    named = Func(F('description'), Value(RE_PRESENTS_MARKER), function='substring', output_field=TextField())
    rows = (decision_state.decisions().annotate(re_presents=Func(named, function='lower'))
            .filter(re_presents__in=[str(one) for one in ids])
            .order_by('created_at', 'id').values_list('re_presents', 'id'))
    return {uuid.UUID(earlier): later for earlier, later in rows if earlier != str(later)}


def _records(ids) -> dict:
    """The first decision record that links each of ``ids``, in the order of
    the decision-record read, as REQ-01 returns it."""
    first = {}
    for link in (DecisionWorkItem.objects.filter(work_item_id__in=ids).select_related('record')
                 .order_by('record__decided_at', 'record__recorded_at', 'record_id')):
        first.setdefault(link.work_item_id, link.record)
    options = {(option.record_id, option.number): option.what_happens
               for option in DecisionOption.objects.filter(record__in=set(first.values()))}
    return {item_id: {'id': str(record.id), 'chosenOptionNumber': record.chosen_option_number,
                      'whatHappens': options.get((record.id, record.chosen_option_number)),
                      'reason': record.reason}
            for item_id, record in first.items()}


def _decision_bodies(items: list[WorkItem]) -> list[dict]:
    """Each decision as REQ-01 returns it. The number of queries is the same
    for any number of decisions."""
    ids = [item.id for item in items]
    # The first created record task, then the lower id.
    task_of = {}
    for link in (WorkItemLink.objects
                 .filter(to_work_item_id__in=ids, link_type=store.RECORDS_LINK_TYPE,
                         from_work_item__deleted_at__isnull=True)  # BF-042: no link from a deleted item
                 .select_related('from_work_item').order_by('from_work_item__created_at', 'from_work_item_id')):
        task_of.setdefault(link.to_work_item_id, link.from_work_item)
    # The tasks are read before their history and the comments, so an answer
    # that commits in between is never reported as taken and missing.
    history = list(WorkItemHistory.objects.filter(
        work_item_id__in=[task.id for task in task_of.values()], field='status').order_by('occurred_at'))
    status_since = {row.work_item_id: row.occurred_at for row in history}
    answered_at = _first_moves(history)
    comments = {}
    for comment in WorkItemComment.objects.filter(work_item_id__in=ids).order_by('created_at', 'id'):
        comments.setdefault(comment.work_item_id, []).append(comment)
    re_presenters = _re_presenters(ids)
    records = _records(ids)
    custom_statuses = {}
    for row in ProjectStatusConfig.objects.filter(project__in={task.project for task in task_of.values()}):
        custom_statuses.setdefault(row.project, []).append(row)

    bodies = []
    for item, shared in zip(items, library_work_items(items)):
        task = task_of.get(item.id)
        if task is None:
            continue  # BF-042: every record task of this decision is deleted, so it is no decision now.
        moved = answered_at.get(task.id)
        answers = [] if moved is None else [
            comment for comment in comments.get(item.id, [])
            if comment.author == item.assignee_user.get_username() and comment.created_at <= moved]
        record, re_presenter = records.get(item.id), re_presenters.get(item.id)
        if record is not None:
            outcome = RECORDED
        elif re_presenter is not None:
            outcome = RE_PRESENTED
        else:
            outcome = OPEN if task.status == 'proposed' else ANSWER_TAKEN
        since = status_since.get(task.id)
        bodies.append({
            **shared,
            'decisionNumber': item.decision_number,
            'comments': [serialize_comment(comment) for comment in comments.get(item.id, [])],
            'outcome': outcome,
            'answer': None if not answers else {
                'body': answers[-1].body, 'author': answers[-1].author,
                'createdAt': answers[-1].created_at.isoformat(), 'relayedBy': answers[-1].relayed_by},
            'recordTask': {
                'id': str(task.id),
                'status': status_vocabulary.baseline_of(task.status, custom_statuses.get(task.project)),
                'statusSince': since and since.isoformat()},
            'record': record,
            'rePresentedBy': re_presenter and str(re_presenter),
        })
    return bodies


def _decision_body(decision_id) -> dict | None:
    items = list(decision_state.decisions().select_related('assignee_user').filter(id=decision_id))
    bodies = _decision_bodies(items) if items else []
    return bodies[0] if bodies else None


def _selection(request) -> dict:
    """The list's parameters, or the refusal."""
    unknown = sorted(set(request.GET) - set(LIST_PARAMETERS))
    if unknown:
        raise _malformed(f'The list has no parameters named {unknown}.')
    selection = {}
    for name in request.GET:
        values = request.GET.getlist(name)
        if len(values) != 1 or values[0] == '' or not _is_storable(values[0]):
            raise _malformed(f'The parameter {name} takes one non-empty value.')
        if name in LIST_VALUES and values[0] not in LIST_VALUES[name]:
            raise _malformed(f'The parameter {name} takes only these values: {list(LIST_VALUES[name])}.')
        selection[name] = values[0]
    return selection


def _listed(request, caller) -> JsonResponse:
    try:
        selection = _selection(request)
    except Refused:
        # REQ-01: each call writes its row, and so does a refused one.
        readstore.log_access('listDecisions', actor=caller.username)
        raise
    rows = decision_state.decisions() if selection.get('state') == 'all' else decision_state.open_decisions()
    if 'project' in selection:
        rows = rows.filter(project=selection['project'])
    if 'assignee' in selection:
        rows = rows.filter(assignee_user__username=caller.username)
    items = list(rows.select_related('assignee_user').order_by('created_at', 'id'))
    readstore.log_access('listDecisions', project=selection.get('project'), actor=caller.username)
    return JsonResponse(_decision_bodies(items), safe=False)


@library_view(['GET', 'POST'])
def decisions(request, caller):
    try:
        return _listed(request, caller) if request.method == 'GET' else _put(request, caller)
    except Refused as refusal:
        return refusal.response


@library_view(['GET'])
def decision(request, caller, decision_id):
    body = _decision_body(decision_id)
    readstore.log_access('getDecision', work_item_id=decision_id, project=body and body['project'],
                         actor=caller.username)
    return _not_a_decision().response if body is None else JsonResponse(body)


# ------------------------------------------------------------------- answer

def _put_by(decision_id) -> str | None:
    return (WorkItemHistory.objects.filter(work_item_id=decision_id, field='status')
            .order_by('occurred_at').values_list('actor', flat=True).first())


def _own_answer(own) -> str:
    """REQ-14: the comment of an own answer."""
    if not isinstance(own, str) or not own.strip() or not _is_storable(own):
        raise _malformed('Your own answer must be text that is not blank.')
    if store._is_need_more_info(own):
        # Core refuses a record of this text, so the decision would be stuck.
        raise _malformed('To ask for more information, choose the Need more info option instead.')
    return OWN_ANSWER_START + own.strip()


def _answer_body(request) -> tuple[str, bool]:
    """The comment's text and whether the answer is relayed (REQ-06, REQ-14).
    The body holds exactly one of ``option`` and ``own``."""
    body = _body(request, ANSWER_KEYS)
    relay = body.get('relay', False)
    if ('option' in body) == ('own' in body):
        raise _malformed('The answer must hold exactly one of option and own.')
    if 'own' in body and 'reason' in body:
        raise _malformed('An own answer takes no reason. Put your words in own.')
    if not isinstance(relay, bool):
        raise _malformed('The key relay takes only true or false.')
    if 'own' in body:
        return _own_answer(body['own']), relay
    option, reason = body['option'], body.get('reason', '')
    if isinstance(option, bool) or not isinstance(option, int) or option < 1:
        raise _malformed('The option must be a whole number above zero.')
    if not isinstance(reason, str) or not _is_storable(reason):
        raise _malformed('The reason must be text.')
    reason = reason.strip()
    return f'{option}. {reason}' if reason else str(option), relay


@library_view(['POST'])
def answer(request, caller, decision_id):
    """REQ-06 and REQ-08: the checks that can change run under the locks of
    ``decision_state.lock_with_record_tasks``, and the comment and the record
    task's move to ``ready`` commit with them or not at all."""
    try:
        text, relay = _answer_body(request)
        with transaction.atomic():
            item, tasks = decision_state.lock_with_record_tasks(decision_id)
            state = item and decision_state.decision_state(item, tasks)
            if state is None:
                raise _not_a_decision()
            assignee = item.assignee_user.get_username()
            if relay:
                if caller.username == assignee or caller.username != _put_by(item.id):
                    raise Refused(403, 'MAY_NOT_RELAY', 'Only the person who put this decision to someone else '
                                                        'can relay an answer to it.')
            elif caller.username != assignee:
                raise Refused(403, 'NOT_THE_ASSIGNEE', f'Only {assignee} can answer this decision.')
            if any(task.status != 'proposed' for task in tasks):
                raise Refused(409, 'ALREADY_ANSWERED', 'An answer to this decision was already taken.')
            if state != decision_state.OPEN:
                raise Refused(404, 'DECISION_CLOSED', 'This decision is closed, so it takes no answer.')
            if write_gate.route(item.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
                write_gate.refuse(write_gate.Origins.ADMIN_UI, 'answering a decision')
            store.append_comment(item.id, assignee, text, origin=write_gate.Origins.ADMIN_UI,
                                 relayed_by=caller.username if relay else None)
            return JsonResponse(_decision_body(item.id))
    except Refused as refusal:
        return refusal.response
    except write_gate.WriteGateRejectedError as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)


# ---------------------------------------------------------------------- put

def _uuid(body: dict, key: str) -> str:
    value = body.get(key)
    if not isinstance(value, str) or not re.fullmatch(UUIDConverter.regex, value.lower()):
        raise _malformed(f'The key {key} must be a UUID.')
    return value.lower()


def _put_body(request, caller) -> dict:
    body = _body(request, PUT_KEYS)
    put = {'id': _uuid(body, 'id'), 'rePresents': _uuid(body, 'rePresents') if 'rePresents' in body else None}
    for key in PUT_TEXTS:
        value = body.get(key)
        if not isinstance(value, str) or not value.strip() or not _is_storable(value):
            raise _malformed(f'The key {key} must be text that is not blank.')
        put[key] = value
    if put['rePresents'] is None and re.match(RE_PRESENTS_LINE, put['block'], re.IGNORECASE):
        # The block follows the marker lines, so this line would be read as
        # one, past the checks that ``rePresents`` gets.
        raise _malformed('The block must not start with a Re-presents line. Use the key rePresents.')
    if put['assignee'] == caller.username:
        raise Refused(400, 'ASSIGNEE_IS_CALLER', 'You cannot put a decision to yourself.')
    return put


def _description(put: dict) -> str:
    lines = [f'Question key: {put["id"]}']
    if put['rePresents'] is not None:
        lines.append(f'Re-presents: {put["rePresents"]}')
    return '\n'.join([*lines, put['block']])


def _repeated(put: dict, caller) -> JsonResponse | None:
    """The answer to a put whose id is already a work item's: 200 when the
    same caller put the same content, else 409. None when the id is free. The
    assignee compared is the one the decision was put to, so a reassignment
    since then does not turn a repeat into a conflict."""
    item = WorkItem.all_objects.filter(id=put['id']).first()
    if item is None:
        return None
    if item.deleted_at is not None:
        # BF-042: a deleted item keeps its row, so its id stays taken.
        raise Refused(409, 'DECISION_EXISTS', 'This id belongs to a deleted work item. '
                                              'Restore it in the admin, or use another id.')
    first_assignee = (WorkItemHistory.objects.filter(work_item_id=item.id, field='assignee_user')
                      .order_by('occurred_at').values_list('new_value', flat=True).first())
    same = ((_put_by(item.id), item.project, first_assignee, item.display_name, item.description)
            == (caller.username, put['project'], put['assignee'], put['question'], _description(put)))
    body = _decision_body(item.id) if same else None
    if body is None:
        raise Refused(409, 'DECISION_EXISTS', 'This id already belongs to a different decision or work item.')
    return JsonResponse(body)


def _check_re_presents(earlier_id: str, caller) -> None:
    earlier = _decision_body(earlier_id)
    if earlier is None or _put_by(earlier_id) != caller.username:
        raise Refused(403, 'NOT_YOUR_DECISION', 'You can re-present only a decision that you put.')
    if earlier['answer'] is None:
        raise Refused(409, 'NOT_ANSWERED_YET', 'The decision to re-present has had no answer yet.')


def _create(put: dict, caller) -> None:
    """What the gateway creates when an agent puts a decision."""
    write = {'actor': caller.username, 'origin': write_gate.Origins.ADMIN_UI}
    store.create_work_item({
        'id': put['id'], 'project': put['project'], 'type': 'task', 'status': 'ready',
        'displayName': put['question'], 'assigneeUser': put['assignee'], 'description': _description(put),
    }, **write)
    task_id = str(uuid.uuid4())
    store.create_work_item({
        'id': task_id, 'project': put['project'], 'type': 'task', 'status': 'proposed',
        'displayName': f'Record the answer: {put["question"]}', 'assigneeAgentId': RECORD_AGENT,
        'description': f'Question key: {put["id"]}\nPut by outside session: {caller.username}',
    }, **write)
    store.create_link(task_id, put['id'], store.RECORDS_LINK_TYPE, **write)


def _put(request, caller) -> JsonResponse:
    if not request.user.has_perm(PUT_PERMISSION):
        raise Refused(403, 'MAY_NOT_PUT', f'Putting a decision needs the permission {PUT_PERMISSION}.')
    put = _put_body(request, caller)
    repeated = _repeated(put, caller)
    if repeated is not None:
        return repeated
    try:
        with transaction.atomic():
            if put['rePresents'] is not None:
                _check_re_presents(put['rePresents'], caller)
            _create(put, caller)
            return JsonResponse(_decision_body(put['id']), status=201)
    except store.AssignmentRejectedError as err:
        raise Refused(400, err.result['code'], str(err)) from err
    except write_gate.WriteGateRejectedError as err:
        raise Refused(409, err.code, str(err)) from err
    except IntegrityError:
        # Another put with this id committed first.
        repeated = _repeated(put, caller)
        if repeated is None:
            raise
        return repeated
