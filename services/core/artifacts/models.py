"""
The artifact record — artifact-ingress.md REQ-01.

Identity, plus the document metadata (v7.0 Document Declarations REQ-04,
REQ-05, REQ-08): a type from ``DocumentType``, a status and its history, the
latest-commit field, and supersession links. Nothing is derived from the
file's content (PRD §8, "custody without interpretation"); every metadata
field is set through ``apply_metadata``, by a person, an agent or Core
itself, as the caller's class allows (Definition Work Tracking REQ-10).

Tables live in the same Postgres instance as canonical work items so the
work-item side's "does this artifact id resolve" check is a local read
(spec §4), but they are this app's own tables — ``artifact`` and
``artifact_access_log``, not ``work_item_*``.
"""

from __future__ import annotations

import uuid

from django.contrib.postgres.fields import ArrayField
from django.db import models, transaction
from django.db.models import Q
from django.utils import timezone

from . import storage


# REQ-08: the only specification types. The CheckConstraint below
# (ck_document_type_specification_fixed) makes the database refuse any row
# whose flag disagrees with this list, so no row gains or loses the flag.
PRD_TYPE = 'Major-version PRD'
FEATURE_TYPE = 'Feature Specification'
SPECIFICATION_TYPE_NAMES = (PRD_TYPE, FEATURE_TYPE)

# REQ-05's six statuses, enforced by ck_artifact_status.
STATUS_CHOICES = [
    ('Draft', 'Draft'),
    ('WIP', 'WIP'),
    ('Ready for Audit', 'Ready for Audit'),
    ('Audited', 'Audited'),
    ('In Progress', 'In Progress'),
    ('Delivered', 'Delivered'),
]
STATUS_VALUES = [value for value, _label in STATUS_CHOICES]

# Where a record's file came from (Agent Document Access §4, "Compatibility"):
# an upload through the admin, an agent's registration (REQ-05), or a merge to
# the library's git portion (REQ-17). Enforced by ck_artifact_source.
SOURCE_UPLOAD = 'upload'
SOURCE_AGENT = 'agent'
SOURCE_GIT = 'git'
SOURCE_CHOICES = [(SOURCE_UPLOAD, 'upload'), (SOURCE_AGENT, 'agent'), (SOURCE_GIT, 'git')]
SOURCE_VALUES = [value for value, _label in SOURCE_CHOICES]


class DocumentType(models.Model):
    """One row of Core's table of valid document types (REQ-08).

    The name is the key, so an artifact's type column holds the name and
    a type row a document names cannot be removed (the foreign key is
    ``PROTECT`` in the ORM and a plain constraint in the database). A new
    type is a new row; its specification flag is never set by hand: the
    check constraint fixes the flag to the two names above.
    """

    name = models.TextField(primary_key=True)
    template = models.TextField()
    is_specification = models.BooleanField(default=False)

    class Meta:
        db_table = 'document_type'
        constraints = [
            models.CheckConstraint(
                check=Q(is_specification=True, name__in=SPECIFICATION_TYPE_NAMES)
                | (Q(is_specification=False) & ~Q(name__in=SPECIFICATION_TYPE_NAMES)),
                name='ck_document_type_specification_fixed',
            ),
        ]
        ordering = ['name']

    def __str__(self) -> str:
        return self.name


