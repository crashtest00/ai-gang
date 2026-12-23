"""The semantic layer's database tables. First, the Semantic Query
Interface's query record (strategy/v7.0/features/semantic-query-interface.md
REQ-03); below it, the record graph's follow state and the assertion record.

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
from django.utils import timezone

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


# --- The assertion record (strategy/v7.1/features/assertions.md) ---------------
#
# Memory's one authoritative record that a person writes (REQ-01). The store's
# assertion statements are derived from it (``semantics.assertions``), and a
# rebuild of the store reads it, never writes it (REQ-11). Nothing in Memory
# deletes a row of these tables, and no route offers a delete: every foreign
# key is PROTECT, so a delete of an assertion that has evidence, entities,
# history or calls is refused by Django before it reaches the database.
#
# Only the routes ``semantics.assertions.routes`` serves write it, each behind
# the relay secret Core holds (REQ-14), and each call is kept with its actor in
# ``AssertionCall`` (REQ-12).

ASSERTION_STATES = ('open', 'promoted', 'rejected')
ASSERTION_ORIGINS = ('entered', 'proposed')
EVIDENCE_KINDS = ('library', 'record')
CALL_OPERATIONS = ('enter', 'propose', 'promote', 'reject')


class Assertion(models.Model):
    # The IRI is urn:vertair:assertion:<id>.
    text = models.TextField()
    # ``entered``, with the person Core named; ``proposed``, with the proposal
    # run that produced it (Assertions REQ-04; the run record is the proposal
    # feature's, so it is held here by its identifier).
    origin = models.CharField(max_length=16)
    entered_by = models.CharField(max_length=150, null=True, blank=True)
    proposal_run = models.CharField(max_length=64, null=True, blank=True)
    state = models.CharField(max_length=16, default='open')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'semantics_assertion'
        constraints = [
            models.CheckConstraint(check=~models.Q(text=''), name='semantics_assertion_text_not_empty'),
            models.CheckConstraint(check=models.Q(state__in=ASSERTION_STATES), name='semantics_assertion_state_valid'),
            models.CheckConstraint(
                check=(models.Q(origin='entered', entered_by__isnull=False, proposal_run__isnull=True)
                       & ~models.Q(entered_by=''))
                | (models.Q(origin='proposed', proposal_run__isnull=False, entered_by__isnull=True)
                   & ~models.Q(proposal_run='')),
                name='semantics_assertion_origin_valid'),
        ]


class AssertionEntity(models.Model):
    """An entity the assertion is about: an IRI the semantic layer held when
    the assertion was recorded (REQ-03)."""
    assertion = models.ForeignKey(Assertion, on_delete=models.PROTECT, related_name='entities')
    position = models.PositiveSmallIntegerField()
    iri = models.TextField()

    class Meta:
        db_table = 'semantics_assertion_entity'
        constraints = [
            models.UniqueConstraint(fields=['assertion', 'position'], name='semantics_assertion_entity_position'),
            models.UniqueConstraint(fields=['assertion', 'iri'], name='semantics_assertion_entity_once'),
        ]


class AssertionEvidence(models.Model):
    """One evidence reference (REQ-02): a library file's line range at the
    extraction's stamp, or a record's field, with the digest of its text when
    the assertion was recorded and, once promoted, as it stood at promotion
    (REQ-07)."""
    assertion = models.ForeignKey(Assertion, on_delete=models.PROTECT, related_name='evidence')
    position = models.PositiveSmallIntegerField()
    kind = models.CharField(max_length=8)
    # A library file: the artifact's canonical id, the extraction's stamp and
    # the line range.
    artifact_id = models.CharField(max_length=64, null=True, blank=True)
    source_updated_at = models.DateTimeField(null=True, blank=True)
    source_sha256 = models.CharField(max_length=64, null=True, blank=True)
    line_start = models.PositiveIntegerField(null=True, blank=True)
    line_end = models.PositiveIntegerField(null=True, blank=True)
    # A record: its owner, class, identifier and field.
    owner = models.CharField(max_length=16, null=True, blank=True)
    record_class = models.CharField(max_length=32, null=True, blank=True)
    record_id = models.CharField(max_length=255, null=True, blank=True)
    record_field = models.TextField(null=True, blank=True)
    digest = models.CharField(max_length=64)
    # As the location stood at promotion: the digest recomputed then, and,
    # for a library file, the extraction it was taken from.
    promoted_digest = models.CharField(max_length=64, null=True, blank=True)
    promoted_source_updated_at = models.DateTimeField(null=True, blank=True)
    promoted_source_sha256 = models.CharField(max_length=64, null=True, blank=True)

    class Meta:
        db_table = 'semantics_assertion_evidence'
        constraints = [
            models.UniqueConstraint(fields=['assertion', 'position'], name='semantics_assertion_evidence_position'),
            models.CheckConstraint(
                check=(models.Q(kind='library', artifact_id__isnull=False, source_updated_at__isnull=False,
                                line_start__isnull=False, line_start__gte=1, line_end__isnull=False,
                                owner__isnull=True)
                       & models.Q(line_end__gte=models.F('line_start')))
                | models.Q(kind='record', owner__in=('core', 'memory'), record_class__isnull=False,
                           record_id__isnull=False, record_field__isnull=False, artifact_id__isnull=True),
                name='semantics_assertion_evidence_form_valid'),
        ]


class AssertionHistory(models.Model):
    """One change of state: its actor, its time, the state it left and the
    state it entered, and a rejection's reason (REQ-01, REQ-07)."""
    assertion = models.ForeignKey(Assertion, on_delete=models.PROTECT, related_name='history')
    at = models.DateTimeField(auto_now_add=True)
    actor = models.CharField(max_length=150)
    from_state = models.CharField(max_length=16)
    to_state = models.CharField(max_length=16)
    reason = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'semantics_assertion_history'
        constraints = [
            models.CheckConstraint(check=~models.Q(actor=''), name='semantics_assertion_history_actor'),
            models.CheckConstraint(
                check=models.Q(from_state='open', to_state__in=('promoted', 'rejected')),
                name='semantics_assertion_history_change_valid'),
        ]


