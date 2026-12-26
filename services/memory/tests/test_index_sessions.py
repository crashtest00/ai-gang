"""Corpus Indexing REQ-10 (a session is indexed turn by turn, subagents
linked to their starting tool call, oversized tool results as stubs, no
bookkeeping record indexed), REQ-04's session rule (a run's steps are
indexed once its end record is archived or the session goes quiet, never
while it runs) and REQ-01's `memory/` notes, through the real archive:
the copier fills it, memory-api serves it, the indexer reads it."""

import json

import pytest

from index.models import IndexFailure
from index.status import index_status
from tests.index_support import (  # noqa: F401 - fixtures
    archive_api, asst, chained, checkout, core, index_once, prompt, redis_client, resolve_session_unit, search,
    session_writes, text_block, thinking, tool_use, unit_rows, units, whole_parse_rows,
)
from tests.support import Session as Src, conv, cost_state, enqueue, line

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture
def indexer(core, redis_client, archive_api, checkout):
    """Everything the indexer reads, with no Core or library records."""
    return archive_api


def _result(tool_use_id, text):
    record = conv('user', content=[{'type': 'tool_result', 'tool_use_id': tool_use_id, 'content': text}])
    return record


def _line_of(path, needle):
    for number, raw in enumerate(path.read_bytes().split(b'\n'), 1):
        if needle.encode() in raw:
            return number
    raise AssertionError(needle)


def test_req10_turns_subagents_stubs_and_no_bookkeeping(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    big = 'LOGLINE ' * 700  # 5,600 characters: above the stub threshold
    s.append([enqueue('ZEBRAPROMPT do the work'), {'type': 'ai-title', 'title': 'zebratitle', 'sessionId': 's'}]
             + chained(prompt('Fix the capybara build.'),
                       asst('m1', thinking('I should delegate the search.')),
                       asst('m1', tool_use('toolu_A', 'Agent', {'prompt': 'find the marmot'})),
                       _result('toolu_A', 'The subagent found the marmot in config.'),
                       asst('m2', tool_use('toolu_B', 'Bash', {'command': 'cat build.log'})),
                       _result('toolu_B', big),
                       asst('m3', text_block('The capybara build is fixed.')))
             + [{'type': 'yak-unknown-type', 'note': 'yakunknown'}, b'kiwiunparse not json\n', cost_state()])
    sub = s.sidecar('subagents', 'agent-a1.jsonl')
    s.append(chained(prompt('find the marmot'), asst('s1', text_block('Found the marmot under config/.'))), path=sub)
    s.write('subagents/agent-a1.meta.json', json.dumps({'agentType': 'general-purpose',
                                                         'toolUseId': 'toolu_A'}).encode())
    copier.reconcile()
    index_once()

    main_units = [u for u in units(source_class='session') if u.reference['file'].endswith(f'{s.id}.jsonl')]
    assert {u.reference['turn'] for u in main_units} == {'m1', 'm2', 'm3'}
    for unit in main_units:
        resolved, _ = resolve_session_unit(indexer, unit)
        assert resolved == unit.text
    m1 = next(u for u in main_units if u.reference['turn'] == 'm1')
    # One turn: the prompt it answers, the reasoning, the tool call and its result.
    assert 'Fix the capybara build.' in m1.text and 'delegate the search' in m1.text
    assert 'Tool call Agent (toolu_A)' in m1.text and 'found the marmot in config' in m1.text
    assert 'capybara build is fixed' not in m1.text

    m2 = next(u for u in main_units if u.reference['turn'] == 'm2')
    result_line = _line_of(s.transcript, 'LOGLINE')
    assert f'Tool result Bash (toolu_B): [stub: {len(big)} characters at archive line {result_line}' in m2.text
    assert search('LOGLINE') == []

    sub_units = [u for u in units(source_class='session') if u.reference['file'].endswith('agent-a1.jsonl')]
    assert sub_units and all(u.reference['parentSessionId'] == s.id and u.reference['toolUseId'] == 'toolu_A'
                             for u in sub_units)
    assert any('Found the marmot' in u.text for u in sub_units)
    for unit in sub_units:
        assert resolve_session_unit(indexer, unit)[0] == unit.text

    everything = ' '.join(u.text for u in units())
    for bookkeeping in ('ZEBRAPROMPT', 'zebratitle', 'yakunknown', 'kiwiunparse'):
        assert bookkeeping not in everything


def test_req10_a_turn_follows_the_parentuuid_chain_not_file_order(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    p = prompt('Choose a name for the otter service.')
    a1 = asst('m1', thinking('Branch one: call it otterd.'))
    a2 = asst('m1', text_block('Answer one: otterd.'))
    b1 = asst('m2', thinking('Branch two: call it lutra.'))
    b2 = asst('m2', text_block('Answer two: lutra.'))
    chained(p, a1, a2)
    b1['parentUuid'], b2['parentUuid'] = p['uuid'], b1['uuid']
    s.append([enqueue(), p, a1, b1, a2, b2, cost_state()])  # the branches interleave in the file
    copier.reconcile()
    index_once()
    by_turn = {u.reference['turn']: u for u in units(source_class='session')}
    assert set(by_turn) == {'m1', 'm2'}
    assert 'otterd' in by_turn['m1'].text and 'lutra' not in by_turn['m1'].text
    assert 'lutra' in by_turn['m2'].text and 'otterd' not in by_turn['m2'].text
    assert by_turn['m1'].reference['turnLines'] == [2, 3, 5]
    assert by_turn['m2'].reference['turnLines'] == [2, 4, 6]


def test_req10_an_oversized_turn_is_split_into_parts_that_each_resolve(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    paragraphs = '\n\n'.join(f'Paragraph {i} about the tapir rollout. ' + 'detail ' * 120 for i in range(12))
    s.append([enqueue()] + chained(prompt('Write the tapir plan.'), asst('m1', text_block(paragraphs)))
             + [cost_state()])
    copier.reconcile()
    index_once()
    parts = units(source_class='session')
    assert len(parts) > 1 and {u.reference['turn'] for u in parts} == {'m1'}
    assert all(len(u.text) <= 4000 for u in parts)
    assert [u.reference['offset'] for u in parts] == sorted(u.reference['offset'] for u in parts)
    for unit in parts:
        assert resolve_session_unit(indexer, unit)[0] == unit.text


def test_req04_a_runs_steps_are_indexed_once_its_end_record_is_archived_not_while_it_runs(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue()] + chained(prompt('First run.'), asst('m1', text_block('The gecko check passed.')))
             + [cost_state()])
    s.append([enqueue()] + chained(prompt('Second run.'), asst('m2', text_block('Now checking the iguana.'))))
    copier.reconcile()
    index_once()
    assert search('gecko') and search('iguana') == []

    s.append([cost_state()])
    copier.reconcile()
    index_once()
    assert search('iguana')


def test_req04_a_killed_run_is_indexed_when_the_session_goes_quiet(indexer, roots, copier, clock):
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue()] + chained(prompt('Run.'), asst('m1', text_block('The pangolin job was killed.'))))
    copier.reconcile()
    index_once()
    assert search('pangolin') == []
    clock.advance(minutes=36)
    copier.sweep_quiet()
    index_once()
    assert search('pangolin')