class Artifact(models.Model):
    """One uploaded file.

    ``file`` is a ``FileField`` whose ``name`` IS the recorded path
    (``db_column='path'``) — one column, so a record and the storage layer
    can never hold two different answers to "where is it". The bytes are
    never copied into the database: REQ-02 makes the file on the volume
    the only authoritative copy.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)

    # upload_to ignores the client-supplied filename entirely (REQ-05);
    # the path is derived from `id` alone. See artifacts/storage.py.
    file = models.FileField(
        db_column='path', upload_to=storage.upload_to, storage=storage.artifact_storage, max_length=255,
    )

    # Verbatim, opaque, never parsed and never a path component (REQ-05).
    # blank=True so an upload needs nothing supplied alongside the file
    # (REQ-01); the admin fills it from the uploaded file when it is left
    # empty.
    original_filename = models.TextField(blank=True)

    # Who brought the file in: the authenticated admin user for an upload,
    # ``<agentId>:<sessionId>`` for an agent's registration (Agent Document
    # Access REQ-05), the merge's actor for a merged file (REQ-17).
    uploaded_by = models.TextField()

    created_at = models.DateTimeField(default=timezone.now)
    # Moves on re-upload (REQ-04); untouched by an in-place edit on the
    # volume, which the platform does not observe (REQ-06).
    updated_at = models.DateTimeField(default=timezone.now)

    # REQ-08: one value from the valid-types table, or none. The foreign key
    # is the database's refusal of any other value. Setting it never touches
    # ``updated_at``: V6 reads that as moving only on a re-upload.
    document_type = models.ForeignKey(
        DocumentType, null=True, blank=True, on_delete=models.PROTECT, db_column='document_type',
        related_name='artifacts',
    )
    # REQ-05: empty until first set; only a specification type has one
    # (``apply_metadata`` refuses otherwise and clears it on a retype).
    status = models.TextField(null=True, blank=True, choices=STATUS_CHOICES)
    # REQ-05: the most recent commit that changed the document. Set by the
    # platform component that commits a change to the document; no v7.0
    # component does, so it stays empty.
    latest_commit = models.TextField(null=True, blank=True)
    # Agent Document Access §4: ``upload``, ``agent`` or ``git``. The database
    # default (``db_default``) is what keeps an insert that names no source,
    # such as a row written before this column existed, an ``upload``.
    source = models.TextField(choices=SOURCE_CHOICES, default=SOURCE_UPLOAD, db_default=SOURCE_UPLOAD)
    # Governing PRD Link REQ-01: the Major-version PRD a Feature Specification
    # belongs to. ``ck_artifact_governing_prd`` refuses a link on any other
    # record; a check constraint cannot read the linked row, so its type is
    # checked in code with that row locked (``lock_records``, ``require_prd``).
    governing_prd = models.ForeignKey(
        'self', null=True, blank=True, on_delete=models.PROTECT, related_name='governed_specifications',
        verbose_name='governing PRD',
    )

    class Meta:
        db_table = 'artifact'
        indexes = [
            models.Index(fields=['created_at'], name='idx_artifact_created'),
        ]
        constraints = [
            models.CheckConstraint(
                check=Q(status__isnull=True) | Q(status__in=STATUS_VALUES), name='ck_artifact_status',
            ),
            models.CheckConstraint(check=Q(source__in=SOURCE_VALUES), name='ck_artifact_source'),
            # The type is tested for NULL on its own: a check that evaluates to
            # NULL passes, so an untyped record would otherwise hold a link.
            models.CheckConstraint(
                check=Q(governing_prd__isnull=True) | Q(document_type__isnull=False, document_type=FEATURE_TYPE),
                name='ck_artifact_governing_prd',
            ),
        ]

    @property
    def path(self) -> str:
        """The recorded storage-relative path."""
        return self.file.name

    def __str__(self) -> str:
        return f'{self.id} ({self.original_filename or "unnamed"})'


class ArtifactAccessLog(models.Model):
    """Retrieval is a read, and internal-work-item-service.md REQ-04
    requires read access to be "recorded in the service's own API/access
    logs, not in Streams".

    A table of this app's own rather than a row in ``workitems``'
    ``access_log``: that table's subject column is ``work_item_id``, and an
    artifact id is not a work-item id. Same shape, same purpose, truthful
    column. (Generalizing ``access_log``'s subject column so both can share
    it is proposed to the track that owns ``workitems/``.)
    """

    id = models.BigAutoField(primary_key=True)
    occurred_at = models.DateTimeField(default=timezone.now)
    operation = models.TextField()
    # Nullable: a read of an id that resolves to nothing is still a read,
    # and is still recorded.
    artifact_id = models.UUIDField(null=True, blank=True)
    actor = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'artifact_access_log'
        indexes = [
            models.Index(fields=['occurred_at'], name='idx_artifact_access_occurred'),
        ]

    def __str__(self) -> str:
        return f'{self.operation} @ {self.occurred_at}'


class ArtifactStatusChange(models.Model):
    """One change of an artifact's status: who, when, and the previous value
    (REQ-05). A retype that clears the status writes one of these too."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='status_changes')
    previous_status = models.TextField(null=True, blank=True)
    new_status = models.TextField(null=True, blank=True)
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_status_change'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.previous_status} -> {self.new_status}'


