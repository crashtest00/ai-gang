"""The semantic layer's one database table: the Semantic Query Interface's
query record (strategy/v7.0/features/semantic-query-interface.md REQ-03).

Every GET or POST to /sparql leaves one row: its SPARQL text, the response
in full exactly as it was returned, whether that response reported possible
incompleteness (REQ-08), and the bound it reached (REQ-06) or the reason it
was refused (REQ-02, REQ-04, REQ-10). ``GET /sparql/queries/<id>`` reads it
back, as memory-api's ``/retrieve/queries/<id>`` reads V6's retrieval log.
PUT, DELETE and PATCH (405) and other methods (501) leave no row, and when
the row cannot be written the response is a 503 with no record id and the
result withheld (semantics/query/endpoint.py).

The record is not corpus content. It is a table in Memory's database, which
derivation never reads: the derived store's inputs are the extraction
records, Core's metadata and the profile (Ontology Profile REQ-06). So no
SPARQL query can return it as a statement.
"""

from django.db import models

OPERATIONS = ('query', 'update')
BOUNDS = ('time', 'result-size')


class SemanticQuery(models.Model):
    created_at = models.DateTimeField(auto_now_add=True)
    # The SPARQL 1.1 Protocol operation the request used, or null when the
    # request was refused before it named one (an unsupported content type).
    operation = models.CharField(max_length=8, null=True, blank=True)
    # The SPARQL text as sent; empty when the request carried none.
    text = models.TextField()
    # The response exactly as returned: its HTTP status, media type and body.
    status = models.PositiveSmallIntegerField()
    media_type = models.CharField(max_length=64)
    response = models.TextField()
    # REQ-08: whether the response reported possible incompleteness, and why.
    incomplete = models.BooleanField()
    incomplete_reasons = models.JSONField(default=list)
    # REQ-06: the bound reached, if one was; the response then holds no result.
    bound = models.CharField(max_length=16, null=True, blank=True)
    # Why the request was refused, if it was.
    refusal = models.TextField(null=True, blank=True)
    # Rows (SELECT) or triples (CONSTRUCT, DESCRIBE) returned; 1 for ASK.
    result_count = models.PositiveIntegerField(null=True, blank=True)
    elapsed_ms = models.PositiveIntegerField()

    class Meta:
        db_table = 'semantics_query_record'
        constraints = [
            models.CheckConstraint(
                check=models.Q(operation__isnull=True) | models.Q(operation__in=OPERATIONS),
                name='semantics_query_record_operation_valid'),
            models.CheckConstraint(
                check=models.Q(bound__isnull=True) | models.Q(bound__in=BOUNDS),
                name='semantics_query_record_bound_valid'),
        ]


# --- The record graph's follow state (strategy/v7.1/features/record-graph.md) --
#
# ``semantics.records`` follows its owners' changed-since reads (REQ-09). It
# keeps where each read had got to (``RecordCursor``) and what the owners
# last returned, trimmed to the fields derivation reads (``RecordMirror``), so
# that after any downtime it reads on from its cursor rather than from the
# start, and the derivation driver can compare each record's stamp with what
# it derived. Neither is a record's authority: the owner is, and a rebuild
# (``rebuild_semantics``) empties both and reads every class in full.

class RecordCursor(models.Model):
    name = models.CharField(max_length=64, primary_key=True)
    cursor = models.TextField(blank=True, default='')
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'semantics_record_cursor'


class RecordMirror(models.Model):
    kind = models.CharField(max_length=32)
    key = models.CharField(max_length=255)
    stamp = models.CharField(max_length=64)
    payload = models.JSONField()

    class Meta:
        db_table = 'semantics_record_mirror'
        constraints = [
            models.UniqueConstraint(fields=['kind', 'key'], name='semantics_record_mirror_kind_key_unique'),
        ]
