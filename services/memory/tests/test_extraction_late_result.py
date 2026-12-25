"""Projection Integrity REQ-07: a result that ties with the extraction record
on ``updatedAt`` and differs in its hash is written only if its hash is that
of the present bytes. Every case runs ``jobs.run`` over the fake Core's real
HTTP, on a real spool. The test plays the extractor where it has to choose
which of two extractions ends first."""

import hashlib
import json
import os
import threading
from datetime import timedelta

import pytest
from django.db import connection, transaction
from django.utils import timezone

from extraction import jobs
from extraction.models import ExtractionJob, ExtractionRecord
from extraction.spool import Spool
from extraction.sweep import sweep
from tests.extraction_support import (  # noqa: F401 - fixtures
    core, drain, extractor, spool_dir, wait_for,
)

pytestmark = pytest.mark.django_db(transaction=True)

EARLIER, FIRST, SECOND = b'Neither.\n', b'First bytes.\n', b'Second bytes.\n'


def _sha(content):
    return hashlib.sha256(content).hexdigest()


def _write_record(artifact_id, updated_at, content):
    """The record another job committed from ``content``."""
    return ExtractionRecord.objects.update_or_create(artifact_id=artifact_id, defaults={
        'source_updated_at': updated_at, 'source_sha256': _sha(content), 'outcome': 'extracted', 'format': 'text',
        'text': content.decode(), 'failure_reason': None, 'extracted_at': timezone.now()})[0]


def _assert_holds(artifact_id, content):
    record = ExtractionRecord.objects.get(artifact_id=artifact_id)
    assert (record.source_sha256, record.text) == (_sha(content), content.decode())


class RunningJob:
    """A claimed job running in a worker thread of its own, held at the
    extractor until ``finish``."""

    def __init__(self, job, spool_dir):
        self.job, self.spool_dir, self.state, self.error = job, spool_dir, None, None
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        assert wait_for(self._request), self.error
        self.request = self._request()
        os.rename(self.request, spool_dir / 'work' / self.request.name)  # claimed by the extractor

    def _run(self):
        try:
            self.state = jobs.run(self.job, Spool(self.spool_dir))
        except BaseException as err:  # noqa: BLE001 - reported by the test's own thread
            self.error = err
        finally:
            connection.close()

    def _request(self):
        return next((self.spool_dir / 'requests').glob(f'{self.job.id}-*'), None)

    def finish(self):
        name = self.request.name
        text = (self.spool_dir / 'work' / name / 'content').read_text()
        tmp = self.spool_dir / 'results' / f'.{name}.tmp'
        tmp.write_text(json.dumps({'outcome': 'extracted', 'format': 'text', 'text': text}))
        os.replace(tmp, self.spool_dir / 'results' / f'{name}.json')
        self.thread.join(20)
        assert not self.thread.is_alive() and self.error is None, self.error
        return self.state


# --- Two jobs, in both orders -----------------------------------------------------

@pytest.mark.parametrize('last', ['older', 'newer'])
def test_the_record_holds_the_present_bytes_whichever_of_two_jobs_completes_last(core, spool_dir, last):
    Spool(spool_dir)
    artifact_id = core.upload(FIRST, 'f.txt')
    jobs.enqueue(artifact_id, 'created')
    older = RunningJob(jobs.claim('slow-worker'), spool_dir)  # it has read FIRST

    core.edit_in_place(artifact_id, SECOND)  # the same updatedAt
    jobs.enqueue(artifact_id, 'created')
    # The slow worker's lease runs out. A second worker takes its job over,
    # cannot read Core, and gives it up to the newer job, which it runs.
    ExtractionJob.objects.filter(id=older.job.id).update(lease_expires_at=timezone.now() - timedelta(seconds=1))
    taken = jobs.claim('second-worker')
    assert taken.id == older.job.id
    jobs._release(taken, 'Core unavailable')
    newer = RunningJob(jobs.claim('second-worker'), spool_dir)  # it has read SECOND
    assert newer.job.id != older.job.id
    assert older.job.stamp_updated_at == newer.job.stamp_updated_at
    assert (older.job.stamp_sha256, newer.job.stamp_sha256) == (_sha(FIRST), _sha(SECOND))

    if last == 'older':
        assert newer.finish() == 'done'
        assert older.finish() == 'superseded'
        older.job.refresh_from_db()
        assert older.job.state == 'superseded'
        assert 'edited in place' in older.job.note and 'present bytes' in older.job.note
    else:
        assert older.finish() == 'done'
        assert newer.finish() == 'done'
    _assert_holds(artifact_id, SECOND)
    assert not ExtractionJob.objects.filter(state='pending').exists()  # a refused result queues nothing


# --- A record committed while the check runs ---------------------------------------

def _tied_job(core, content=FIRST):
    """A queued job for an artifact whose record ties with it on
    ``updatedAt`` and holds other bytes."""
    artifact_id = core.upload(content, 'f.txt')
    _write_record(artifact_id, core.updated_at(artifact_id), EARLIER)
    return artifact_id, jobs.enqueue(artifact_id, 'sweep:changed')