class ArtifactGoverningPrdChange(models.Model):
    """One change of a Feature Specification's governing PRD: who, when, and
    the PRD before and after, either of them empty (Governing PRD Link
    REQ-02). The first setting is a change from empty."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='governing_prd_changes')
    previous_prd = models.ForeignKey(Artifact, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    new_prd = models.ForeignKey(Artifact, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_governing_prd_change'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.previous_prd_id} -> {self.new_prd_id}'


class ArtifactSupersession(models.Model):
    """A link from the artifact that supersedes to the one it supersedes
    (REQ-04), with its actor and the time it was added. A document is
    superseded when a link names it; ``Superseded`` is not a status."""

    id = models.BigAutoField(primary_key=True)
    superseding = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='supersedes_links')
    superseded = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='superseded_by_links')
    actor = models.TextField()
    added_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_supersession'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.superseding_id} supersedes {self.superseded_id}'


# Agent Document Access REQ-03, REQ-04: the library credential classes and
# the scopes each class carries. ``service`` and the scopes ``content``,
# ``list`` and ``person`` were removed by V8 decision 21; no class names a
# person.
CREDENTIAL_CLASS_AGENT = 'agent'
# Chat Panel REQ-05: the credential Core issues a chat session when the
# session starts, named ``library-chat``, with ``merge`` and ``status`` only.
# It lives only while its session's live key exists (``library.chat``).
CREDENTIAL_CLASS_CHAT = 'chat'
SCOPE_REGISTER = 'register'
SCOPE_STATUS = 'status'
SCOPE_MERGE = 'merge'
CLASS_SCOPES = {CREDENTIAL_CLASS_AGENT: [SCOPE_REGISTER, SCOPE_STATUS, SCOPE_MERGE],
                CREDENTIAL_CLASS_CHAT: [SCOPE_MERGE, SCOPE_STATUS]}
ALL_SCOPES = sorted({scope for scopes in CLASS_SCOPES.values() for scope in scopes})


class LibraryCredential(models.Model):
    """One caller's credential for the library's calls (REQ-03).

    Only the SHA-256 of the token is kept: ``ck_library_credential_token_hash``
    makes the database refuse any ``token_hash`` that is not 64 lowercase hex
    digits, so a token itself cannot be stored here. The scope list is the
    row's own, filled from the class when issued; every call is authorized by
    it (REQ-04). ``ck_library_credential_scopes`` keeps it inside the known
    scopes, and ``ck_library_credential_class`` the class inside the classes.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    credential_class = models.TextField(db_column='class')
    # For class ``agent``: an id an installed module offers, checked when issued
    # and again at every use.
    name = models.TextField()
    scopes = ArrayField(models.TextField())
    token_hash = models.TextField(unique=True)
    issued_at = models.DateTimeField(default=timezone.now)
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'library_credential'
        constraints = [
            models.CheckConstraint(check=Q(credential_class__in=list(CLASS_SCOPES)),
                                   name='ck_library_credential_class'),
            models.CheckConstraint(check=Q(scopes__contained_by=ALL_SCOPES), name='ck_library_credential_scopes'),
            models.CheckConstraint(check=Q(token_hash__regex=r'^[0-9a-f]{64}$'),
                                   name='ck_library_credential_token_hash'),
        ]

    def __str__(self) -> str:
        return f'{self.credential_class} {self.name} ({self.id})'


