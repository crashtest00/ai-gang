"""The query process: ``python -m semantics.query.worker``.

It holds an in-memory Oxigraph store with the served graphs alone, which
``served.Served`` copies into it, and answers one request at a time on its
standard input and output. It never opens the semantic store and imports
nothing of Django's: it can neither change the store nor reach Memory's
database (REQ-02), and it holds no statement that is not served.

Requests and replies are framed messages (``send``/``receive``): a JSON
header, and a payload of ``header['size']`` bytes.

``load``     drop the graphs ``header['drop']`` names, then load the
             payload, N-Quads, in one go. Replies with the quad count.
``query``    run ``header['text']`` over the union of the served graphs and
             reply with the result serialized in its declared format —
             the SPARQL 1.1 Query Results JSON Format for ``SELECT`` and
             ``ASK``, Turtle for ``CONSTRUCT`` and ``DESCRIBE`` (REQ-01) —
             or, past ``header['limit']`` rows or triples, with
             ``overflow`` and no result (REQ-06).

The time bound is the parent's: it ends this process when a reply is late.
"""

from __future__ import annotations

import json
import struct
import sys

HEADER = struct.Struct('>I')
XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string'
RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'
RDF_DIR_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#dirLangString'
SPARQL_JSON = 'application/sparql-results+json'
TURTLE = 'text/turtle'


def send(stream, header: dict, payload: bytes = b'') -> None:
    data = json.dumps({**header, 'size': len(payload)}).encode('utf-8')
    stream.write(HEADER.pack(len(data)) + data + payload)
    stream.flush()


def _exactly(stream, size: int) -> bytes:
    chunks, left = [], size
    while left:
        chunk = stream.read(left)
        if not chunk:
            raise EOFError('the stream ended')
        chunks.append(chunk)
        left -= len(chunk)
    return b''.join(chunks)


def receive(stream) -> tuple[dict, bytes]:
    (length,) = HEADER.unpack(_exactly(stream, HEADER.size))
    header = json.loads(_exactly(stream, length))
    return header, _exactly(stream, header.get('size', 0))


def term_json(term) -> dict:
    """One RDF term in the SPARQL 1.1 Query Results JSON Format (§3.2.2),
    with RDF 1.2's triple terms as SPARQL 1.2 writes them."""
    from pyoxigraph import BlankNode, Literal, NamedNode, Triple

    if isinstance(term, NamedNode):
        return {'type': 'uri', 'value': term.value}
    if isinstance(term, BlankNode):
        return {'type': 'bnode', 'value': term.value}
    if isinstance(term, Literal):
        out = {'type': 'literal', 'value': term.value}
        if term.language:
            out['xml:lang'] = term.language
        elif term.datatype.value not in (XSD_STRING, RDF_LANG_STRING, RDF_DIR_LANG_STRING):
            out['datatype'] = term.datatype.value
        return out
    if isinstance(term, Triple):
        return {'type': 'triple', 'value': {'subject': term_json(term.subject),
                                            'predicate': term_json(term.predicate),
                                            'object': term_json(term.object)}}
    raise TypeError(f'not an RDF term: {term!r}')


def answer(store, text: str, limit: int) -> tuple[dict, bytes]:
    """Run one query and serialize its result, or report that it passed
    ``limit`` rows or triples."""
    from pyoxigraph import QueryBoolean, QuerySolutions, RdfFormat, serialize

    result = store.query(text, use_default_graph_as_union=True)
    if isinstance(result, QueryBoolean):
        body = {'head': {}, 'boolean': bool(result)}
        return {'ok': True, 'form': 'ask', 'mediaType': SPARQL_JSON, 'count': 1}, json.dumps(body).encode()
    if isinstance(result, QuerySolutions):
        names = [v.value for v in result.variables]
        bindings = []
        for solution in result:
            if len(bindings) == limit:
                return {'ok': True, 'overflow': True, 'form': 'select', 'count': limit + 1}, b''
            row = {}
            for name in names:
                value = solution[name]
                if value is not None:
                    row[name] = term_json(value)
            bindings.append(row)
        body = {'head': {'vars': names}, 'results': {'bindings': bindings}}
        return ({'ok': True, 'form': 'select', 'mediaType': SPARQL_JSON, 'count': len(bindings)},
                json.dumps(body, ensure_ascii=False).encode('utf-8'))
    triples = []
    for triple in result:
        if len(triples) == limit:
            return {'ok': True, 'overflow': True, 'form': 'graph', 'count': limit + 1}, b''
        triples.append(triple)
    return ({'ok': True, 'form': 'graph', 'mediaType': TURTLE, 'count': len(triples)},
            serialize(triples, format=RdfFormat.TURTLE))


def main() -> None:
    from pyoxigraph import NamedNode, RdfFormat, Store

    store = Store()
    source, sink = sys.stdin.buffer, sys.stdout.buffer
    while True:
        try:
            header, payload = receive(source)
        except EOFError:
            return
        op = header.get('op')
        if op == 'load':
            for name in header.get('drop', ()):
                store.remove_graph(NamedNode(name))
            if payload:
                store.load(payload, format=RdfFormat.N_QUADS)
            send(sink, {'ok': True, 'quads': len(store)})
        elif op == 'query':
            try:
                reply, body = answer(store, header['text'], int(header['limit']))
            except SyntaxError as err:
                reply, body = {'ok': False, 'kind': 'syntax', 'message': str(err)}, b''
            except Exception as err:  # noqa: BLE001 - every failure is the caller's to report
                reply, body = {'ok': False, 'kind': 'error', 'message': f'{type(err).__name__}: {err}'}, b''
            send(sink, reply, body)
        else:
            send(sink, {'ok': False, 'kind': 'error', 'message': f'unknown operation {op!r}'})


if __name__ == '__main__':
    main()
