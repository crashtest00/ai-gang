"""Projection Integrity REQ-06: an extraction record names its extractor. A
fresh extraction runs through the real extractor process; a result that
breaks the contract is injected at the spool, the interface between the two
processes; the upgrade is the real migration."""

import json
import shutil
import subprocess
import sys

import pytest
from django.utils import timezone

import extractor as extractor_package
from extraction import jobs
from extraction.models import ExtractionJob, ExtractionRecord
from extraction.sweep import sweep
from index import follow
from index.models import IndexSource
from tests.extraction_support import (  # noqa: F401 - fixtures
    MEMORY_DIR, core, drain, extractor, spool_dir,
)
from tests.test_extraction_malformed_results import SpoolAnswerer

pytestmark = pytest.mark.django_db(transaction=True)


def _extract(core, spool_dir, content=b'Plain words.\n', filename='f.txt'):
    artifact_id = core.upload(content, filename)
    jobs.enqueue(artifact_id, 'created')
    assert drain(spool_dir) == ['done']
    return ExtractionRecord.objects.get(artifact_id=artifact_id)


def _answered(core, spool_dir, **fields):
    """The record made from an extractor result with ``fields`` in it."""
    result = {'outcome': 'extracted', 'format': 'text', 'text': 'Plain words.\n', **fields}
    with SpoolAnswerer(spool_dir, json.dumps(result)):
        return _extract(core, spool_dir)


# --- The version the extractor reports is the one recorded ------------------

def test_a_fresh_extraction_stores_the_version_the_extractor_reports(core, spool_dir, extractor):
    record = _extract(core, spool_dir)
    assert record.outcome == 'extracted'
    assert record.extractor_version == extractor_package.version()


def test_a_failure_the_extractor_reports_stores_its_version_too(core, spool_dir, extractor):
    record = _extract(core, spool_dir, b'%PDF-1.4\nnot really a pdf', 'broken.pdf')
    assert record.outcome == 'failed'
    assert record.extractor_version == extractor_package.version()


def test_a_failure_recorded_without_an_extractor_result_has_no_version(core, spool_dir):
    artifact_id = core.upload(b'x', 'gone.txt')
    core.artifacts[artifact_id]['missing'] = True
    jobs.enqueue(artifact_id, 'created')
    assert drain(spool_dir) == ['done']
    record = ExtractionRecord.objects.get(artifact_id=artifact_id)
    assert (record.outcome, record.extractor_version) == ('failed', None)


# --- The version is computed --------------------------------------------------

def _reported_version(parent):
    """What the extractor package under ``parent`` reports, in a process of
    its own."""
    return subprocess.run([sys.executable, '-c', 'import extractor; print(extractor.version())'], cwd=parent,
                          capture_output=True, text=True, check=True).stdout.strip()


@pytest.mark.parametrize('name', ['formats.py', 'child.py', '__main__.py', '__init__.py'])
def test_changing_a_python_file_of_the_package_changes_the_version(tmp_path, name):
    shutil.copytree(MEMORY_DIR / 'extractor', tmp_path / 'extractor', ignore=shutil.ignore_patterns('__pycache__'))
    before = _reported_version(tmp_path)
    assert before == extractor_package.version()  # where the package is installed changes nothing
    with open(tmp_path / 'extractor' / name, 'a') as source:
        source.write('\n# changed\n')
    assert _reported_version(tmp_path) != before


def test_changing_the_installed_pypdf_version_changes_the_version(monkeypatch):
    before = extractor_package.version()
    real = extractor_package.metadata.version
    assert real('pypdf') in before
    monkeypatch.setattr(extractor_package.metadata, 'version', lambda name: '99.0' if name == 'pypdf' else real(name))
    after = extractor_package.version()
    assert after != before and '99.0' in after


# --- The version is checked like the other fields -----------------------------

def test_a_result_without_a_version_is_recorded_with_none(core, spool_dir):
    record = _answered(core, spool_dir)
    assert (record.outcome, record.text, record.extractor_version) == ('extracted', 'Plain words.\n', None)