# Definition Work Tracking REQ-10: who is calling the status call. The class
# is passed in by each caller; ``apply_metadata`` never infers it from the
# actor string. A person is Core's session (the library API, or the admin
# login on Core's status call); an agent is a credential with the ``status``
# scope; Core is Core's own reconciler.
CALLER_PERSON = 'person'
CALLER_AGENT = 'agent'
CALLER_CORE = 'core'

# REQ-10's table: the statuses each caller class may set. A person is never in
# Delivered's row (Definition Work Tracking REQ-10). An agent is in it, but
# only with a ``taskId`` naming its delivery-check task (REQ-17,
# ``artifacts.delivered``); the row is the class's, the task is the call's.
# Audited is in Core's row (REQ-15) and is reachable only through
# ``artifacts.audited`` (no HTTP route passes ``CALLER_CORE``), as is Core's
# return of an Audited document to Ready for Audit. The set of values is the
# ladder, ``STATUS_VALUES``.
STATUS_DELIVERED = 'Delivered'
SETTABLE_BY_CALLER = {
    CALLER_PERSON: frozenset({'Draft', 'WIP', 'Ready for Audit'}),
    CALLER_AGENT: frozenset({'Draft', 'WIP', 'Ready for Audit', STATUS_DELIVERED}),
    CALLER_CORE: frozenset({'In Progress', 'Audited', 'Ready for Audit'}),
}

# REQ-09 and REQ-10's refusal codes: the ``error`` value of the response.
ERROR_STATUS_NOT_ON_LADDER = 'status-not-on-ladder'
ERROR_NO_STATUSES_FOR_TYPE = 'no-statuses-for-type'
ERROR_STATUS_NOT_SETTABLE_BY_CALLER = 'status-not-settable-by-caller'
# Definition Work Tracking REQ-17: a Delivered call whose basis has an
# artifact with no linked work item, or a linked work item not ``done`` (409).
ERROR_DELIVERED_CONDITION_NOT_MET = 'delivered-condition-not-met'
# Definition Work Tracking REQ-15: an Audited set for a document whose latest
# commit is not the one the pass read (``artifacts.audited``).
ERROR_DOCUMENT_CHANGED_SINCE_PASS = 'document-changed-since-pass'


class MetadataRefused(ValueError):
    """The metadata call refused the request; nothing was written.

    ``code`` is one of REQ-09's and REQ-10's refusal codes when the refusal
    is one of theirs (the response's ``error`` is then the code), else
    ``None``. ``http_status`` is the status the caller answers with."""

    def __init__(self, message: str, *, code: str | None = None, http_status: int = 400):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


UNSET = object()

# Governing PRD Link REQ-03 to REQ-06: the reasons a link is refused, in words.
# ``error`` carries them as they are; they are not codes.
PRD_REQUIRED = 'a Feature Specification must name its governing PRD'
PRD_ONLY_FOR_FEATURE = 'only a Feature Specification has a governing PRD'
PRD_NOT_EMPTIED = "a Feature Specification's governing PRD can be changed but not removed"
PRD_NO_RECORD = 'the PRD named is not a document in the library'
PRD_WRONG_TYPE = f'the document named is not a {PRD_TYPE}'


def _uuid(value) -> uuid.UUID:
    """A record id as the type ``lock_records`` keys its records by."""
    return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))


def lock_records(ids) -> dict:
    """The records with these ids, by id, each row locked until the
    transaction ends. One order, the id's, for every caller, so two calls that
    each take a specification and a PRD wait for each other and never
    deadlock. The lock leaves the key free (``no_key``): a history row that
    names one of these records as its earlier PRD does not wait for it.

    The type is not joined here. A query that waited for a retype to commit
    returns the new row with the join it made before the wait, so the new
    type would read as none. ``document_type`` is read after the lock."""
    rows = (Artifact.objects.select_for_update(no_key=True)
            .filter(pk__in={i for i in ids if i is not None}).order_by('pk'))
    return {row.pk: row for row in rows}