def test_a_record_committed_between_the_byte_read_and_the_lock_runs_the_check_again(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)

    def edited_and_extracted_by_another_job(read_id, nth):
        if nth == 2:  # the completion's read: it has been given FIRST
            core.edit_in_place(artifact_id, SECOND)
            _write_record(artifact_id, core.updated_at(artifact_id), SECOND)
            connection.close()

    core.after_byte_read = edited_and_extracted_by_another_job
    assert drain(spool_dir) == ['superseded']
    assert core.byte_reads[artifact_id] == 3
    _assert_holds(artifact_id, SECOND)


def test_a_first_record_another_job_inserts_after_the_lock_runs_the_check_again(core, spool_dir):
    """With no record there is no row to lock: the other job's insert is
    uncommitted while this one completes, so only the primary key stops it."""
    Spool(spool_dir)
    artifact_id = core.upload(FIRST, 'f.txt')
    jobs.enqueue(artifact_id, 'created')
    running = RunningJob(jobs.claim('test-worker'), spool_dir)
    core.edit_in_place(artifact_id, SECOND)

    def waits_for_the_other_insert():
        with connection.cursor() as cursor:
            cursor.execute('SELECT pg_stat_clear_snapshot()')  # else a transaction sees only its first look
            cursor.execute("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
                           "AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO \"extraction_record\"%%'")
            return cursor.fetchone()[0] == 1

    finisher = threading.Thread(target=running.finish, daemon=True)
    with transaction.atomic():
        _write_record(artifact_id, core.updated_at(artifact_id), SECOND)
        finisher.start()
        assert wait_for(waits_for_the_other_insert)
    finisher.join(20)
    assert (running.state, running.error) == ('superseded', None)
    _assert_holds(artifact_id, SECOND)


def test_the_bytes_are_hashed_while_the_record_is_not_locked(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    lockable = []

    def lock_the_record(read_id, nth):
        if nth == 2:
            with transaction.atomic():
                lockable.append(ExtractionRecord.objects.select_for_update(nowait=True).get(artifact_id=read_id))
            connection.close()

    core.after_byte_read = lock_the_record
    assert drain(spool_dir) == ['done']
    assert len(lockable) == 1


# --- Each row of the table -----------------------------------------------------------

def test_a_tied_result_from_the_present_bytes_replaces_the_record(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    assert drain(spool_dir) == ['done']
    _assert_holds(artifact_id, FIRST)


def _at_completion(core, change):
    """Run ``change`` once the job has read its stamp: at its third record
    read, the one its completion starts with."""
    def hook(artifact_id, nth):
        if nth == 3:
            change(artifact_id)
    core.after_record_read = hook


def test_a_refused_result_queues_nothing_and_one_sweep_and_one_extraction_repair_the_record(
        core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    _at_completion(core, lambda i: core.edit_in_place(i, SECOND))
    assert drain(spool_dir) == ['superseded']
    job.refresh_from_db()
    assert 'present bytes' in job.note
    _assert_holds(artifact_id, EARLIER)  # the record stays, though it is out of date too
    assert ExtractionJob.objects.count() == 1
    assert sweep()['sweep:changed'] == 1
    assert drain(spool_dir) == ['done']
    _assert_holds(artifact_id, SECOND)
    assert ExtractionJob.objects.count() == 2


def test_a_tied_result_is_refused_when_the_file_has_gone_missing(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    _at_completion(core, lambda i: core.artifacts[i].update(missing=True))
    assert drain(spool_dir) == ['superseded']
    _assert_holds(artifact_id, EARLIER)


def test_a_tied_result_that_recorded_a_missing_file_is_accepted_while_it_is_missing(core, spool_dir):
    artifact_id, job = _tied_job(core)
    core.artifacts[artifact_id]['missing'] = True
    assert drain(spool_dir) == ['done']
    record = ExtractionRecord.objects.get(artifact_id=artifact_id)
    assert (record.outcome, record.source_sha256, record.text) == ('failed', None, None)


def test_a_tied_result_that_recorded_a_missing_file_is_refused_once_the_file_is_back(core, spool_dir):
    artifact_id, job = _tied_job(core)
    core.artifacts[artifact_id]['missing'] = True
    _at_completion(core, lambda i: core.artifacts[i].update(missing=False))
    assert drain(spool_dir) == ['superseded']
    _assert_holds(artifact_id, EARLIER)


def test_a_tied_job_ends_done_when_the_artifact_is_gone_from_core(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    _at_completion(core, lambda i: core.artifacts.pop(i))  # after the record read, before the byte read
    assert drain(spool_dir) == ['done']
    job.refresh_from_db()
    assert job.note == 'artifact no longer in Core; nothing recorded'
    _assert_holds(artifact_id, EARLIER)


def test_a_tied_job_is_released_and_tried_again_when_core_cannot_serve_the_bytes(core, spool_dir, extractor):
    artifact_id, job = _tied_job(core)
    _at_completion(core, lambda i: setattr(core, 'fail_bytes', True))
    assert drain(spool_dir) == ['pending']
    job.refresh_from_db()
    assert job.note.startswith('Core unavailable') and job.not_before > timezone.now()
    _assert_holds(artifact_id, EARLIER)
    core.fail_bytes = False
    ExtractionJob.objects.update(not_before=timezone.now())
    assert drain(spool_dir) == ['done']
    _assert_holds(artifact_id, FIRST)