def test_req10_a_subagent_whose_meta_names_no_tool_call_is_a_recorded_failure(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue()] + chained(prompt('Go.'), asst('m1', text_block('Delegating.'))) + [cost_state()])
    sub = s.sidecar('subagents', 'agent-b2.jsonl')
    s.append(chained(prompt('sub'), asst('s1', text_block('The dugong was found.'))), path=sub)
    s.write('subagents/agent-b2.meta.json', b'{"agentType": "general-purpose"}')
    copier.reconcile()
    index_once()
    failure = IndexFailure.objects.get()
    assert failure.source_key.endswith('agent-b2.jsonl') and 'toolUseId' in failure.reason
    assert search('dugong') == []
    assert index_status()['incomplete']


def test_req01_a_notes_units_are_added_replaced_and_removed_with_the_note(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue()])
    note = s.notes_dir() / 'deploys.md'
    note.write_bytes(b'# Deploys\n\nThe heron deploy needs approval.\n')
    copier.reconcile()
    index_once()
    first = search('heron')
    assert first and first[0].reference['path'].endswith('memory/deploys.md')
    first_digest = first[0].reference['digest']

    note.write_bytes(b'# Deploys\n\nThe egret deploy runs itself.\n')
    copier.reconcile()
    index_once()
    assert search('heron') == []
    replaced = search('egret')
    assert replaced and replaced[0].reference['digest'] != first_digest

    note.unlink()
    copier.reconcile()
    index_once()
    assert search('egret') == []