def require_prd(prd: Artifact | None) -> Artifact:
    """``prd``, when it is a record a specification may link; else the
    refusal. The caller holds the row's lock (REQ-01)."""
    if prd is None:
        raise MetadataRefused(PRD_NO_RECORD)
    if prd.document_type_id != PRD_TYPE:
        raise MetadataRefused(PRD_WRONG_TYPE)
    return prd


def check_governing_prd(artifact: Artifact, new_type: str | None, governing_prd, records: dict) -> Artifact | None:
    """The PRD ``artifact`` links once it has the type ``new_type`` (its
    present one when it is not retyped), or the refusal (REQ-05, REQ-06).
    ``governing_prd`` is the id the call names, ``None``, or ``UNSET``;
    ``records`` is ``lock_records`` of the two. ``artifact`` still has the
    type it had."""
    retyped = new_type != artifact.document_type_id
    if retyped and artifact.document_type_id == PRD_TYPE:
        governed = Artifact.objects.filter(governing_prd_id=artifact.pk).count()
        if governed:
            raise MetadataRefused(
                f'this PRD governs {governed} Feature Specification{"" if governed == 1 else "s"}; '
                'change their governing PRD first', http_status=409)
    if new_type != FEATURE_TYPE:
        if governing_prd is not UNSET:
            raise MetadataRefused(PRD_ONLY_FOR_FEATURE)
        return None
    if governing_prd is UNSET:
        if retyped:
            raise MetadataRefused(PRD_REQUIRED)
        return artifact.governing_prd
    if governing_prd is None:
        raise MetadataRefused(PRD_REQUIRED if retyped else PRD_NOT_EMPTIED)
    if governing_prd == artifact.pk:
        raise MetadataRefused(PRD_WRONG_TYPE)
    return require_prd(records.get(governing_prd))


def record_governing_prd(artifact: Artifact, *, previous: Artifact | None, new: Artifact | None, actor: str,
                         changed_at) -> None:
    """One history row for a change of the link (REQ-02), in the caller's
    transaction."""
    ArtifactGoverningPrdChange.objects.create(artifact=artifact, previous_prd=previous, new_prd=new, actor=actor,
                                              changed_at=changed_at)


