"""
Search the library: decisions, work items and documents by the words they
hold — Universal Search REQ-05 to REQ-09.

  GET  /api/search?q=<text>           ``decisions``, ``workItems`` and
                                      ``documents``, each a ``total`` with its
                                      first ``results``, or an ``error``

It is authenticated as every library API call is (``library.auth``), and an
agent token is refused 403 because the view names no scope. Each answer of 200
is logged with the person's username, and never with the searched text.

**Matching** (REQ-06). A search's words are its parts between white space, and
a record matches when each word occurs in it as plain text. Only A to Z match
in either case: text is compared as UTF-8 bytes after ``bytes.lower()`` here,
and after ``lower()`` under the ``C`` collation in the database, which both
change those 26 letters and no other. ``strpos`` gives no character a meaning,
as ``LIKE`` would.

**No index.** Both searches read the live records and the files of the working
tree, so a search is never behind them.

**Limits** (REQ-08). The work item search and the document search each have
``LIMIT_SECONDS`` for all their steps together. A search that reaches its
limit, or fails, gives its groups an ``error`` in place of their results, and
never the results it had so far. PostgreSQL's ``statement_timeout`` is for one
statement, so ``_limit_next_statement`` gives each one the time that is left.

**Links** (REQ-09). The files are found as ``documents.listing`` finds them,
by descriptor and with ``O_NOFOLLOW`` from each parent's descriptor, and each
is read through the descriptor of the folder it was seen in. No link is
followed, so nothing outside the library is read.
"""

from __future__ import annotations

import codecs
import errno
import logging
import os
import stat
import time
import traceback

from django.db import OperationalError, connection, transaction
from django.http import JsonResponse

from artifacts import storage
from artifacts.models import SOURCE_GIT, Artifact
from workitems import readstore

from . import decision_state, gitrepo
from .documents import _NOT_A_DIRECTORY, _open_child_directory
from .views import _is_storable, library_view

logger = logging.getLogger(__name__)

SHORTEST, LONGEST = 2, 200
RESULT_COUNT = 20
LIMIT_SECONDS = 5
BLOCK_BYTES = 1 << 20

# PostgreSQL's code for a statement that ``statement_timeout`` stopped.
QUERY_CANCELED = '57014'

# ``matched``, in the order the tests are made and the results are shown.
MATCHED = ('id', 'name', 'text')
ID, NAME, TEXT = range(3)

# A file that is gone or is a link when it is opened, or is a socket, which
# cannot be opened: the search leaves it out, as the list would.
_NOT_A_FILE = (errno.ENOENT, errno.ELOOP, errno.ENXIO)


class LimitReached(Exception):
    """A search used all its time."""


class _Limit:
    """The time one search has for all its steps."""

    def __init__(self):
        self.end = time.monotonic() + LIMIT_SECONDS

    def left(self) -> float:
        """The seconds left; raises ``LimitReached`` when there are none."""
        seconds = self.end - time.monotonic()
        if seconds <= 0:
            raise LimitReached
        return seconds


def _limit_next_statement(limit: _Limit) -> None:
    """Give the next statement the time that is left. Call it inside
    ``transaction.atomic()``: the setting ends with the transaction. It is
    never 0, which PostgreSQL reads as no limit."""
    milliseconds = max(1, int(limit.left() * 1000))
    with connection.cursor() as cursor:
        cursor.execute("SELECT set_config('statement_timeout', %s, true)", [str(milliseconds)])


def _fold(text: str) -> bytes:
    """``text`` as UTF-8 with A to Z in lower case and nothing else changed. A
    file name's undecodable bytes come back as they are on the disk."""
    return text.encode('utf-8', 'surrogateescape').lower()


# -------------------------------------------------------------- work items