def test_bookkeeping_lines_alone_produce_no_units(indexer, roots, copier):
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue('only bookkeeping'), cost_state(), line({'type': 'mode', 'mode': 'auto'})])
    copier.reconcile()
    index_once()
    assert units(source_class='session') == []


def test_req04_a_growing_session_is_reindexed_without_embedding_its_unchanged_turns_again(
        indexer, roots, copier, monkeypatch):
    """Row 31: an active session's archive copy grows with every record its
    running turn writes. Each poll re-reads it, but the turns already
    indexed are not embedded again: while the run is going nothing is
    written, and when it ends only the new turn is embedded."""
    from index import embedding
    harness, _ = roots
    s = Src(harness)
    s.append([enqueue()] + chained(prompt('First run.'), asst('m1', text_block('The gecko check passed.')))
             + [cost_state()])
    running = chained(prompt('Second run.'), asst('m2', text_block('Now checking the iguana.')))
    s.append([enqueue()] + running)
    copier.reconcile()
    index_once()
    key = next(u.source_key for u in search('gecko'))
    before = {u.text: (bytes(u.embedding), u.indexed_at) for u in units(source_key=key)}
    assert before

    embedded = []
    real = embedding.embed_units
    monkeypatch.setattr(embedding, 'embed_units', lambda texts: embedded.extend(texts) or real(texts))

    # The run goes on: its transcript grows, its last end record does not move.
    s.append(chained(asst('m3', text_block('Still checking the iguana.')), parent=running[-1]['uuid']))
    copier.reconcile()
    index_once()
    assert embedded == []
    assert {u.text: (bytes(u.embedding), u.indexed_at) for u in units(source_key=key)} == before

    # The run ends: its turn is embedded, the first run's turn is not again.
    s.append([cost_state()])
    copier.reconcile()
    index_once()
    after = units(source_key=key)
    new = [u.text for u in after if u.text not in before]
    assert new and search('iguana')
    assert sorted(embedded) == sorted(set(new))
    for unit in after:
        if unit.text in before:
            assert bytes(unit.embedding) == before[unit.text][0]


# --- BF-041: an append is cut, rendered, embedded and written alone -----------------

def _long_session(harness, runs=30):
    """A transcript of ``runs`` finished runs, each a prompt, a tool call,
    its result and an answer; and each run's records."""
    s = Src(harness)
    chain, last = [], None
    for i in range(runs):
        records = chained(prompt(f'Run {i}: read the heron gauge.'),
                          asst(f'm{i}', tool_use(f'toolu_{i}', 'Bash', {'command': f'gauge {i}'})),
                          _result(f'toolu_{i}', f'gauge {i} reads {i * 7}'),
                          asst(f'm{i}', text_block(f'Heron gauge {i} is fine.')), parent=last)
        last = records[-1]['uuid']
        chain.append(records)
        s.append([enqueue()] + records + [cost_state()])
    return s, chain


def _main_key(s):
    return next(u.source_key for u in units(source_class='session') if u.reference['file'].endswith(f'{s.id}.jsonl'))


def _new_run(s, *records):
    s.append([enqueue()] + list(records) + [cost_state()])


def test_bf041_an_append_cuts_and_writes_the_new_turn_only(indexer, roots, copier, session_writes):
    harness, _ = roots
    s, chain = _long_session(harness)
    copier.reconcile()
    index_once()
    key = _main_key(s)
    before = unit_rows(key)
    assert len(before) == 30
    lines_before = s.transcript.read_bytes().count(b'\n')

    session_writes.clear()
    _new_run(s, *chained(prompt('Run 30: read the ibis gauge.'), asst('m30', text_block('The ibis gauge is fine.')),
                         parent=chain[-1][-1]['uuid']))
    copier.reconcile()
    index_once()

    # turn_units read the lines after the last indexed line only, numbered on from it.
    [parsed] = [p for p in session_writes.parsed if p['data']]
    assert parsed['base_line'] == lines_before
    assert b'ibis gauge' in parsed['data'] and b'heron' not in parsed['data']
    assert session_writes.replaced == []
    [(appended_key, appended)] = session_writes.appended
    assert appended_key == key and [u['reference']['turn'] for u in appended] == ['m30']

    after = unit_rows(key)
    assert after[:30] == before
    assert after[30][1].startswith('User: Run 30: read the ibis gauge.')
    assert after[30][2]['lineStart'] == lines_before + 2  # the enqueue record is line lines_before + 1
    assert after == whole_parse_rows(s.id, key)