def apply_metadata(artifact_id, *, actor: str, caller: str = CALLER_PERSON, document_type=UNSET, status=UNSET,
                   supersedes=(), agent_id: str | None = None, task_id=None, basis=None,
                   governing_prd=UNSET) -> bool:
    """Core's metadata write — the one path that sets a document's type,
    status, supersession links and governing PRD (REQ-04, REQ-05, REQ-08;
    Governing PRD Link REQ-05). A record's creation is the one other place
    that sets a type or a governing PRD. Both the
    authenticated HTTP call (``views.set_metadata``) and the admin's type
    choice go through it, and so does the library API's status set and Core's
    In Progress reconciler.

    ``caller`` is the class of who is calling (``CALLER_PERSON``,
    ``CALLER_AGENT`` or ``CALLER_CORE``), given by the call's own view and
    never read from ``actor``; a status outside the class's row is refused
    (Definition Work Tracking REQ-10). It defaults to a person only for the
    admin's retype (``artifacts/admin.py``), which sets no status and is a
    person's call; every route that sets a status passes it.

    ``document_type`` is a type name or ``None`` (remove the type);
    ``status`` is one of the six values; ``supersedes`` is artifact ids this
    artifact supersedes; ``governing_prd`` is the id of the PRD this
    specification belongs to. An argument left at ``UNSET`` is not touched. The
    whole call is one transaction: it either commits every change with its
    history and its announcement, or raises ``MetadataRefused`` and writes
    nothing.

    - A status off the ladder is refused ``status-not-on-ladder`` (400); one
      outside the caller's row ``status-not-settable-by-caller`` (403); one
      for a document whose resulting type is not a specification type, or an
      untyped one, ``no-statuses-for-type`` (400). Checked in that order.
    - Delivered (Definition Work Tracking REQ-17) is the one status whose
      acceptance reads the call's ``task_id`` and ``basis``: an agent (named
      by ``agent_id``, the credential's agent) must name a delivery-check
      task assigned to it, else 403 ``status-not-settable-by-caller``; after
      the type check, every artifact in the basis must have a linked work
      item and every one ``done``, else 409 ``delivered-condition-not-met``
      (``artifacts.delivered``). Both are read inside this transaction.
    - A retype to a type without a status, or removing the type, clears the
      status, with that change in the status history.
    - The governing PRD follows ``check_governing_prd``: a retype into
      Feature Specification names one, a retype out of it clears it, a PRD
      that governs a specification keeps its type (409), and a specification
      whose link is empty can still be given a status. Every change is in the
      link's history.
    - ``updated_at`` is never touched.

    Returns whether anything changed (an unchanged call announces nothing).
    """
    from . import delivered, events

    if caller not in SETTABLE_BY_CALLER:
        raise ValueError(f'unknown caller class {caller!r}')

    artifact_id = _uuid(artifact_id)
    if governing_prd is not UNSET and governing_prd is not None:
        governing_prd = _uuid(governing_prd)
    with transaction.atomic():
        records = lock_records([artifact_id, None if governing_prd is UNSET else governing_prd])
        artifact = records.get(artifact_id)
        if artifact is None:
            raise MetadataRefused(f'no artifact {artifact_id}')
        changed: list[str] = []
        now = timezone.now()

        new_type = artifact.document_type
        if document_type is not UNSET:
            new_type = None
            if document_type is not None:
                new_type = DocumentType.objects.filter(pk=document_type).first()
                if new_type is None:
                    raise MetadataRefused(f'{document_type!r} is not a valid document type')
        new_type_name = new_type.pk if new_type else None
        previous_prd = artifact.governing_prd
        new_prd = check_governing_prd(artifact, new_type_name, governing_prd, records)
        if new_type_name != artifact.document_type_id:
            artifact.document_type = new_type
            changed.append('type')

        has_status = artifact.document_type is not None and artifact.document_type.is_specification
        new_status = artifact.status
        if status is not UNSET:
            if status not in STATUS_VALUES:
                raise MetadataRefused(f'{status!r} is not a status on the ladder',
                                      code=ERROR_STATUS_NOT_ON_LADDER)
            if status not in SETTABLE_BY_CALLER[caller]:
                raise MetadataRefused(f'{status!r} is not a status a {caller} may set',
                                      code=ERROR_STATUS_NOT_SETTABLE_BY_CALLER, http_status=403)
            if status == STATUS_DELIVERED:
                delivered.require_delivery_check_task(task_id, agent_id=agent_id)
            if not has_status:
                raise MetadataRefused(
                    'a status is held only on a document of a specification type '
                    f'(this document is {artifact.document_type_id or "untyped"})',
                    code=ERROR_NO_STATUSES_FOR_TYPE)
            if status == STATUS_DELIVERED:
                delivered.require_basis_done(basis)
            new_status = status
        elif not has_status:
            new_status = None
        if new_status != artifact.status:
            ArtifactStatusChange.objects.create(
                artifact=artifact, previous_status=artifact.status, new_status=new_status, actor=actor,
                changed_at=now,
            )
            artifact.status = new_status
            changed.append('status')
        if new_prd != previous_prd:
            record_governing_prd(artifact, previous=previous_prd, new=new_prd, actor=actor, changed_at=now)
            artifact.governing_prd = new_prd
            changed.append('governingPrd')

        if changed:
            # Only the metadata columns: never ``updated_at``.
            artifact.save(update_fields=['document_type', 'status', 'governing_prd'])

        added = []
        for target_id in supersedes:
            target = Artifact.objects.filter(pk=target_id).first()
            if target is None:
                raise MetadataRefused(f'no artifact {target_id} to supersede')
            if not ArtifactSupersession.objects.filter(superseding=artifact, superseded=target).exists():
                ArtifactSupersession.objects.create(superseding=artifact, superseded=target, actor=actor, added_at=now)
                added.append(str(target.pk))
        if added:
            changed.append('supersedes')

        if changed:
            events.record_metadata_change(artifact, changed=changed, actor=actor, changed_at=now, added=added)
        return bool(changed)