@pytest.mark.parametrize('version', [7, 'v' * 256])
def test_a_version_that_is_not_text_or_is_too_long_makes_the_result_malformed(core, spool_dir, version):
    record = _answered(core, spool_dir, extractorVersion=version)
    assert (record.outcome, record.text, record.extractor_version) == ('failed', None, None)
    assert 'malformed result: the result has an invalid extractor version' in record.failure_reason


def test_a_version_of_255_characters_is_accepted(core, spool_dir):
    record = _answered(core, spool_dir, extractorVersion='v' * 255)
    assert (record.outcome, record.extractor_version) == ('extracted', 'v' * 255)


def test_a_version_postgresql_cannot_store_does_not_stop_the_worker(core, spool_dir):
    record = _answered(core, spool_dir, extractorVersion='a\x00b\ud800')
    assert (record.outcome, record.extractor_version) == ('extracted', 'ab?')


# --- The upgrade, and a difference in version alone ----------------------------

def test_the_upgrade_leaves_existing_records_current_with_no_version_and_queues_nothing(core, spool_dir):
    import hashlib

    from django.core.management import call_command
    from django.db import connection
    from django.db.migrations.loader import MigrationLoader

    indexed, unindexed, failed = (core.upload(text, 'f.txt') for text in (b'One.\n', b'Two.\n', b'Three.\n'))
    call_command('migrate', 'extraction', '0001', verbosity=0)
    try:
        Old = (MigrationLoader(connection).project_state(('extraction', '0001_initial'))
               .apps.get_model('extraction', 'ExtractionRecord'))
        for artifact_id in (indexed, unindexed, failed):
            outcome = ({'outcome': 'failed', 'failure_reason': 'unreadable'} if artifact_id == failed else
                       {'outcome': 'extracted', 'format': 'text', 'text': core.content(artifact_id).decode()})
            Old.objects.create(artifact_id=artifact_id, source_updated_at=core.updated_at(artifact_id),
                               source_sha256=hashlib.sha256(core.content(artifact_id)).hexdigest(),
                               extracted_at=timezone.now(), **outcome)
        # `library_behind` reads only columns that exist on both sides.
        old = Old.objects.get(artifact_id=indexed)
        IndexSource.objects.create(
            source_key=f'artifact:{indexed}', source_class='library_file', indexed_at=timezone.now(),
            stamp={**follow._stamp(old.source_updated_at, old.source_sha256), 'outcome': old.outcome})
        rows = sorted(Old.objects.values_list())
        behind = sorted(follow.library_behind())
        assert behind == sorted([unindexed, failed])
    finally:
        call_command('migrate', 'extraction', verbosity=0)
    names = [f.attname for f in ExtractionRecord._meta.concrete_fields if f.attname != 'extractor_version']
    assert sorted(ExtractionRecord.objects.values_list(*names)) == rows
    assert set(ExtractionRecord.objects.values_list('extractor_version', flat=True)) == {None}
    counts = sweep()
    assert counts == {'artifacts': 3, 'sweep:missing': 0, 'sweep:updated': 0, 'sweep:changed': 0}
    assert not ExtractionJob.objects.exists()
    assert sorted(follow.library_behind()) == behind


def test_a_difference_in_version_alone_causes_no_new_extraction(core, spool_dir, extractor):
    record = _extract(core, spool_dir)
    ExtractionRecord.objects.update(extractor_version='an earlier extractor')
    sweep()
    assert not ExtractionJob.objects.filter(state='pending').exists()
    jobs.enqueue(record.artifact_id, 'created')  # the event delivered again
    assert drain(spool_dir) == ['done']
    record.refresh_from_db()
    assert record.extractor_version == 'an earlier extractor'
    core.edit_in_place(str(record.artifact_id), b'New words.\n')
    sweep()
    assert drain(spool_dir) == ['done']
    record.refresh_from_db()
    assert record.extractor_version == extractor_package.version()  # gained at the next extraction