def _stamp(key):
    from index.models import IndexSource
    return IndexSource.objects.get(pk=key).stamp


def _set_stamp(key, stamp):
    from index.models import IndexSource
    IndexSource.objects.filter(pk=key).update(stamp=stamp)


def _a_new_root(s, chain, key, copier):
    _new_run(s, *chained(prompt('Run 30: a new root.'), asst('m30', text_block('The ibis gauge is fine.'))))


def _a_parent_before_the_last_record(s, chain, key, copier):
    _new_run(s, *chained(prompt('Run 30: a branch from run 3.'), asst('m30', text_block('The ibis gauge is fine.')),
                         parent=chain[3][0]['uuid']))


def _a_result_of_an_earlier_turns_tool_call(s, chain, key, copier):
    _new_run(s, *chained(asst('m30', text_block('The ibis gauge is fine.')),
                         _result('toolu_3', 'gauge 3 reads late'), parent=chain[-1][-1]['uuid']))


def _a_message_id_of_an_earlier_turn(s, chain, key, copier):
    _new_run(s, *chained(asst('m3', text_block('Heron gauge 3, a late word.')), parent=chain[-1][-1]['uuid']))


def _an_answer_to_a_prompt_before_the_end_record(s, chain, key, copier):
    waiting = prompt('Run 30: read the ibis gauge.')
    waiting['parentUuid'] = chain[-1][-1]['uuid']
    s.append([enqueue(), waiting, cost_state()])
    # Indexed now, with the prompt as the last record and no response to it yet.
    copier.reconcile()
    index_once()
    _new_run(s, *chained(asst('m30', text_block('The ibis gauge is fine.')), parent=waiting['uuid']))


def _another_prefix(s, chain, key, copier):
    _new_run(s, *chained(prompt('Run 30.'), asst('m30', text_block('ibis')), parent=chain[-1][-1]['uuid']))
    _set_stamp(key, {**_stamp(key), 'prefix': 'sha256:' + '0' * 64})


def _a_shorter_file(s, chain, key, copier):
    _new_run(s, *chained(prompt('Run 30.'), asst('m30', text_block('ibis')), parent=chain[-1][-1]['uuid']))
    _set_stamp(key, {**_stamp(key), 'offset': 10 ** 9})


def _an_old_stamp(s, chain, key, copier):
    _new_run(s, *chained(prompt('Run 30.'), asst('m30', text_block('ibis')), parent=chain[-1][-1]['uuid']))
    _set_stamp(key, {'units': _stamp(key)['units'], 'upto': _stamp(key)['line']})


@pytest.mark.parametrize('change', [
    _a_new_root, _a_parent_before_the_last_record, _a_result_of_an_earlier_turns_tool_call,
    _a_message_id_of_an_earlier_turn, _an_answer_to_a_prompt_before_the_end_record, _another_prefix,
    _a_shorter_file, _an_old_stamp,
])
def test_bf041_an_append_that_could_change_an_earlier_turn_is_parsed_whole(
        indexer, roots, copier, session_writes, change):
    harness, _ = roots
    s, chain = _long_session(harness)
    copier.reconcile()
    index_once()
    key = _main_key(s)
    change(s, chain, key, copier)
    copier.reconcile()
    session_writes.clear()
    index_once()

    assert any(p['base_line'] == 0 for p in session_writes.parsed)
    assert session_writes.appended == [] and [k for k, _ in session_writes.replaced] == [key]
    assert unit_rows(key) == whole_parse_rows(s.id, key)


def test_bf041_a_run_without_a_change_writes_nothing(indexer, roots, copier, session_writes):
    from index import follow
    from index.models import IndexSource
    harness, _ = roots
    s, chain = _long_session(harness, runs=5)
    copier.reconcile()
    index_once()
    _new_run(s, *chained(prompt('Run 5.'), asst('m5', text_block('ibis')), parent=chain[-1][-1]['uuid']))
    copier.reconcile()
    index_once()  # an append
    key = _main_key(s)
    indexed_at, rows = IndexSource.objects.get(pk=key).indexed_at, unit_rows(key)

    session_writes.clear()
    follow.index_session(s.id)
    assert session_writes.appended == [] and session_writes.replaced == []
    assert IndexSource.objects.get(pk=key).indexed_at == indexed_at and unit_rows(key) == rows