class AssertionCall(models.Model):
    """Every entry, proposal, promotion and rejection call Core relayed, and
    its result, refusals included (REQ-12). A call refused ``relay-required``
    is not one (REQ-14) and leaves no row."""
    created_at = models.DateTimeField(auto_now_add=True)
    operation = models.CharField(max_length=8)
    actor = models.CharField(max_length=150)
    assertion = models.ForeignKey(Assertion, on_delete=models.PROTECT, null=True, blank=True, related_name='calls')
    request = models.JSONField(null=True, blank=True)
    status = models.PositiveSmallIntegerField()
    response = models.JSONField()
    refusal = models.CharField(max_length=32, null=True, blank=True)

    class Meta:
        db_table = 'semantics_assertion_call'
        constraints = [
            models.CheckConstraint(check=models.Q(operation__in=CALL_OPERATIONS),
                                   name='semantics_assertion_call_operation_valid'),
            models.CheckConstraint(check=~models.Q(actor=''), name='semantics_assertion_call_actor'),
        ]


# --- The proposal run record (assertions.md REQ-06) --------------------------------
#
# Every proposal request Core relays leaves one row, whether it ran, was
# refused or failed. It is Memory's record, never served as statements, and
# is read back by its identifier (``GET /proposals/<id>``). A proposed
# assertion holds its run's identifier in ``Assertion.proposal_run``. Nothing
# deletes a row; the routes offer no write but the proposal call.

PROPOSAL_RUN_STATUSES = ('ran', 'refused', 'failed')


class ProposalRun(models.Model):
    # A UUID, as text: the identifier the call returns and an assertion's
    # ``proposal_run`` names.
    id = models.CharField(max_length=36, primary_key=True)
    # When the request arrived, not when its row was written: a run that
    # takes half an hour is recorded at its start.
    created_at = models.DateTimeField(default=timezone.now)
    requester = models.CharField(max_length=150)
    status = models.CharField(max_length=8)
    # ``refused``: the refusal's code and message (``invalid-request``,
    # ``invalid-source``, ``source-unavailable``, ``proposal-unavailable``).
    # ``failed``: ``proposal-failed`` and what went wrong.
    refusal = models.CharField(max_length=32, null=True, blank=True)
    message = models.TextField(null=True, blank=True)
    # The sources as resolved, each with its extraction stamp or record
    # identifier; as named in the request when they could not be resolved.
    sources = models.JSONField()
    # The model's identity and version, as memory-proposer reported them:
    # {"model", "runtime", "decoding"}; null when no model was asked.
    model = models.JSONField(null=True, blank=True)
    raw_output = models.TextField(null=True, blank=True)
    # [{"candidate", "assertion": <id>}] and [{"candidate", "reason", "detail"}].
    kept = models.JSONField(default=list)
    dropped = models.JSONField(default=list)

    class Meta:
        db_table = 'semantics_proposal_run'
        indexes = [models.Index(fields=['created_at'], name='semantics_proposal_run_time')]
        constraints = [
            models.CheckConstraint(check=models.Q(status__in=PROPOSAL_RUN_STATUSES),
                                   name='semantics_proposal_run_status_valid'),
            models.CheckConstraint(check=~models.Q(requester=''), name='semantics_proposal_run_requester'),
            # A run that ran has no refusal; a refused or failed one names it.
            models.CheckConstraint(
                check=(models.Q(status='ran', refusal__isnull=True))
                | (models.Q(status__in=('refused', 'failed'), refusal__isnull=False)),
                name='semantics_proposal_run_refusal_valid'),
        ]
