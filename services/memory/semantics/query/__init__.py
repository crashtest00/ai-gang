"""The Semantic Query Interface — strategy/v7.0/features/semantic-query-interface.md.

A read-only SPARQL 1.1 endpoint over the semantic layer, served by
``memory-semantics`` (``run_semantics``), the process that owns the store.

    sparql.py    reading a request's SPARQL text without running it: which
                 operation it is, and whether it names SERVICE or a dataset
    protocol.py  the SPARQL 1.1 Protocol: a request's operation, text and
                 parameters, or its refusal with a reason (REQ-01, REQ-02,
                 REQ-04, REQ-10)
    worker.py    the query process: an in-memory copy of the served
                 statements, which answers one query at a time and
                 serializes its result within the result-size bound
    served.py    the served dataset and the query process's lifecycle: the
                 copy kept in step with the store, the time bound enforced
                 by ending the process (REQ-02, REQ-06)
    endpoint.py  the HTTP server: the endpoint, the record and its read, and
                 the incompleteness signal on every response (REQ-03,
                 REQ-08)

The query record is ``semantics.models.SemanticQuery`` (REQ-03).

**What is served.** The corpus is the store's two statement families: the
named graphs ``urn:vertair:semantics:graph:*``, one per source reference,
justification or diagnostic, and their companion metadata graphs
``urn:vertair:semantics:meta:*`` (category, source references, rule and
premises). The driver's bookkeeping, ``urn:vertair:semantics:internal``, and
what derivers keep for resolvers, ``urn:vertair:semantics:stash:*``, are not
served. A query's default graph is the union of the served graphs, and
``GRAPH ?g`` ranges over them, so a statement's category and source
reference are reached through its graph (REQ-05).

**Why a separate process answers.** The store cannot be read through a
filter: Oxigraph evaluates a dataset given as a list of graphs one graph at
a time, which at Vertair's size (tens of thousands of graphs) costs a
quarter of a second per pattern. And a query cannot be cancelled once it
runs. So the served graphs are copied into a query process
(``python -m semantics.query.worker``) that holds nothing else, and a query
that reaches the time bound is ended by ending that process, which is then
started again from the store. The query process never opens the store, so
answering a query cannot change it (REQ-02).

Values recorded at build (the specification leaves each to the build):

    address      port 9300 on the ``vertair`` network, alias ``semantics``
                 (``http://semantics:9300/sparql``), beside memory-api's
                 ``memory``:9200 (build brief I-18). Not published on the host
    time bound   10 seconds per query (TIME_LIMIT_SECONDS), provisional
                 until gate G2 measures the documented queries at size
    result bound 10,000 rows of a SELECT, or triples of a CONSTRUCT or
                 DESCRIBE (RESULT_LIMIT), provisional until gate G2
    bound reached HTTP 422, a JSON body naming the bound and its limit, and
                 no partial result; the record keeps the response and the
                 bound (REQ-06)
    refusals     an update, by either protocol operation or as query text:
                 403. A query naming SERVICE: 403. A query or request naming
                 its own dataset (FROM, FROM NAMED, default-graph-uri,
                 named-graph-uri), or any parameter outside the protocol's:
                 400. Each with the reason in a JSON body
    signal       every response to a GET or POST to /sparql carries
                 ``Vertair-Incomplete: true`` or ``false``, and with ``true``
                 the reasons in ``Vertair-Incomplete-Reasons`` (REQ-08); the
                 405 and 501 below carry neither
    record       every GET or POST to /sparql leaves one ``SemanticQuery``
                 row, refusals included; its id is ``Vertair-Query-Record`` on
                 the response and ``GET /sparql/queries/<id>`` reads it back.
                 These leave no row and carry no record id: 405 to PUT,
                 DELETE or PATCH, 501 to any other method (HEAD, OPTIONS …),
                 503 when the row could not be written, whose result is
                 withheld, and a request whose Content-Length is not an
                 integer, which gets no response (the connection is closed)
"""

# The address (build brief I-18). The alias is docker-compose.yml's.
PORT = 9300

# REQ-06's bounds, provisional until gate G2.
TIME_LIMIT_SECONDS = 10.0
RESULT_LIMIT = 10_000
