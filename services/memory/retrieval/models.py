"""The query log (Knowledge Retrieval REQ-03) and the memory credentials
(Agent Memory Query REQ-03).

Every retrieval leaves one row: the question, the scope declaration the
request made (or none), the passages returned with the scope each carried,
and whether the index reported possible incompleteness. The row holds the
result exactly as it was returned, so what an agent was told is recoverable
after the fact (PRD §7.7). It also names the caller and keeps the exact text
that was sent (Agent Memory Query REQ-11).

The log is not corpus content (REQ-02). It is a table of Memory's own that
the indexer never reads: ``index`` builds units only from the seven source
classes and the platform corpus, and ``QueryLog`` is none of them. Retrieval
reads ``index_unit`` alone, so a log entry cannot be returned as a passage.
"""

import uuid

from django.db import models
from django.utils import timezone

# The ``caller_kind`` of a request that named no caller.
CALLER_NONE = 'none'


class QueryLog(models.Model):
    created_at = models.DateTimeField(auto_now_add=True)
    question = models.TextField()
    # What the request declared: 'project', 'platform', or null for none.
    scope_declared = models.CharField(max_length=16, null=True, blank=True)
    # The scopes actually searched.
    scopes_searched = models.JSONField()
    # limit, session weight and cap as applied.
    parameters = models.JSONField()
    # The whole response body, as returned. A JSON column does not keep key
    # order, so the exact text is in ``response_text``.
    response = models.JSONField()
    response_text = models.TextField(null=True)
    # REQ-03: whether the index reported possible incompleteness.
    index_incomplete = models.BooleanField()
    # Who asked (Agent Memory Query REQ-11): the caller's kind, or 'none'; the
    # person's actor, or the agent id from the credential; and the session and
    # work item the caller stated. All null, as ``response_text`` is, in a row
    # written before these columns existed.
    caller_kind = models.CharField(max_length=16, null=True)
    caller_identity = models.TextField(null=True)
    caller_session_id = models.TextField(null=True)
    caller_work_item_id = models.TextField(null=True)

    class Meta:
        db_table = 'retrieval_query_log'
        constraints = [
            models.CheckConstraint(
                check=models.Q(scope_declared__isnull=True) | models.Q(scope_declared__in=('project', 'platform')),
                name='retrieval_query_log_scope_valid'),
        ]


class MemoryCredential(models.Model):
    """One agent's credential for its mid-task queries (Agent Memory Query
    REQ-03; ``retrieval.credentials``).

    Only the SHA-256 of the token is kept: ``ck_memory_credential_token_hash``
    makes the database refuse any ``token_hash`` that is not 64 lowercase hex
    digits, so a token itself cannot be stored here."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # An id an installed module offers, checked when issued and at every use.
    agent_id = models.TextField()
    token_hash = models.TextField(unique=True)
    issued_at = models.DateTimeField(default=timezone.now)
    revoked_at = models.DateTimeField(null=True)

    class Meta:
        db_table = 'memory_credential'
        constraints = [
            models.CheckConstraint(check=models.Q(token_hash__regex=r'^[0-9a-f]{64}$'),
                                   name='ck_memory_credential_token_hash'),
        ]