# An item's text is put together once (``MATERIALIZED``), not once for each
# word. Its parts are joined with a line break, which no word holds, so no word
# matches across two of them; ``concat_ws`` leaves out a part that is NULL.
_WORK_ITEMS = """
WITH item_text AS MATERIALIZED (
    SELECT item.id,
           lower(item.display_name COLLATE "C") AS name,
           lower(concat_ws(chr(10), item.display_name, item.external_key, item.description,
                           story.behavior, story.acceptance_criteria, story.constraints, story.edge_cases,
                           story.out_of_scope, story.value_hypothesis, story.test_measurement,
                           comments.bodies) COLLATE "C") AS body
    FROM work_item item
    LEFT JOIN work_item_story_detail story ON story.work_item_id = item.id
    LEFT JOIN (SELECT work_item_id, string_agg(body, chr(10)) AS bodies
               FROM work_item_comment GROUP BY work_item_id) comments ON comments.work_item_id = item.id
    WHERE item.deleted_at IS NULL
), ranked AS (
    SELECT item.id, item.external_key, item.display_name, item.type, item.status, item.project, item.updated_at,
           CASE WHEN item.id::text = %s OR lower(item.external_key COLLATE "C") = %s THEN 0
                WHEN {name_holds_every_word} THEN 1
                WHEN {body_holds_every_word} THEN 2 END AS matched
    FROM work_item item JOIN item_text ON item_text.id = item.id
    WHERE item.deleted_at IS NULL
), grouped AS (
    SELECT ranked.*, id IN ({decisions}) AS is_decision, id IN ({open_decisions}) AS is_open
    FROM ranked WHERE matched IS NOT NULL
), numbered AS (
    SELECT grouped.*,
           count(*) OVER (PARTITION BY is_decision) AS total,
           row_number() OVER (PARTITION BY is_decision
                              ORDER BY matched, is_open DESC, updated_at DESC, id) AS position
    FROM grouped
)
SELECT is_decision, total, id, external_key, display_name, type, status, project, matched
FROM numbered WHERE position <= %s ORDER BY is_decision, position
"""


def _work_item_rows(whole: str, words: list[str], limit: _Limit) -> list[tuple]:
    """The first ``RESULT_COUNT`` matches of each group, each with its group's
    total."""
    decisions, decisions_values = decision_state.decisions().values('id').query.sql_with_params()
    open_decisions, open_values = decision_state.open_decisions().values('id').query.sql_with_params()
    statement = _WORK_ITEMS.format(
        name_holds_every_word=' AND '.join(['strpos(item_text.name, %s) > 0'] * len(words)),
        body_holds_every_word=' AND '.join(['strpos(item_text.body, %s) > 0'] * len(words)),
        decisions=decisions, open_decisions=open_decisions)
    with transaction.atomic():
        _limit_next_statement(limit)
        with connection.cursor() as cursor:
            cursor.execute(statement, [whole, whole, *words, *words, *decisions_values, *open_values, RESULT_COUNT])
            return cursor.fetchall()


def _search_work_items(whole: bytes, words: list[bytes]) -> dict:
    """The ``decisions`` and ``workItems`` groups."""
    groups = {'decisions': {'total': 0, 'results': []}, 'workItems': {'total': 0, 'results': []}}
    rows = _work_item_rows(whole.decode(), [word.decode() for word in words], _Limit())
    for is_decision, total, item_id, external_key, display_name, item_type, status, project, matched in rows:
        group = groups['decisions' if is_decision else 'workItems']
        group['total'] = total
        group['results'].append({
            'id': str(item_id), 'external_key': external_key, 'display_name': display_name, 'type': item_type,
            'status': status, 'project': project, 'matched': MATCHED[matched]})
    return groups


# --------------------------------------------------------------- documents

def _text_holds(file_fd: int, words: list[bytes], limit: _Limit) -> bool:
    """Whether the file is UTF-8 text that holds every word. It is read in
    blocks; the end of each is kept, because a word can lie across two, and so
    can a character, which the incremental decoder allows for. The whole file
    is decoded before it counts as text."""
    decoder = codecs.getincrementaldecoder('utf-8')()
    keep = max(len(word) for word in words) - 1
    missing = words
    tail = b''
    try:
        while True:
            limit.left()
            block = os.read(file_fd, BLOCK_BYTES)
            decoder.decode(block, final=not block)
            if not block:
                return not missing
            if missing:
                window = tail + block.lower()
                missing = [word for word in missing if word not in window]
                tail = window[-keep:] if keep else b''
    except UnicodeDecodeError:
        return False


def _file_holds(directory_fd: int, name: str, words: list[bytes], limit: _Limit) -> bool:
    """``_text_holds`` for the file ``name`` in the directory that
    ``directory_fd`` holds; False when it is no longer a regular file there.
    ``O_NONBLOCK`` keeps a pipe that took its place from holding the thread."""
    try:
        file_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory_fd)
    except OSError as err:
        if err.errno in _NOT_A_FILE:
            return False
        raise
    try:
        return stat.S_ISREG(os.fstat(file_fd).st_mode) and _text_holds(file_fd, words, limit)
    finally:
        os.close(file_fd)


