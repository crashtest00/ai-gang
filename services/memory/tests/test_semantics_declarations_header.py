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
    assert declared.fields['Other'].value == '`X`'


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


def test_only_a_level_one_heading_is_a_title_and_a_closing_run_of_hashes_is_not_part_of_it():
    assert header.read('## Second level\n').heading is None
    assert header.read('Intro\n\n# Title #\n').heading == header.Declared('Title', 3)


def test_an_escaped_pipe_stays_in_its_cell():
    declared = header.read('| Document ID | A\\|B |\n')
    assert declared.fields['Document ID'].value == 'A|B'
