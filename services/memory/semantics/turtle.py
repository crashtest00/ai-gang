"""Turtle read statement by statement, so every triple keeps its line.

RDF parsers do not keep a triple's line (build brief I-17), and the loader's
refusal names "the file and the line" (Ontology Profile REQ-01). So a
profile file is first cut into its top-level statements by a small lexer
that knows Turtle's strings, IRIs, comments and brackets, and each statement
is parsed on its own, padded so the parser's own line numbers are the
file's. A labelled blank node (``_:x``) is rewritten to a placeholder IRI
before parsing and back to one blank node per file afterwards, so it stays
one node across statements, as the whole-file parse would keep it.

The parser is Oxigraph's (``pyoxigraph.parse``). Nothing here resolves or
fetches an IRI.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from pyoxigraph import BlankNode, NamedNode, RdfFormat, Triple, parse

_BNODE_PLACEHOLDER = 'urn:vertair:semantics:profile-bnode:'
_LABEL = re.compile(r'_:([A-Za-z0-9_](?:[A-Za-z0-9_\-.]*[A-Za-z0-9_\-])?)')
_DIRECTIVE = re.compile(r'(@prefix|@base|PREFIX|BASE)\b', re.IGNORECASE)


class TurtleError(Exception):
    def __init__(self, line: int, reason: str):
        super().__init__(f'line {line}: {reason}')
        self.line = line
        self.reason = reason


@dataclass(frozen=True)
class Statement:
    """One top-level statement: its text, the lines it spans, and the
    triples it parsed to."""
    text: str
    start_line: int
    end_line: int
    triples: tuple[Triple, ...]

    def line_of(self, *tokens: str) -> int:
        """The first line of this statement holding any of ``tokens``, or
        the statement's first line."""
        for offset, line in enumerate(self.text.split('\n')):
            if any(token and token in line for token in tokens):
                return self.start_line + offset
        return self.start_line


@dataclass
class _Chunk:
    text: str
    start_line: int
    end_line: int
    directive: bool


def _split(source: str) -> list[_Chunk]:
    chunks: list[_Chunk] = []
    i, n, line = 0, len(source), 1
    start, start_line, depth = None, None, 0
    sparql_directive = False

    def close(end: int, end_line: int):
        nonlocal start, start_line, depth, sparql_directive
        text = source[start:end]
        chunks.append(_Chunk(text, start_line, end_line, bool(_DIRECTIVE.match(text))))
        start, start_line, depth, sparql_directive = None, None, 0, False

    while i < n:
        c = source[i]
        if c == '\n':
            line += 1
            i += 1
            continue
        if c in ' \t\r':
            i += 1
            continue
        if c == '#':
            while i < n and source[i] != '\n':
                i += 1
            continue
        if start is None:
            start, start_line = i, line
            word = re.match(r'[A-Za-z]+', source[i:i + 6])
            sparql_directive = bool(word) and word.group(0).upper() in ('PREFIX', 'BASE')
        if c == '<' and i + 1 < n and source[i + 1] != '<':
            end = source.find('>', i + 1)
            if end < 0 or '\n' in source[i:end]:
                raise TurtleError(line, 'an IRI is not closed with ">" on its line')
            i = end + 1
            if sparql_directive:
                close(i, line)
            continue
        if c in '"\'':
            quote = source[i:i + 3] if source[i:i + 3] in ('"""', "'''") else c
            opened_at = line
            j = i + len(quote)
            while True:
                if j >= n:
                    raise TurtleError(opened_at, 'a string is not closed')
                if source[j] == '\\':
                    j += 2
                    continue
                if source[j] == '\n':
                    if len(quote) == 1:
                        raise TurtleError(opened_at, 'a newline inside a single-quoted string')
                    line += 1
                if source.startswith(quote, j):
                    j += len(quote)
                    break
                j += 1
            i = j
            continue
        if c in '[(':
            depth += 1
        elif c in '])':
            depth -= 1
            if depth < 0:
                raise TurtleError(line, f'"{c}" closes nothing')
        elif c == '.' and depth == 0 and (i + 1 >= n or source[i + 1] in ' \t\r\n#'):
            close(i + 1, line)
        i += 1
    if start is not None:
        if source[start:].strip():
            raise TurtleError(start_line, 'the last statement does not end with "."')
    return chunks


def read(source: str, file_key: str) -> list[Statement]:
    """Every top-level statement of ``source`` with its triples. Raises
    ``TurtleError`` naming the line of the first syntax error."""
    statements: list[Statement] = []
    directives: list[str] = []
    bnodes: dict[str, BlankNode] = {}
    placeholder = f'{_BNODE_PLACEHOLDER}{file_key}:'

    def unplace(term):
        if isinstance(term, NamedNode) and term.value.startswith(placeholder):
            return bnodes.setdefault(term.value, BlankNode())
        return term

    for chunk in _split(source):
        if chunk.directive:
            directives.append(' '.join(chunk.text.split()))
        header = ' '.join(directives[:-1] if chunk.directive else directives)
        body = _LABEL.sub(lambda m: f'<{placeholder}{m.group(1)}>', chunk.text)
        padded = (header + '\n' * (chunk.start_line - 1) + body) if chunk.start_line > 1 else (header + ' ' + body)
        try:
            triples = tuple(Triple(unplace(t.subject), t.predicate, unplace(t.object))
                            for t in parse(padded, format=RdfFormat.TURTLE))
        except SyntaxError as err:
            raise TurtleError(_error_line(err, chunk.start_line), _error_reason(err)) from None
        statements.append(Statement(chunk.text, chunk.start_line, chunk.end_line, triples))
    return statements


def _error_line(err: SyntaxError, fallback: int) -> int:
    return err.lineno if isinstance(err.lineno, int) and err.lineno >= fallback else fallback


def _error_reason(err: SyntaxError) -> str:
    message = err.msg or str(err)
    return re.sub(r'^Parser error at line \d+ (?:column \d+|between columns \d+ and \d+): ', '', message)
