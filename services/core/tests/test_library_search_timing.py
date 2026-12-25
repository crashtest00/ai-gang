"""
Universal Search REQ-08's time target, on a store of the size it names: 5,000
work items, 20,000 comments with 20 megabytes of text in all, and 2,000 library
files of 50 megabytes in all, in a real repository with a working tree.

Three searches run five times each, one at a time, and each answer must take 2
seconds or less: a word that matches nothing, a word that matches most files,
and five words that are each in most files.

The target is for an idle install, and the store takes about 70 megabytes, so
the test runs only with ``SEARCH_TIMING=1``, on a quiet host:

    SEARCH_TIMING=1 .venv/bin/python -m pytest -s tests/test_library_search_timing.py
"""

from __future__ import annotations

import os
import random
import shutil
import time
import uuid
from datetime import timedelta

import pytest
from django.db import connection
from django.utils import timezone

from artifacts.models import SOURCE_GIT, Artifact
from tests.test_library_app_support import committed_lib, import_folder, person
from workitems.models import WorkItem, WorkItemComment, WorkItemStoryDetail

__all__ = ['committed_lib']

pytestmark = pytest.mark.skipif(
    os.environ.get('SEARCH_TIMING') != '1',
    reason='the 2 second target is for an idle host and the store takes 70 MB; set SEARCH_TIMING=1 to run it')

ITEMS, COMMENTS, FILES = 5_000, 20_000, 2_000
COMMENT_BYTES, FILE_BYTES = 1_000, 25_000
TARGET_SECONDS = 2

COMMON = ('backup', 'Release', 'operator', 'Schedule', 'verify')
SEARCHES = {'nothing': 'zyzzyva', 'one word': 'backup', 'five words': ' '.join(COMMON)}


def _text(rng: random.Random, vocabulary: list[str], size: int) -> str:
    """About ``size`` bytes of words in lines, with some letters outside
    ASCII. Each common word is in nine texts of ten, at any place."""
    words = rng.choices(vocabulary, k=size // 8)
    for word in COMMON:
        if rng.random() < 0.9:
            words[rng.randrange(len(words))] = word
    text = '\n'.join(' '.join(words[i:i + 12]) for i in range(0, len(words), 12))
    return text + ' ' + 'x' * max(0, size - len(text.encode()) - 1)


@pytest.fixture
def full_store(committed_lib):
    rng = random.Random(8)
    letters = 'abcdefghijklmnopqrstuvwxyABCDEFGHIJKLMNOPQRSTUVWXYé—'
    vocabulary = [''.join(rng.choices(letters, k=rng.randint(3, 11))) for _ in range(5_000)]
    now = timezone.now()
    items = [WorkItem(id=uuid.uuid4(), project=f'project-{n % 5}', type='story' if n % 4 == 0 else 'task',
                      display_name=f'Item {n} {rng.choice(vocabulary)}', status='ready', external_key=f'KEY-{n}',
                      description=_text(rng, vocabulary, 200), updated_at=now - timedelta(minutes=n))
             for n in range(ITEMS)]
    WorkItem.objects.bulk_create(items, batch_size=1_000)
    WorkItemStoryDetail.objects.bulk_create(
        [WorkItemStoryDetail(work_item=item, behavior='b', acceptance_criteria='a', constraints='c', edge_cases='e',
                             out_of_scope='o') for item in items if item.type == 'story'], batch_size=1_000)
    WorkItemComment.objects.bulk_create(
        [WorkItemComment(work_item=items[n % ITEMS], author='tester', body=_text(rng, vocabulary, COMMENT_BYTES))
         for n in range(COMMENTS)], batch_size=1_000)
    import_folder(committed_lib, {'first.md': b'# First\n'})
    records = []
    try:
        for n in range(FILES):
            path = committed_lib.tree / 'strategy' / f'folder-{n % 40}' / f'document-{n}.md'
            path.parent.mkdir(exist_ok=True)
            path.write_text(_text(rng, vocabulary, FILE_BYTES), encoding='utf-8')
            records.append(Artifact(file=f'git/library/{path.relative_to(committed_lib.tree)}', uploaded_by='tester',
                                    source=SOURCE_GIT))
        Artifact.objects.bulk_create(records, batch_size=1_000)
        with connection.cursor() as cursor:
            cursor.execute('ANALYZE')
        yield committed_lib
    finally:
        shutil.rmtree(committed_lib.tree)


def test_req08_each_of_fifteen_searches_of_the_full_store_takes_two_seconds_or_less(full_store):
    texts = WorkItemComment.objects.values_list('body', flat=True)
    files = [p.stat().st_size for p in full_store.tree.rglob('document-*.md')]
    assert WorkItem.objects.count() == ITEMS and len(texts) == COMMENTS and len(files) == FILES
    assert sum(len(text.encode()) for text in texts) >= 20_000_000 and sum(files) >= 50_000_000
    print(f'\nload {os.getloadavg()}')
    client = person()
    times = {}
    for label, text in SEARCHES.items():
        for _run in range(5):
            started = time.monotonic()
            response = client.get('/api/search', {'q': text})
            seconds = time.monotonic() - started
            assert response.status_code == 200, response.content
            times.setdefault(label, []).append(seconds)
            totals = [group['total'] for group in response.json().values()]
            print(f'{label}: {seconds:.2f} s, totals {totals}')
        if label == 'nothing':
            assert totals == [0, 0, 0]
        else:
            assert totals[1] > ITEMS / 2 and totals[2] > FILES / 2
    print(f'load {os.getloadavg()}')
    assert [seconds for runs in times.values() for seconds in runs if seconds > TARGET_SECONDS] == []