def _search_tree(directory_fd: int, path: str, records: dict[str, tuple], whole: bytes, words: list[bytes],
                 limit: _Limit, found: list[tuple]) -> None:
    """Add the matches in the directory ``directory_fd`` holds, whose name is
    ``path`` (``<repo>/<path>``), to ``found``. The walk is
    ``documents._tree``'s: it sees the files that the document list shows."""
    with os.scandir(directory_fd) as scan:
        for entry in scan:
            limit.left()
            if entry.name == '.git':
                continue
            name = f'{path}/{entry.name}'
            if entry.is_dir(follow_symlinks=False):
                child_fd = _open_child_directory(directory_fd, entry.name)
                if child_fd is None:
                    continue
                try:
                    _search_tree(child_fd, name, records, whole, words, limit, found)
                finally:
                    os.close(child_fd)
            elif entry.is_file(follow_symlinks=False):
                ref = f'{storage.GIT_DIR}/{name}'
                record_id, document_type, status = records.get(ref, (None, None, None))
                folded = _fold(name)
                missing = [word for word in words if word not in folded]
                if record_id is not None and record_id.encode() == whole:
                    matched = ID
                elif not missing:
                    matched = NAME
                elif _file_holds(directory_fd, entry.name, missing, limit):
                    matched = TEXT
                else:
                    continue
                found.append((matched, name, ref, record_id, document_type, status))


def _document_records(limit: _Limit) -> list[tuple]:
    with transaction.atomic():
        _limit_next_statement(limit)
        return list(Artifact.objects.values_list('id', 'file', 'source', 'original_filename', 'document_type_id',
                                                 'status'))


def _search_documents(whole: bytes, words: list[bytes]) -> dict:
    """The ``documents`` group: the files of each repository's working tree,
    and the documents outside the repositories, by file name only."""
    limit = _Limit()
    records = {}
    found = []
    for artifact_id, path, source, filename, document_type, status in _document_records(limit):
        record_id = str(artifact_id)
        if source == SOURCE_GIT:
            records[path] = (record_id, document_type, status)
            continue
        folded = _fold(filename)
        if record_id.encode() == whole:
            matched = ID
        elif all(word in folded for word in words):
            matched = NAME
        else:
            continue
        found.append((matched, filename or record_id, record_id, record_id, document_type, status))
    for repo_name in gitrepo.list_repos():
        limit.left()
        if not gitrepo.Repo(repo_name).has_work_tree():
            continue
        try:
            work_fd = storage.open_directory_beneath(gitrepo.work_root(), repo_name)
        except OSError as err:
            if err.errno in _NOT_A_DIRECTORY:
                continue
            raise
        try:
            _search_tree(work_fd, repo_name, records, whole, words, limit, found)
        finally:
            os.close(work_fd)
    found.sort(key=lambda match: (match[0], match[1], match[3] or match[2]))
    return {'documents': {'total': len(found), 'results': [
        {'ref': ref, 'id': record_id, 'name': name, 'documentType': document_type, 'status': status,
         'matched': MATCHED[matched]}
        for matched, name, ref, record_id, document_type, status in found[:RESULT_COUNT]]}}


# ------------------------------------------------------------------- the read

def _groups_of(search_groups, names: list[str], subject: str, whole: bytes, words: list[bytes]) -> dict:
    """The groups one search feeds, or an ``error`` in each when it reached
    its limit or failed. The log names the failure by its class and its
    place, and a file's error in full. It leaves out a database's message,
    which can quote the statement, and with it the searched text."""
    try:
        return search_groups(whole, words)
    except Exception as err:
        stopped = isinstance(err, LimitReached) or (
            isinstance(err, OperationalError) and getattr(err.__cause__, 'sqlstate', None) == QUERY_CANCELED)
        logger.error('the search of %s %s: %s\n%s', subject, 'reached its limit' if stopped else 'failed',
                     err if isinstance(err, OSError) else type(err).__name__,
                     ''.join(traceback.format_tb(err.__traceback__)))
        reason = (f'The search of {subject} took longer than {LIMIT_SECONDS} seconds.' if stopped
                  else f'The search of {subject} failed.')
        return {name: {'error': reason} for name in names}


@library_view(['GET'])
def search(request, caller):
    unknown = sorted(set(request.GET) - {'q'})
    if unknown:
        return JsonResponse({'error': f'unknown parameters: {unknown}'}, status=400)
    values = request.GET.getlist('q')
    if len(values) != 1:
        return JsonResponse({'error': 'q (the text to search for) is required, once'}, status=400)
    text = values[0].strip()
    if not SHORTEST <= len(text) <= LONGEST:
        return JsonResponse({'error': f'a search is {SHORTEST} to {LONGEST} characters long'}, status=400)
    if not _is_storable(text):
        return JsonResponse({'error': 'q holds a character that cannot be stored'}, status=400)
    whole, words = _fold(text), [_fold(word) for word in text.split()]
    body = {
        **_groups_of(_search_work_items, ['decisions', 'workItems'], 'work items', whole, words),
        **_groups_of(_search_documents, ['documents'], 'documents', whole, words),
    }
    readstore.log_access('search', actor=caller.username)
    return JsonResponse(body)
