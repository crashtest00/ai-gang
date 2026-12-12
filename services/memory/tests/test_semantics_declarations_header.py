"""Reading a document's header declarations from extracted text (Document
Declarations REQ-02): the header table, the first level-one heading, and
nothing defaulted."""

from semantics.declarations import header


def test_the_header_table_and_the_first_heading_are_read_with_their_lines():
    text = '# Feature X\n\n| Field | Value |\n| --- | --- |\n| Document ID | FEATURE-X |\n| Target version | 7.0 |\n'
    declared = header.read(text)
    assert declared.heading == header.Declared('Feature X', 1)
    assert declared.fields['Document ID'] == header.Declared('FEATURE-X', 5)
    assert declared.fields['Target version'] == header.Declared('7.0', 6)


def test_a_field_the_document_does_not_declare_is_absent():
    declared = header.read('# T\n\n| Field | Value |\n| --- | --- |\n| Document ID | ONLY-ID |\n')
    assert set(declared.fields) == {'Field', 'Document ID'}
    assert 'Target version' not in declared.fields


def test_an_empty_value_is_not_a_declaration():
    declared = header.read('| Field | Value |\n| --- | --- |\n| Document ID |   |\n| Target version | 7.0 |\n')
    assert 'Document ID' not in declared.fields
    assert declared.fields['Target version'].value == '7.0'


def test_only_the_first_table_is_the_header_and_the_first_row_of_a_field_holds():
    text = ('| Field | Value |\n| --- | --- |\n| Document ID | A |\n| Document ID | B |\n\n'
            'Later:\n\n| Field | Value |\n| --- | --- |\n| Target version | 9.9 |\n')
    declared = header.read(text)
    assert declared.fields['Document ID'] == header.Declared('A', 3)
    assert 'Target version' not in declared.fields


def test_a_fenced_example_declares_nothing():
    text = '```\n# Not the title\n| Field | Value |\n| Document ID | FAKE |\n```\n# Real\n| Field | Value |\n| Document ID | REAL |\n'
    declared = header.read(text)
    assert declared.heading == header.Declared('Real', 6)
    assert declared.fields['Document ID'] == header.Declared('REAL', 8)


def test_one_enclosing_code_span_is_removed_from_a_value_and_emphasis_is_not():
    declared = header.read('| Document ID | `ID-1` |\n| Target version | **7.0** |\n| Other | ``X`` |\n')
    assert declared.fields['Document ID'].value == 'ID-1'
    assert declared.fields['Target version'].value == '**7.0**'
    assert declared.fields['Other'].value == 'X'


def test_a_code_span_of_any_backtick_length_yields_its_content_as_commonmark_reads_it():
    declared = header.read(
        '| Path | `a.py` |\n'
        '| Double | ``a`b`` |\n'          # a single backtick inside a double-backtick span
        '| Triple | ```x``y``` |\n'
        '| Padded | `` `tick` `` |\n'      # one space each side removed: content is `tick`
        '| Inner spaces | `  two  ` |\n'   # only one space each side is removed
        '| Spaces | `   ` |\n'            # all spaces: a blank value, so the field is absent
        '| One space | ` ` |\n')
    assert declared.fields['Path'].value == 'a.py'
    assert declared.fields['Double'].value == 'a`b'
    assert declared.fields['Triple'].value == 'x``y'
    assert declared.fields['Padded'].value == '`tick`'
    assert declared.fields['Inner spaces'].value == ' two '
    assert 'Spaces' not in declared.fields
    assert 'One space' not in declared.fields


def test_a_cell_that_starts_and_ends_with_backticks_but_is_not_one_span_is_unchanged():
    declared = header.read(
        '| Two spans | `a.py` and `b.py` |\n'
        '| Mismatched | ``a.py` |\n'
        '| Span then text | `` `` `` |\n'  # a span of one space, then `` as text
        '| Only ticks | ```` |\n')
    assert declared.fields['Two spans'].value == '`a.py` and `b.py`'
    assert declared.fields['Mismatched'].value == '``a.py`'
    assert declared.fields['Span then text'].value == '`` `` ``'
    assert declared.fields['Only ticks'].value == '````'


def test_a_name_cell_is_compared_trimmed_and_not_unwrapped():
    declared = header.read('|  Document ID  | A |\n| `Target version` | 7.0 |\n')
    assert declared.fields['Document ID'].value == 'A'
    assert 'Target version' not in declared.fields
    assert '`Target version`' in declared.fields


def test_a_table_after_the_first_level_two_heading_yields_no_fields():
    text = '# T\n\n## Scope\n\n| Field | Value |\n| --- | --- |\n| Document ID | A |\n'
    declared = header.read(text)
    assert declared.fields == {}
    assert declared.heading == header.Declared('T', 1)
    fenced = header.read('```\n## not a heading\n```\n| Document ID | A |\n')
    assert fenced.fields['Document ID'].value == 'A'


def test_an_empty_level_two_heading_ends_the_header_region():
    for heading in ('##', '##   ', '## ##', '  ##\r'):
        text = f'# T\n\n{heading}\n\n| Field | Value |\n| --- | --- |\n| Document ID | A |\n'
        assert header.read(text).fields == {}, heading
    # Not level two: a level-three heading, or ## run into text.
    for line in ('###', '##text'):
        text = f'{line}\n| Document ID | A |\n'
        assert header.read(text).fields['Document ID'].value == 'A', line


def test_only_a_level_one_heading_is_a_title_and_a_closing_run_of_hashes_is_not_part_of_it():
    assert header.read('## Second level\n').heading is None
    assert header.read('Intro\n\n# Title #\n').heading == header.Declared('Title', 3)


def test_an_escaped_pipe_stays_in_its_cell():
    declared = header.read('| Document ID | A\\|B |\n')
    assert declared.fields['Document ID'].value == 'A|B'
