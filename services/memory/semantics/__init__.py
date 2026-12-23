"""The semantic layer's store and its derivation —
strategy/v7.0/features/ontology-profile.md.

    profile/        Vertair's ontology profile, built-in data: the ontology
                    (RDF/RDFS and OWL 2 RL without equality, with its Dublin
                    Core and SKOS mappings), the standard terms it uses, its
                    recognition declarations and its SHACL shapes (REQ-03,
                    REQ-10)
    recognition.py  the recognition vocabulary (REQ-02)
    turtle.py       Turtle read statement by statement, keeping lines (REQ-01)
    profile.py      the loader: the profile whole, or refused with file, line
                    and reason (REQ-01, REQ-10)
    inference.py    OWL 2 RL materialization without equality, keeping every
                    justification (REQ-09)
    shacl.py        SHACL validation into diagnostics (REQ-05)
    derivation.py   what derivation produces, the sources it follows (V6's
                    extraction records first) and the registry of document
                    derivers and resolvers later features add (REQ-06, REQ-07)
    driver.py       the store's one writer: derivation steps, the rebuild,
                    the profile digest and the lag (REQ-05 – REQ-09)
    declarations/   Document Declarations: Core's metadata and the header
    specifications/ Specification Semantics: entities, citations, paths
    query/          the Semantic Query Interface: the read-only SPARQL endpoint
    queries/        the named questions, as SPARQL files
    models.py       the query record, the layer's one database table
    migrations/     that table's migrations
    vocabulary.py   the IRIs the layer's code writes and reads
    apps.py         the Django app; fills the production registry at start
    management/     the run_semantics and rebuild_semantics commands

``manage.py run_semantics`` (the ``memory-semantics`` container) runs it;
``rebuild_semantics`` drops and rebuilds the store with that container
stopped.

Values recorded at build (the specification leaves each to the build):

    store            Oxigraph (pyoxigraph 0.5.14): an embedded RDF store
                     with SPARQL 1.1 and named graphs, on RocksDB, on the
                     memory-semantics volume. One process opens it
                     read-write; memory-semantics both derives and (with
                     the Semantic Query Interface) serves
    inference        Memory's own OWL 2 RL rules (inference.py) rather than
                     a library's: the equality rules are not there to switch
                     off, and every justification is kept with its premises
                     (build brief I-35), which owlrl does not record
    SHACL            pySHACL 0.40.2 on rdflib 7.6.0, with no inference and
                     no imports of its own
    namespaces       aig: urn:vertair:ontology:  rec: urn:vertair:recognition:
                     store names: urn:vertair:semantics:  documents:
                     urn:vertair:artifact:<canonical id>. URNs, so nothing
                     suggests a place to fetch a vocabulary from (REQ-10)
    statements       one named graph per source reference
                     (urn:vertair:semantics:graph:*), its metadata — category,
                     source references, and an inferred statement's rule and
                     premises — in a companion urn:vertair:semantics:meta:*
                     graph. Only those two families are corpus content
    diagnostic level a SHACL severity: sh:Violation (an error), sh:Warning,
                     sh:Info. A SHACL diagnostic's is its result's
                     sh:resultSeverity (I-109); an OWL 2 RL inconsistency is
                     sh:Violation, recorded and never acted on
    follow interval  5 seconds (MEMORY_SEMANTICS_FOLLOW_SECONDS): how often
                     the extraction record is compared with what was derived
    step size        at most 100 inputs per derivation step (STEP_KEYS), so
                     a long catch-up is written in bounded transactions; a
                     rebuild is one bulk load, its stamps and profile digest
                     written last
    freshness bound  declared provisionally as 60 seconds from an extraction
                     record becoming current to its statements being
                     queryable: the follow interval plus one derivation
                     step. To be measured on a deployment at gate G2 and
                     recorded in REQ-07
    cost at size     tests/semantics_bench.py, on a 4-vCPU host, at Vertair's
                     size (591 documents, 3,006 entities, 5,693 relations;
                     324,701 quads, 77 MB on disk): a full rebuild in 25 s,
                     one document's derivation step with inference in 6.4 s
                     median (8.6 s max of five), each documented query's
                     shape in under 6 ms, and a peak resident memory of
                     578 MB for the whole test process (98 MB before
                     derivation). Each step re-resolves, re-infers and
                     re-validates the whole store, so its time grows with
                     the store, not with the document
"""
