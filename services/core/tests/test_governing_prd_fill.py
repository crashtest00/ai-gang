"""
Governing PRD Link REQ-10 — ``manage.py fill_governing_prds``: which link each
form of the ``Governing PRD`` row settles, the reason printed for every
specification left empty, and that a second run changes nothing.
"""

from __future__ import annotations

import io

import pytest
from django.core.management import call_command

from artifacts.management.commands import fill_governing_prds as fill
from artifacts.models import Artifact, ArtifactGoverningPrdChange, apply_metadata
from tests.test_library_access_support import record
from tests.test_library_app_support import import_folder, lib, record_for  # noqa: F401 - lib is a fixture

PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
PRDS = {'v1/PRD.md': PRD, 'v2/PRD.md': PRD, 'v1/brief.md': 'Release Brief'}


def spec(row: str | None) -> bytes:
    rows = ['| Field | Value |', '| --- | --- |', '| Document type | Feature Specification |']
    if row is not None:
        rows.append(f'| Governing PRD | {row} |')
    return ('# A specification\n\n' + '\n'.join(rows) + '\n\n## 1. Objective\n\n'
            '| Governing PRD | [a later table](../../v2/PRD.md) |\n').encode()


FILLED = {
    'a link': '[PRD-V1](../PRD.md)',
    'a link to a part': '[PRD-V1](../PRD.md#5-scope), section 5',
    'a code name and a title': '[`PRD-V1`](<../PRD.md> "The PRD")',
    'the PRD and then the release brief': '[PRD-V1](../PRD.md); [release brief](../brief.md)',
    'the PRD twice': '[PRD-V1](../PRD.md), [again](../PRD.md#1)',
}
LEFT = {
    'no row': (None, fill.NO_ROW),
    'none and then a link': ('None. This is tooling. [`PRD-V1`](../PRD.md)', fill.NO_LEADING_LINK),
    'a missing document': ('[PRD-V9](../../v9/PRD.md)', fill.NO_DOCUMENT),
    'a placeholder': ('[PRD-{ID}]({path})', fill.NO_DOCUMENT),
    'an address': ('[PRD](https://example.com/PRD.md)', fill.NO_DOCUMENT),
    'outside the repository': ('[PRD](../../../../../PRD.md)', fill.NO_DOCUMENT),
    'not a PRD': ('[brief](../brief.md)', fill.NOT_A_PRD),
    'two PRDs': ('[PRD-V1](../PRD.md) and [PRD-V2](../../v2/PRD.md)', fill.SEVERAL_PRDS),
}


def run() -> list[str]:
    """The command's lines. ``call_command`` raises on any exit but 0."""
    out = io.StringIO()
    call_command('fill_governing_prds', stdout=out)
    return out.getvalue().splitlines()


def seed(env, rows: dict[str, str | None]) -> dict[str, Artifact]:
    """A library of the PRDs and one specification per row, typed as an
    install before the link had them: the type set, the link empty."""
    files = {path: b'# Doc\n' for path in PRDS}
    paths = {name: f'v1/features/{name.replace(" ", "-")}.md' for name in rows}
    files.update({paths[name]: spec(row) for name, row in rows.items()})
    import_folder(env, files)
    for path, type_name in PRDS.items():
        Artifact.objects.filter(pk=record_for(f'strategy/{path}').pk).update(document_type=type_name)
    specs = {name: record_for(f'strategy/{path}') for name, path in paths.items()}
    Artifact.objects.filter(pk__in=[s.pk for s in specs.values()]).update(document_type=FEATURE)
    return specs


@pytest.mark.parametrize('form', FILLED)
def test_req10_a_row_that_settles_the_prd_fills_the_link_with_its_history(lib, form):  # noqa: F811
    specs = seed(lib, {form: FILLED[form]})
    updated = record(specs[form].id)['updatedAt']

    assert run() == ['filled 1']

    prd = str(record_for('strategy/v1/PRD.md').id)
    stored = record(specs[form].id)
    assert stored['governingPrd'] == prd
    assert [(h['previousPrd'], h['newPrd'], h['actor']) for h in stored['governingPrdHistory']] == [
        (None, prd, 'fill_governing_prds')]
    assert stored['updatedAt'] == updated


@pytest.mark.parametrize('form', LEFT)
def test_req10_a_row_that_does_not_settle_the_prd_is_listed_with_its_reason(lib, form):  # noqa: F811
    row, reason = LEFT[form]
    specs = seed(lib, {form: row})

    assert run() == ['filled 0', f'{specs[form].path}: {reason}']
    assert record(specs[form].id)['governingPrd'] is None


def test_req10_a_file_off_main_and_a_stored_file_outside_a_repository_are_listed(lib):  # noqa: F811
    seed(lib, {})
    gone = Artifact.objects.create(file='git/library/strategy/gone.md', original_filename='gone.md', source='git',
                                   document_type_id=FEATURE)
    stored = Artifact.objects.create(file='ab/cdef', original_filename='spec.md', document_type_id=FEATURE)

    assert run() == ['filled 0', f'{stored.path}: {fill.NOT_IN_A_REPOSITORY}', f'{gone.path}: {fill.NOT_ON_MAIN}']


def test_req10_the_filled_and_the_listed_are_every_empty_specification_and_a_second_run_changes_nothing(lib):  # noqa: F811
    specs = seed(lib, {**FILLED, **{name: row for name, (row, _) in LEFT.items()}, 'set earlier': FILLED['a link']})
    v2 = record_for('strategy/v2/PRD.md')
    apply_metadata(specs['set earlier'].id, actor='alice', governing_prd=v2.id)
    empty = Artifact.objects.filter(document_type=FEATURE, governing_prd__isnull=True).count()

    first = run()

    print('\n'.join(first))  # the hand-back shows both runs (pytest -s)
    assert first[0] == f'filled {len(FILLED)}'
    assert len(first) - 1 == len(LEFT) == empty - len(FILLED)
    assert {line.split(': ')[0] for line in first[1:]} == {specs[name].path for name in LEFT}
    assert record(specs['set earlier'].id)['governingPrd'] == str(v2.id)

    def state():
        return (sorted(Artifact.objects.values_list('id', 'document_type', 'governing_prd', 'updated_at')),
                ArtifactGoverningPrdChange.objects.count())

    before = state()
    second = run()

    print('\n'.join(second))
    assert second == ['filled 0', *first[1:]]
    assert state() == before


def test_req10_a_link_set_after_the_list_was_read_is_not_replaced(lib, monkeypatch):  # noqa: F811
    """The link is empty when the command lists the document, and a person sets
    it before the command locks the record."""
    specs = seed(lib, {'a link': FILLED['a link']})
    v2 = record_for('strategy/v2/PRD.md')
    find = fill.find_prd

    def set_meanwhile(path):
        prd = find(path)
        apply_metadata(specs['a link'].id, actor='alice', governing_prd=v2.id)
        return prd

    monkeypatch.setattr(fill, 'find_prd', set_meanwhile)
    assert run() == ['filled 0']
    assert record(specs['a link'].id)['governingPrd'] == str(v2.id)
