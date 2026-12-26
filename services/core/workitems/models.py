"""
The canonical work-item schema as Django models. Table names, column
names, and constraints mirror the Node implementation's migrations/001-010
exactly (same `db_table`/`db_column` throughout) so the physical schema
this service stands up is unchanged from the reference implementation —
only the framework/ORM producing it is different (the datastore
engine and its exact table shape were never a cross-service contract, but
matching it anyway keeps this port auditable column-for-column against the
schema and the Node migrations it replaces).
"""

from __future__ import annotations

import uuid

from django.conf import settings
from django.contrib.postgres.fields import ArrayField
from django.db import models
from django.db.models.fields.json import KeyTextTransform
from django.utils import timezone


class LiveWorkItemManager(models.Manager):
    """BF-042: the work items that are not marked deleted. `WorkItem.objects`
    is this manager, so every read through it leaves a deleted item out."""

    def get_queryset(self):
        return super().get_queryset().filter(deleted_at__isnull=True)


class WorkItem(models.Model):
    """Canonical identity, status, assignment,
    and write-scope. `id` is NEVER minted by this service — it is the
    Refinement Agent's own proposal UUID (or any other Vertair-issued id),
    issued and owned by Vertair."""

    # editable (with a generated default) rather than editable=False: every
    # non-admin caller (Streams commands, the Jira webhook consumer) still
    # goes through store.create_work_item, which requires the caller to
    # supply an id explicitly — never minted by this service on a
    # caller's behalf — and ignores this default entirely. The default only
    # matters for the one interface where a human, not an upstream agent,
    # is the id's origin: the Django admin "Add work item" form —
    # letting it pre-fill a fresh UUID there is a human-admin UX convenience,
    # not a relaxation of that rule for any agent-facing path.
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    external_key = models.TextField(unique=True, null=True, blank=True)
    type = models.TextField()
    display_name = models.TextField()
    description = models.TextField(null=True, blank=True)
    # No literal CHECK constraint (status is validated against per-project
    # status configuration at write time instead — see status_vocabulary.py
    # / ProjectStatusConfig).
    status = models.TextField()
    assignee_agent_id = models.TextField(null=True, blank=True, db_column='assignee_agent_id')
    # human-work-items.md REQ-01 — the User Assignee: a person, independent
    # of `assignee_agent_id`. A real foreign key, so it cannot dangle (the
    # database refuses a nonexistent user), and PROTECT, so deleting an
    # account that is some item's User Assignee is refused — the account is
    # deactivated instead. Only `store.py` writes it, after
    # `assignment.validate_assignment` (REQ-02, REQ-03). Its index is the
    # partial `idx_work_item_assignee_user` below.
    assignee_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
        db_index=False, related_name='assigned_work_items', verbose_name='User assignee',
    )
    priority = models.SmallIntegerField(default=0)
    writes_files = ArrayField(models.TextField(), null=True, blank=True)
    writes_services = ArrayField(models.TextField(), null=True, blank=True)
    parent = models.ForeignKey(
        'self', null=True, blank=True, on_delete=models.DO_NOTHING,
        db_column='parent_id', related_name='children',
    )
    # Not in the canonical schema's own column list — a necessary,
    # non-speculative addition documented the same way the Node migration
    # documented it: every other table is scoped to a project only
    # indirectly (via work_item), and mode/status-vocabulary/dependency
    # validation are all per-project, so there is no way to know which
    # project's configuration governs a work item without this column.
    project = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    # decision-card.md REQ-13: the number a person says for a decision, one
    # series across the whole installation. Written nowhere but in
    # `store.create_link`, for the item a `records` link points to, and in
    # migration 0021. It never changes afterwards.
    decision_number = models.PositiveIntegerField(null=True, blank=True, unique=True, editable=False)

    # BF-042: when the admin marked the item deleted, NULL while it is not.
    # The row stays; only `store.mark_work_item_deleted` and
    # `store.restore_work_item` write this column.
    deleted_at = models.DateTimeField(null=True, blank=True, editable=False)

    # The order matters. Django takes the first manager declared as the
    # model's default manager, which its admin, its related managers and its
    # uniqueness checks use, so they still see every row. `objects` leaves a
    # deleted item out, and every other read goes through it.
    all_objects = models.Manager()
    objects = LiveWorkItemManager()

    class Meta:
        db_table = 'work_item'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_work_item_change'),
            models.Index(fields=['project', 'status'], name='idx_work_item_project_status'),
            models.Index(fields=['parent'], name='idx_work_item_parent',
                         condition=models.Q(parent__isnull=False)),
            models.Index(fields=['assignee_agent_id'], name='idx_work_item_assignee',
                         condition=models.Q(assignee_agent_id__isnull=False)),
            models.Index(fields=['assignee_user'], name='idx_work_item_assignee_user',
                         condition=models.Q(assignee_user__isnull=False)),
        ]
        constraints = [
            models.CheckConstraint(check=models.Q(priority__in=[0, 1, 2, 3, 4]), name='ck_work_item_priority'),
        ]

    def __str__(self) -> str:
        return f'{self.display_name} ({self.id})'

    def save(self, *args, **kwargs):
        # A blank External key must be stored as NULL, never as ''. The
        # unique constraint on this column treats '' as a value like any
        # other, so two work items both left without an external key would
        # collide on the second one — NULL is the only value a unique
        # constraint never matches against another row, including another
        # NULL. Normalized here (not only on the admin form, see
        # WorkItemAdminForm.clean_external_key) so every writer that builds
        # a WorkItem directly, not through that form, gets the same
        # guarantee.
        if self.external_key == '':
            self.external_key = None
        super().save(*args, **kwargs)


class WorkItemStoryDetail(models.Model):
    """Story schema field contract. 1:1 optional child table
    (class-table inheritance): a row exists only for `type = 'story'`."""

    work_item = models.OneToOneField(
        WorkItem, primary_key=True, on_delete=models.CASCADE,
        db_column='work_item_id', related_name='story_detail',
    )
    behavior = models.TextField()
    acceptance_criteria = models.TextField()
    constraints = models.TextField()
    edge_cases = models.TextField()
    out_of_scope = models.TextField()
    value_hypothesis = models.TextField(null=True, blank=True)
    test_measurement = models.TextField(null=True, blank=True)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_story_detail'
        indexes = [models.Index(fields=['change_xid'], name='idx_wi_story_detail_change')]

    def __str__(self) -> str:
        return f'story detail for {self.work_item_id}'


class WorkItemReleaseDetail(models.Model):
    """Release schema field
    contract. 1:1 optional child table (class-table inheritance): a row
    exists only for `type = 'release'`, same pattern as
    WorkItemStoryDetail. Target Project is NOT a column here — it maps
    onto the work item's own `project`, the same field every
    other type already carries. `candidate_sha`/`build_identifier`/
    `preview_url` are automation-populated and empty until candidate cut;
    write-once-per-candidate, not appended.

    In a project where Core records status, `releases.decide_cut` writes the
    candidate, the base, the contents, the criteria and the proposal once, in
    one transaction, and nothing changes them afterwards (Release in Vertair
    REQ-03, REQ-05, REQ-06; Release Candidate Verdict REQ-01). The approval
    writes `version`, and the production job's steps write `merge_sha`,
    `deployed_at` and `tag`. Every field is empty for any other project."""

    work_item = models.OneToOneField(
        WorkItem, primary_key=True, on_delete=models.CASCADE,
        db_column='work_item_id', related_name='release_detail',
    )
    release_notes = models.TextField(null=True, blank=True)
    candidate_sha = models.TextField(null=True, blank=True)
    build_identifier = models.TextField(null=True, blank=True)
    preview_url = models.TextField(null=True, blank=True)
    base_sha = models.TextField(null=True, blank=True)
    contents = models.JSONField(null=True, blank=True)
    criteria = models.JSONField(null=True, blank=True)
    last_version_tag = models.TextField(null=True, blank=True)
    proposed_version = models.TextField(null=True, blank=True)
    proposal_rule = models.TextField(null=True, blank=True)
    version = models.TextField(null=True, blank=True)
    merge_sha = models.TextField(null=True, blank=True)
    deployed_at = models.DateTimeField(null=True, blank=True)
    tag = models.TextField(null=True, blank=True)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_release_detail'
        indexes = [models.Index(fields=['change_xid'], name='idx_wi_release_detail_change')]

    def __str__(self) -> str:
        return f'release detail for {self.work_item_id}'


class WorkItemLink(models.Model):
    """Dependency graph. Directional typed edge."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    from_work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='from_work_item_id', related_name='links_from',
    )
    to_work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='to_work_item_id', related_name='links_to',
    )
    # 'blocks' / 'is_blocked_by' at minimum; open vocabulary, not a fixed enum.
    link_type = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_link'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_work_item_link_change'),
            models.Index(fields=['from_work_item', 'link_type'], name='idx_work_item_link_from'),
            models.Index(fields=['to_work_item', 'link_type'], name='idx_work_item_link_to'),
        ]
        constraints = [
            # Not in the canonical schema's column list, but createLink's
            # idempotent-redelivery requirement must be able to
            # avoid creating a duplicate identical link on retry/redelivery.
            models.UniqueConstraint(
                fields=['from_work_item', 'to_work_item', 'link_type'],
                name='idx_work_item_link_unique',
            ),
        ]

    def __str__(self) -> str:
        return f'{self.from_work_item_id} -{self.link_type}-> {self.to_work_item_id}'


class WorkItemHistory(models.Model):
    """Append-only history. Rows are append-only: store.py
    never issues an UPDATE/DELETE against this table, and as of migration
    0002 that's also enforced at the database level — a trigger rejects
    any UPDATE/DELETE against work_item_history regardless of caller,
    closing the gap the Node implementation carried forward."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='work_item_id', related_name='history',
    )
    field = models.TextField()
    old_value = models.TextField(null=True, blank=True)
    new_value = models.TextField(null=True, blank=True)
    actor = models.TextField()
    occurred_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_history'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_wi_history_change'),
            models.Index(fields=['work_item', 'occurred_at'], name='idx_work_item_history_item'),
        ]

    def __str__(self) -> str:
        return f'{self.work_item_id}: {self.field} {self.old_value!r} -> {self.new_value!r}'


class WorkItemArtifact(models.Model):
    """Artifact association."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='work_item_id', related_name='artifacts',
    )
    # 'commit', 'pull_request', 'ci_build', 'deployment' at minimum; also
    # reused as the per-item completion-marker "stepKey" (store.py).
    artifact_type = models.TextField()
    reference = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)

    # record-graph.md REQ-05: on a `commit` association, the normalized
    # reference (`store.normalize_reference`) of the pull request whose merge
    # put that commit on the target branch. NULL on every other row and on a
    # commit nobody paired (an agent's or an admin's own).
    pull_request_ref = models.TextField(null=True, blank=True)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_artifact'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_wi_artifact_change'),
            models.Index(fields=['work_item'], name='idx_work_item_artifact_item'),
            # canonical-delivery-state.md REQ-02 — the reverse lookup. V4's
            # only index on this table is by `work_item`, which answers
            # "what did this item produce"; the resolver asks the opposite
            # question, "which item produced this commit or pull request",
            # and Jenkins knows only the reference. Without this index that
            # query is a sequential scan of every association row AND every
            # REQ-19 completion marker sharing the column.
            models.Index(fields=['artifact_type', 'reference'], name='idx_work_item_artifact_ref'),
        ]

    def __str__(self) -> str:
        return f'{self.artifact_type}:{self.reference}'


class WorkItemSpecificationLink(models.Model):
    """work-items.md REQ-01 — a work item's link BACK to the artifact and
    requirement id it was created to satisfy. The opposite direction from
    `WorkItemArtifact` (REQ-06, above), which records what a work item
    PRODUCED; deliberately a separate table rather than reusing that one
    (work-items.md §4, "Why not reuse REQ-06's table"). At most one per
    work item (work-items.md §4, "Cardinality"), so this is a 1:1 optional
    child table keyed by the parent's own primary key — the same shape as
    `WorkItemStoryDetail`/`WorkItemReleaseDetail`, not new in kind, just new
    in this version. Not part of the original Node port (module docstring);
    added by V4.

    `artifact` is a real foreign key into the ingress app's own table
    (`artifacts.Artifact`) rather than a bare UUID column — this is the
    schema-level "a referenced artifact must resolve" guarantee (REQ-04):
    the database itself refuses a row naming an artifact id that does not
    exist. `on_delete=PROTECT`, not CASCADE: V4 never deletes an artifact
    record, but if that ever changed, silently dropping a work item's
    specification link because someone deleted the artifact it points to
    would be the wrong failure mode — refusing the delete is.
    """

    work_item = models.OneToOneField(
        WorkItem, primary_key=True, on_delete=models.CASCADE,
        db_column='work_item_id', related_name='specification_link',
    )
    artifact = models.ForeignKey(
        # No reverse accessor onto Artifact (related_name='+'): the
        # artifacts app owns Artifact's own field set (see its own
        # test_no_record_field_is_derived_from_content, which enumerates
        # it exactly) and nothing in this app ever queries FROM an
        # artifact backward — every lookup here starts from the
        # work-item side.
        'artifacts.Artifact', on_delete=models.PROTECT, db_column='artifact_id', related_name='+',
    )
    # Opaque, unvalidated string (e.g. "REQ-18") — work-items.md §4, "The
    # requirement id is a string by design".
    requirement_id = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_specification_link'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_wi_spec_link_change'),
            # Backs the REQ-06 forward query: enumerate every work item
            # recording a given (artifact id, requirement id) pair.
            models.Index(fields=['artifact', 'requirement_id'], name='idx_wi_spec_link_artifact_req'),
        ]

    def __str__(self) -> str:
        return f'{self.work_item_id} -> {self.artifact_id} ({self.requirement_id})'


class WorkItemArtifactLink(models.Model):
    """work-items.md REQ-02 — the ordered list of artifacts that INFORM a
    work item (what it depends on), as distinct from `WorkItemArtifact`
    (what it produced). A small child table with a `position` column,
    per work-items.md §4's open storage choice — the natural fit for
    "returns all three by its canonical id, in the order recorded"
    (REQ-02's acceptance). Not part of the original Node port; added by V4.

    Same schema-level REQ-04 guarantee as `WorkItemSpecificationLink`: a
    real foreign key to `artifacts.Artifact`, `on_delete=PROTECT`.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='work_item_id', related_name='artifact_links',
    )
    artifact = models.ForeignKey(
        # See WorkItemSpecificationLink.artifact's comment on related_name='+'.
        'artifacts.Artifact', on_delete=models.PROTECT, db_column='artifact_id', related_name='+',
    )
    # 0-based, assigned as len(existing links) at insertion time — "the
    # order recorded" (REQ-02), not a value callers supply.
    position = models.PositiveIntegerField()
    created_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_artifact_link'
        ordering = ['position']
        indexes = [
            models.Index(fields=['change_xid'], name='idx_wi_artifact_link_change'),
            models.Index(fields=['work_item', 'position'], name='idx_wi_artifact_link_item'),
        ]
        constraints = [
            # The same artifact is not linked to the same work item twice;
            # also the idempotent-redelivery guard `add_artifact_link`
            # relies on, mirroring `WorkItemLink`'s own unique-edge
            # constraint (store.create_link's precedent).
            models.UniqueConstraint(fields=['work_item', 'artifact'], name='idx_wi_artifact_link_unique'),
        ]

    def __str__(self) -> str:
        return f'{self.work_item_id} -> artifact {self.artifact_id} (#{self.position})'


class WorkItemComment(models.Model):
    """Comment-thread communication contract.
    `source_message_id` is the idempotency key for redelivered
    comment-producing messages."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.DO_NOTHING, db_column='work_item_id', related_name='comments',
    )
    author = models.TextField()
    body = models.TextField()
    reference_file = models.TextField(null=True, blank=True)
    reference_function = models.TextField(null=True, blank=True)
    source_message_id = models.TextField(unique=True, null=True, blank=True)
    # decision-card.md REQ-10: the username of the person who relayed an answer
    # the author gave in chat, null for every other comment. Not editable, so
    # the admin's comment form cannot claim a relay.
    relayed_by = models.TextField(null=True, blank=True, editable=False)
    created_at = models.DateTimeField(default=timezone.now)

    # The enumeration's change cursor (corpus-indexing.md REQ-11): stamped by the
    # database on every insert and update (migration 0010), never by code.
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'work_item_comment'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_wi_comment_change'),
            models.Index(fields=['work_item', 'created_at'], name='idx_work_item_comment_item'),
        ]

    def __str__(self) -> str:
        return f'{self.author}: {self.body[:40]}'


class WorkItemParking(models.Model):
    """Verdict Check and Rework REQ-08: one time that a work item was parked.
    The row whose `cleared_at` is null is the item's marker. A cleared row
    stays, because it says when and how the marker was cleared, and because
    its `cause_key` must never park the item a second time. Written only by
    `workitems/parking.py`.

    Two rules are the database's: an item has at most one open marker, and at
    most one row for each cause key."""

    REWORK_EXHAUSTED = 'rework-exhausted'
    NO_VERDICT = 'no-verdict'
    UNREPORTED_PULL_REQUEST = 'unreported-pull-request'
    STORY_CHECK = 'story-check'
    CAUSES = (REWORK_EXHAUSTED, NO_VERDICT, UNREPORTED_PULL_REQUEST, STORY_CHECK)

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.CASCADE, db_column='work_item_id', related_name='parkings',
    )
    cause = models.TextField()
    cause_key = models.TextField()
    reason = models.TextField()
    verification = models.ForeignKey(
        WorkItem, null=True, on_delete=models.SET_NULL, db_column='verification_id', related_name='+',
    )
    pull_request = models.TextField(null=True)
    # The status that parking gave the item, null when it changed none.
    moved_to = models.TextField(null=True)
    parked_at = models.DateTimeField(default=timezone.now)
    cleared_at = models.DateTimeField(null=True)
    cleared_how = models.TextField(null=True)
    cleared_by = models.TextField(null=True)
    # The `messageId` of the `unpark` command that cleared the marker.
    cleared_message_id = models.TextField(null=True)

    class Meta:
        db_table = 'work_item_parking'
        constraints = [
            models.CheckConstraint(
                check=models.Q(cause__in=['rework-exhausted', 'no-verdict', 'unreported-pull-request', 'story-check']),
                name='ck_work_item_parking_cause',
            ),
            models.CheckConstraint(
                check=(models.Q(cleared_at__isnull=True, cleared_how__isnull=True, cleared_by__isnull=True)
                       | models.Q(cleared_at__isnull=False, cleared_how__isnull=False, cleared_by__isnull=False)),
                name='ck_work_item_parking_cleared',
            ),
            models.UniqueConstraint(fields=['work_item'], condition=models.Q(cleared_at__isnull=True),
                                    name='uq_work_item_parking_one_open'),
            models.UniqueConstraint(fields=['work_item', 'cause_key'], name='uq_work_item_parking_cause_key'),
        ]

    def __str__(self) -> str:
        return f'{self.work_item_id}: {self.cause}'


class ProjectConfig(models.Model):
    """Explicit, reversible, per-project
    mode selection. local mode is the unconditional default (a project
    with no row here is treated as local mode — see project_config.py); a
    row is written the first time a project is touched or its mode
    changes."""

    LOCAL = 'local'
    JIRA = 'jira'
    MODE_CHOICES = [(LOCAL, 'Local'), (JIRA, 'Jira')]

    project = models.TextField(primary_key=True)
    mode = models.TextField(choices=MODE_CHOICES, default=LOCAL)
    jira_project_key = models.TextField(null=True, blank=True)
    # automatic-collaboration.md REQ-03: the per-project opt-in. Off until a
    # person turns it on in the admin; a project with no row is off.
    automatic_collaboration = models.BooleanField(default=False)
    created_at = models.DateTimeField(default=timezone.now)
    updated_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'project_config'
        constraints = [
            models.CheckConstraint(check=models.Q(mode__in=['local', 'jira']), name='ck_project_config_mode'),
        ]

    def __str__(self) -> str:
        return f'{self.project} ({self.mode})'


class ProjectStatusConfig(models.Model):
    """A project's *additional* declared
    custom statuses and their required baseline-status refinement and Jira
    status-name mapping. The minimum ten canonical statuses are fixed and
    never stored here (status_vocabulary.py hardcodes them)."""

    project = models.TextField()
    status = models.TextField()
    baseline_status = models.TextField()
    jira_status_name = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'project_status_config'
        constraints = [
            models.UniqueConstraint(fields=['project', 'status'], name='pk_project_status_config'),
        ]

    def __str__(self) -> str:
        return f'{self.project}:{self.status} -> {self.baseline_status}'


class OutboxEvent(models.Model):
    """Transactional outbox. Written
    in the SAME transaction as the datastore write it describes; relayed
    to Redis Streams by a separate process (workitems/management/commands/
    relay.py) that marks each row published_at once XADD has durably
    succeeded. A row with published_at IS NULL is "not yet confirmed
    published" — exactly what the relay polls for and what a killed-mid-run
    relay leaves behind for the next relay run to pick back up.

    Two kinds of row share the table (durable-artifact-event-history.md
    REQ-02). A work-item row names no ``stream`` and stores no
    ``envelope``: the relay derives both from ``project``, as it always
    has. An announcement row names the stream it is destined for and
    stores the envelope its publisher built, which the relay publishes
    verbatim; its ``project``, ``event_type`` and ``payload`` are copied
    from that envelope by ``store.write_outbox_event`` so the admin list
    stays meaningful. The check constraint ``outbox_stream_iff_envelope``
    refuses a row with one and not the other.

    Nothing deletes a row: the table is the announcement history
    (REQ-06), and the admin refuses deletes (``OutboxEventAdmin``)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    event_type = models.TextField()
    work_item_id = models.UUIDField(null=True, blank=True)
    payload = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now)
    published_at = models.DateTimeField(null=True, blank=True)
    stream_entry_id = models.TextField(null=True, blank=True)
    stream = models.TextField(null=True, blank=True)
    envelope = models.JSONField(null=True, blank=True)

    class Meta:
        db_table = 'outbox_event'
        indexes = [
            models.Index(fields=['created_at'], name='idx_outbox_unpublished',
                         condition=models.Q(published_at__isnull=True)),
        ]
        constraints = [
            models.CheckConstraint(
                check=(models.Q(stream__isnull=True, envelope__isnull=True)
                       | models.Q(stream__isnull=False, envelope__isnull=False)),
                name='outbox_stream_iff_envelope',
            ),
            # One answer per librarian request (durable-artifact-event-
            # history.md REQ-04): at most one row destined for the
            # librarian's response stream per request, keyed on the stored
            # envelope's correlationId (the request's messageId). The
            # librarian's lookup under its advisory lock is what keeps a
            # second insert from being attempted; this is its backstop.
            models.UniqueConstraint(
                KeyTextTransform('correlationId', 'envelope'),
                condition=models.Q(stream='vertair:librarian:responses'),
                name='uniq_outbox_librarian_answer',
            ),
        ]

    def __str__(self) -> str:
        return f'{self.event_type} ({self.id})'


class AccessLog(models.Model):
    """Read access MUST be
    recorded in the service's own API/access logs, not in Streams. A
    dedicated table rather than an application log file: queryable,
    survives container recreation."""

    id = models.BigAutoField(primary_key=True)
    occurred_at = models.DateTimeField(default=timezone.now)
    operation = models.TextField()
    project = models.TextField(null=True, blank=True)
    work_item_id = models.UUIDField(null=True, blank=True)
    actor = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'access_log'
        indexes = [
            models.Index(fields=['occurred_at'], name='idx_access_log_occurred'),
        ]

    def __str__(self) -> str:
        return f'{self.operation} @ {self.occurred_at}'


class WebhookFailure(models.Model):
    """A durable, operator-visible
    failure record for a Jira-originated webhook event that either
    exhausted Streams' own retry/dead-letter handling, or was rejected by
    validation against internal canonical rules."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    work_item_id = models.UUIDField(null=True, blank=True)
    external_key = models.TextField(null=True, blank=True)
    reason = models.TextField()
    payload = models.JSONField(null=True, blank=True)
    occurred_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'webhook_failure'
        indexes = [
            models.Index(fields=['work_item_id'], name='idx_webhook_failure_item'),
            models.Index(fields=['occurred_at'], name='idx_webhook_failure_occurred'),
        ]

    def __str__(self) -> str:
        return f'{self.reason} ({self.external_key or self.work_item_id})'


class BetaDeploymentRecord(models.Model):
    """canonical-delivery-state.md REQ-01 — `recordBetaDeployment`'s own
    deduplication record, written only once its handler's last step has
    completed. The gateway deduplicates by `messageId` alone
    (`gateway.js`'s `idempotency.once`), so a second `beta_deployed`
    message for the same deployment under a fresh `messageId` would
    otherwise re-post evidence and re-transition. The deployed SHA and the
    build identifier together are what identify one deployment, so that
    pair is the unique key — enforced by the database, not by a read-then-
    write check (`uq_beta_deployment_sha_build` below).

    A redelivery of the *same* message runs its own incomplete steps
    instead (REQ-09 "Redelivery", `JiraWriteCompletion`): this table says
    "this deployment is fully applied", the completion records say "this
    step of this message is done"."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    deployed_sha = models.TextField()
    build_identifier = models.TextField()
    build_url = models.TextField(null=True, blank=True)
    beta_url = models.TextField(null=True, blank=True)
    # The gateway envelope's own messageId, which the relay carries as the
    # command's sourceMessageId (REQ-01) — recorded for an operator tracing
    # one deployment back to the Jenkins build that published it.
    source_message_id = models.TextField(null=True, blank=True)
    # The work items whose pull requests the deployment contained. The story
    # gate reads which stories and children Beta runs (story_gate.py).
    work_item_ids = models.JSONField(default=list)
    recorded_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'beta_deployment_record'
        constraints = [
            models.UniqueConstraint(fields=['deployed_sha', 'build_identifier'],
                                    name='uq_beta_deployment_sha_build'),
        ]
        indexes = [
            models.Index(fields=['recorded_at'], name='idx_beta_deployment_recorded'),
        ]

    def __str__(self) -> str:
        return f'{self.project} {self.deployed_sha} ({self.build_identifier})'


class JiraWriteCompletion(models.Model):
    """canonical-delivery-state.md REQ-09 "Redelivery" — the outbound
    writer's per-step completion record. Keyed on the command or event's
    `messageId` (what the routing layer calls the `completion_key`), the
    work item, and the step; `completed_at` is set **after** the Jira call
    succeeds, never before, because a claim taken first turns a transient
    Jira failure into a lost write.

    A row with `completed_at IS NULL` is *registered*, not complete: story
    intake's comment steps are the one case registered ahead of their work,
    so `_handle_story_created`'s early return on redelivery knows which
    comment steps that `messageId` owes. A registered step is not skipped.

    Kept at least as long as dead letters (30 days, `streams.py`'s
    `trim_dead_letters` default), so a replayed dead letter still finds its
    own completion record."""

    RETENTION_DAYS = 30

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    completion_key = models.TextField()
    work_item_id = models.UUIDField()
    step = models.TextField()
    registered_at = models.DateTimeField(default=timezone.now)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'jira_write_completion'
        constraints = [
            models.UniqueConstraint(fields=['completion_key', 'work_item_id', 'step'],
                                    name='uq_jira_write_completion_step'),
        ]
        indexes = [
            models.Index(fields=['registered_at'], name='idx_jira_write_completion_age'),
        ]

    def __str__(self) -> str:
        state = 'complete' if self.completed_at else 'registered'
        return f'{self.completion_key}/{self.work_item_id}/{self.step} ({state})'


class JiraDecompositionProposal(models.Model):
    """canonical-delivery-state.md REQ-11 — the proposal-to-key record a
    Jira-mode decomposition writes, one row per proposal: "proposal id,
    project, parent work item id, the proposal's specification and artifact
    links, Jira key, and each Blocks pair created".

    It is what makes a Jira-mode decomposition idempotent and what lets the
    Sub-task mirror give a mirrored subtask its PROPOSAL id rather than a
    fresh one (local mode's behaviour, `materialize.py`'s canonical
    id === proposal id). The writer creates each Jira Sub-task and records
    its key here immediately, and records each Blocks pair immediately
    after linking it, so a redelivery skips every recorded proposal and
    link.

    `blocks_pairs` holds the pairs created with THIS proposal as the
    DEPENDENT — the direction both readers need:

      - the mirror derives a Backlog subtask's status from its inward
        blockers, which for a subtask the record names are "every Blocks
        pair the record holds with its key as the dependent", a pair whose
        blocker has no row yet counting as not `done`;
      - `store._unblock_dependents` finds a blocker's dependents by
        `blockerProposalId`, which equals the dependent-side row's
        blocker's canonical work item id, so it needs no Jira key and reads
        no mode (REQ-11: it "applies the same rule in every mode").

    Each entry is `{'blockerProposalId': str, 'blockerKey': str|None,
    'dependentKey': str|None}`. The keys are recorded for an operator
    reading the row; the proposal ids are what the queries use, since they
    exist before any Jira call does.

    A project that was never in Jira mode has no row here, because only a
    Jira-mode decomposition writes one — which is why `_unblock_dependents`
    can consult it unconditionally. A project returned to local mode by
    `disconnect_jira` keeps its rows, and they still count (REQ-11; §4)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    parent_work_item_id = models.UUIDField(null=True, blank=True)
    proposal_id = models.UUIDField()
    jira_key = models.TextField(null=True, blank=True)
    specification_link = models.JSONField(null=True, blank=True)
    artifact_links = models.JSONField(default=list)
    blocks_pairs = models.JSONField(default=list)
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'jira_decomposition_proposal'
        constraints = [
            models.UniqueConstraint(fields=['proposal_id'], name='uq_jira_decomposition_proposal'),
        ]
        indexes = [
            models.Index(fields=['jira_key'], name='idx_jira_decomposition_key'),
            models.Index(fields=['project'], name='idx_jira_decomposition_project'),
        ]

    def __str__(self) -> str:
        return f'{self.proposal_id} -> {self.jira_key or "(not yet created)"}'


# ---------------------------------------------------------------------------
# The durable A2A message record (durable-a2a-message-record.md)
# ---------------------------------------------------------------------------
#
# Written by two independent writers and read by one function:
#
#   - `a2a_archive.py`'s `core-a2a-archive` consumer group, on each project's
#     gateway stream and each agent channel stream, writes the Task record,
#     the messages, their artifacts and any content conflict (REQ-01, REQ-02,
#     REQ-03, REQ-05), straight from the raw stream entries;
#   - the command consumer's `recordA2AVerdict` writes ScrumMaster's verdict
#     and outcome rows (REQ-04).
#
# No table here stores a Task's current `state`: `store.a2a_task_record`
# derives it at every read from the messages and verdict rows (REQ-01), so the
# two writers never have to agree on a value they both update.
#
# Every table carries `change_xid`, the 64-bit id of the transaction that
# wrote the row, set by the database itself (`a2a_set_change_xid`, migration
# 0009). It is REQ-11's changed-since cursor: a row is "changed since" a
# cursor when its transaction id is at or above the oldest transaction still
# running when the cursor was taken, so a row whose transaction committed after
# a reader took its cursor is never skipped, however late it commits.


class A2ATask(models.Model):
    """REQ-01 — one durable record per A2A Task, created from the Task's
    first archived message, from whichever stream it was archived. Carries no
    current `state` (derived at read) and no Task `metadata` (never
    transmitted on a stream, §6 question 1).

    ``work_item_id`` is REQ-09's association, resolved from the Task's own
    ``id`` — the canonical work item id in both tracker modes — and never from
    ``external_key``. When it does not resolve it stays null and
    ``association_error`` records why, so the Task is stored, not dropped."""

    id = models.TextField(primary_key=True)
    context_id = models.TextField(null=True, blank=True)
    project = models.TextField()
    work_item_id = models.UUIDField(null=True, blank=True)
    association_error = models.TextField(null=True, blank=True)
    created_from_message_id = models.TextField()
    created_at = models.DateTimeField(default=timezone.now)
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'a2a_task'
        indexes = [
            models.Index(fields=['change_xid'], name='idx_a2a_task_change'),
        ]

    def __str__(self) -> str:
        return f'A2A task {self.id}'


class A2AMessage(models.Model):
    """REQ-02 — every A2A message the archive group stores, append-only
    (`a2a_message_append_only`, migration 0009), keyed by the A2A message's
    own ``messageId`` (REQ-05: ``unique``, so a redelivery or a dead-letter
    replay never stores it twice).

    ``envelope`` is the stream entry's ``data`` field, parsed; ``message`` is
    the A2A message as it appeared (``payload.message`` on a gateway
    submission, the whole ``payload`` on a dispatch) and the columns beside
    it are read out of it, each null where the message does not carry it.
    ``state`` is a submission's ``payload.state`` when it is a non-empty
    string, null otherwise and for every dispatch.

    Ordered by the entry that carried it: ``entry_ms``, then ``stream``, then
    ``entry_seq`` (REQ-02), never by ``timestamp`` or ``recorded_at``."""

    DISPATCH = 'dispatch'
    SUBMISSION = 'submission'
    DIRECTION_CHOICES = [(DISPATCH, 'Dispatch'), (SUBMISSION, 'Submission')]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    message_id = models.TextField(unique=True)
    task = models.ForeignKey(A2ATask, on_delete=models.DO_NOTHING, db_column='task_id', related_name='messages')
    direction = models.TextField(choices=DIRECTION_CHOICES)
    stream = models.TextField()
    entry_id = models.TextField()
    entry_ms = models.BigIntegerField()
    entry_seq = models.BigIntegerField()
    envelope = models.JSONField()
    message = models.JSONField(null=True, blank=True)
    role = models.TextField(null=True, blank=True)
    parts = models.JSONField(null=True, blank=True)
    reference_message_id = models.TextField(null=True, blank=True)
    metadata = models.JSONField(null=True, blank=True)
    timestamp = models.TextField(null=True, blank=True)
    state = models.TextField(null=True, blank=True)
    recorded_at = models.DateTimeField(default=timezone.now)
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'a2a_message'
        indexes = [
            models.Index(fields=['task', 'entry_ms', 'stream', 'entry_seq'], name='idx_a2a_message_order'),
            models.Index(fields=['task', 'change_xid'], name='idx_a2a_message_change'),
        ]
        constraints = [
            models.CheckConstraint(check=models.Q(direction__in=['dispatch', 'submission']),
                                   name='ck_a2a_message_direction'),
        ]

    def __str__(self) -> str:
        return f'A2A message {self.message_id} ({self.direction})'


class A2AArtifact(models.Model):
    """REQ-03 — one row for each time an archived submission carried an
    artifact with an ``artifactId``, tied to that message. Not unique on
    ``artifact_id``: a repeated id, within one submission or across a Task's
    submissions, is stored once per carrying (``position`` is its index in
    ``payload.artifacts``). An artifact with no ``artifactId`` has no row; it
    stays in its message's stored envelope."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(A2ATask, on_delete=models.DO_NOTHING, db_column='task_id', related_name='artifacts')
    message = models.ForeignKey(A2AMessage, on_delete=models.DO_NOTHING, db_column='message_row_id',
                                related_name='artifacts')
    position = models.PositiveIntegerField()
    artifact_id = models.TextField()
    name = models.TextField(null=True, blank=True)
    parts = models.JSONField(null=True, blank=True)
    reference_artifact_id = models.TextField(null=True, blank=True)
    metadata = models.JSONField(null=True, blank=True)
    artifact = models.JSONField()
    recorded_at = models.DateTimeField(default=timezone.now)
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'a2a_artifact'
        indexes = [
            models.Index(fields=['task', 'change_xid'], name='idx_a2a_artifact_change'),
        ]
        constraints = [
            models.UniqueConstraint(fields=['message', 'position'], name='uq_a2a_artifact_position'),
        ]

    def __str__(self) -> str:
        return f'A2A artifact {self.artifact_id}'


class A2AConflict(models.Model):
    """REQ-05 — a stream entry whose A2A ``messageId`` was already stored with
    different content (message, state or artifacts). The stored message is
    left as it is; the conflicting entry is recorded here, once per stream
    entry (``uq_a2a_conflict_entry``), under the Task of the stored
    message."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(A2ATask, on_delete=models.DO_NOTHING, db_column='task_id', related_name='conflicts')
    message_id = models.TextField()
    stream = models.TextField()
    entry_id = models.TextField()
    envelope = models.JSONField()
    recorded_at = models.DateTimeField(default=timezone.now)
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'a2a_conflict'
        indexes = [
            models.Index(fields=['task', 'change_xid'], name='idx_a2a_conflict_change'),
        ]
        constraints = [
            models.UniqueConstraint(fields=['stream', 'entry_id'], name='uq_a2a_conflict_entry'),
        ]

    def __str__(self) -> str:
        return f'A2A conflict {self.message_id} at {self.stream} {self.entry_id}'


class A2AVerdict(models.Model):
    """REQ-04 — one append-only row (`a2a_verdict_append_only`, migration
    0009) per ``recordA2AVerdict`` command ScrumMaster published: either a
    verdict (``applied``, or ``refused`` with a ``reason``) or an outcome
    update, never both and never neither (``ck_a2a_verdict_one_of``).

    Keyed by the Task ``id`` and the A2A ``messageId``, with no foreign key to
    either: a verdict can arrive before the archive group has stored its
    message or its Task, since the two travel on different streams, and the
    read joins them. ``command_message_id`` is the command envelope's own
    ``messageId``, unique, so a redelivered command stores nothing new."""

    APPLIED = 'applied'
    REFUSED = 'refused'
    VERDICTS = (APPLIED, REFUSED)
    REASONS = ('invalid', 'unknown_task', 'wrong_project', 'wrong_role', 'task_finished', 'dead_lettered')
    OUTCOMES = ('succeeded', 'failed', 'superseded')

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task_id = models.TextField()
    message_id = models.TextField()
    verdict = models.TextField(null=True, blank=True)
    reason = models.TextField(null=True, blank=True)
    finished_state = models.TextField(null=True, blank=True)
    outcome = models.TextField(null=True, blank=True)
    source_message_id = models.TextField(null=True, blank=True)
    actor = models.TextField(null=True, blank=True)
    command = models.JSONField()
    command_message_id = models.TextField(unique=True)
    command_created_at = models.DateTimeField()
    project = models.TextField()
    recorded_at = models.DateTimeField(default=timezone.now)
    change_xid = models.BigIntegerField(null=True, blank=True, editable=False)

    class Meta:
        db_table = 'a2a_verdict'
        indexes = [
            models.Index(fields=['task_id', 'message_id'], name='idx_a2a_verdict_message'),
            models.Index(fields=['task_id', 'change_xid'], name='idx_a2a_verdict_change'),
        ]
        constraints = [
            models.CheckConstraint(
                check=(models.Q(verdict__isnull=False, outcome__isnull=True)
                       | models.Q(verdict__isnull=True, outcome__isnull=False)),
                name='ck_a2a_verdict_one_of',
            ),
            models.CheckConstraint(
                check=models.Q(verdict__isnull=True) | models.Q(verdict__in=['applied', 'refused']),
                name='ck_a2a_verdict_value',
            ),
            models.CheckConstraint(
                check=models.Q(outcome__isnull=True) | models.Q(outcome__in=['succeeded', 'failed', 'superseded']),
                name='ck_a2a_verdict_outcome',
            ),
            models.CheckConstraint(
                check=~models.Q(verdict='refused') | models.Q(reason__isnull=False),
                name='ck_a2a_verdict_refused_reason',
            ),
            models.CheckConstraint(
                check=models.Q(reason__isnull=True) | models.Q(reason__in=[
                    'invalid', 'unknown_task', 'wrong_project', 'wrong_role', 'task_finished', 'dead_lettered',
                ]),
                name='ck_a2a_verdict_reason',
            ),
        ]

    def __str__(self) -> str:
        return f'A2A verdict {self.message_id}: {self.verdict or self.outcome}'


# ---------------------------------------------------------------------------
# v8.0 — decision records (decision-records.md)
# ---------------------------------------------------------------------------
#
# An answered decision as data: the question, its background, the premises it
# took as given, every option, the option the menu picked, the option chosen
# and the reason as given. Written only by `store.record_decision` (the
# `recordDecision` command) and never changed afterwards: migration 0013
# puts the append-only trigger of `work_item_history` on the four record
# tables (REQ-08). `id` is caller-supplied, never minted here (REQ-08), as
# `WorkItem.id` is.

class DecisionRecord(models.Model):
    """REQ-01. No status, owner, priority or due date: a record is an
    answer, not a ticket."""

    NO_REASON = 'no reason given'

    id = models.UUIDField(primary_key=True, editable=False)
    project = models.TextField()
    question = models.TextField()
    background = models.TextField()
    menu_pick_number = models.PositiveIntegerField()
    chosen_option_number = models.PositiveIntegerField()
    reason = models.TextField()
    decided_by = models.TextField()
    decided_at = models.DateTimeField()
    recorded_by = models.TextField()
    recorded_at = models.DateTimeField(default=timezone.now)
    # REQ-05: ordered opaque strings, never parsed, resolved or followed.
    sources = models.JSONField(default=list)
    # REQ-09: the one earlier record this one replaces, if the writer says so.
    supersedes = models.ForeignKey(
        'self', null=True, blank=True, on_delete=models.PROTECT, db_column='supersedes',
        related_name='superseded_by',
    )

    class Meta:
        db_table = 'decision_record'
        indexes = [
            models.Index(fields=['project', 'decided_at'], name='idx_decision_record_project'),
        ]
        constraints = [
            models.CheckConstraint(check=models.Q(menu_pick_number__gte=1), name='ck_decision_record_pick'),
            models.CheckConstraint(check=models.Q(chosen_option_number__gte=1), name='ck_decision_record_chosen'),
        ]

    def __str__(self) -> str:
        return f'{self.id}: {self.question[:60]}'


class DecisionPremise(models.Model):
    """REQ-03. `position` is the premise's order as given."""

    CONSTRAINT = 'constraint'
    CHOICE = 'choice'
    KINDS = (CONSTRAINT, CHOICE)

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    record = models.ForeignKey(DecisionRecord, on_delete=models.PROTECT, related_name='premises')
    position = models.PositiveIntegerField()
    statement = models.TextField()
    kind = models.TextField()
    binding = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'decision_premise'
        ordering = ['position']
        constraints = [
            models.UniqueConstraint(fields=['record', 'position'], name='uq_decision_premise_position'),
            models.CheckConstraint(check=models.Q(kind__in=['constraint', 'choice']), name='ck_decision_premise_kind'),
            models.CheckConstraint(
                check=~models.Q(kind='constraint') | models.Q(binding__isnull=False),
                name='ck_decision_premise_binding',
            ),
        ]

    def __str__(self) -> str:
        return f'{self.kind}: {self.statement[:60]}'


class DecisionOption(models.Model):
    """REQ-02. `cost` is null only on the `Need more info` row; the rules
    that need the whole record (two real options, a pick that is not that
    row) are the write function's, since a row constraint cannot express
    them."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    record = models.ForeignKey(DecisionRecord, on_delete=models.PROTECT, related_name='options')
    number = models.PositiveIntegerField()
    what_happens = models.TextField()
    example = models.TextField(null=True, blank=True)
    cost = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'decision_option'
        ordering = ['number']
        constraints = [
            models.UniqueConstraint(fields=['record', 'number'], name='uq_decision_option_number'),
            models.CheckConstraint(check=models.Q(number__gte=1), name='ck_decision_option_number'),
        ]

    def __str__(self) -> str:
        return f'{self.number}. {self.what_happens[:60]}'


class DecisionWorkItem(models.Model):
    """REQ-06. A real foreign key, `PROTECT`: a work item a record links
    cannot be deleted, and a link to an id that is no work item cannot be
    stored."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    record = models.ForeignKey(DecisionRecord, on_delete=models.PROTECT, related_name='work_item_links')
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.PROTECT, db_column='work_item_id', related_name='decision_links',
    )

    class Meta:
        db_table = 'decision_work_item'
        constraints = [
            models.UniqueConstraint(fields=['record', 'work_item'], name='uq_decision_work_item'),
        ]

    def __str__(self) -> str:
        return f'{self.record_id} -> {self.work_item_id}'


class DecisionAccessLog(models.Model):
    """REQ-11. A read of a decision record, recorded here and not in
    Streams. A table of its own because `access_log`'s subject column is
    `work_item_id` and a decision id is not a work-item id (the reason
    `artifacts.ArtifactAccessLog` gives). `decision_id` is null for a list
    read and for a read of an id that resolves to nothing."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    operation = models.TextField()
    decision_id = models.UUIDField(null=True, blank=True)
    actor = models.TextField(null=True, blank=True)
    occurred_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'decision_access_log'

    def __str__(self) -> str:
        return f'{self.operation} {self.decision_id or "-"}'


# ---------------------------------------------------------------------------
# Shovel Ready Audit Story (v8.2) — one row per pass of an audit story
# ---------------------------------------------------------------------------

class PassRecord(models.Model):
    """REQ-06, REQ-08, REQ-10, REQ-13, REQ-14: Core's row for one pass of an
    audit story. Written only by ``workitems/pass_records.py`` (start-pass,
    record-pass) and ``workitems/audit_story.py`` (the ``Abandoned`` record of
    a pass task that ended without one).

    Two rules are the database's, not a convention's (migration 0015):

    - ``uq_pass_record_one_open_per_story``, a partial unique index, allows at
      most one ``open`` record per story (INV-01);
    - ``pass_record_outcome_final``, a trigger, refuses any UPDATE or DELETE of
      a row whose outcome is no longer ``open`` (INV-02).

    A record created ``Abandoned`` for a task that ended before its start-pass
    call holds the story, the task, the outcome and the times, and no
    ``run_by``, kind, model, commit or documents (REQ-14)."""

    OPEN = 'open'
    PASS = 'Pass'
    FAIL = 'Fail'
    REFUSED = 'Refused'
    ABANDONED = 'Abandoned'
    OUTCOMES = (OPEN, PASS, FAIL, REFUSED, ABANDONED)
    FULL = 'full'
    VERIFICATION = 'verification'
    KINDS = (FULL, VERIFICATION)

    id = models.BigAutoField(primary_key=True)
    story = models.ForeignKey(WorkItem, on_delete=models.PROTECT, related_name='pass_records')
    task = models.ForeignKey(WorkItem, on_delete=models.PROTECT, related_name='task_pass_records')
    agent_id = models.TextField(null=True, blank=True)
    session_id = models.TextField(null=True, blank=True)
    # `<agentId>:<sessionId>`: the agent from the calling credential, the
    # session from the request (REQ-10).
    run_by = models.TextField(null=True, blank=True)
    kind = models.TextField(null=True, blank=True)
    # The value dispatch gave the task, or `none named`; a claim Core stores
    # and does not verify (REQ-17).
    model = models.TextField(null=True, blank=True)
    # Commit C: `main`'s head when the pass started (REQ-06 step 3).
    commit = models.TextField(null=True, blank=True)
    # A verification pass's named previous commit (REQ-06 step 6).
    previous_commit = models.TextField(null=True, blank=True)
    # The snapshot: [{artifactId, path, commit}] (REQ-06 step 4).
    documents = models.JSONField(default=list)
    # The `person` and `unattributed` commits that changed the set since the
    # previous pass's commit (REQ-09).
    unaccounted_commits = models.JSONField(default=list)
    # A `Refused` record's matching authorship rows (REQ-08).
    evidence = models.JSONField(default=list)
    outcome = models.TextField(default=OPEN)
    started_at = models.DateTimeField(default=timezone.now)
    ended_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'pass_record'
        indexes = [models.Index(fields=['story', 'started_at'], name='idx_pass_record_story')]
        constraints = [
            models.CheckConstraint(check=models.Q(outcome__in=['open', 'Pass', 'Fail', 'Refused', 'Abandoned']),
                                   name='ck_pass_record_outcome'),
            models.CheckConstraint(check=models.Q(kind__isnull=True) | models.Q(kind__in=['full', 'verification']),
                                   name='ck_pass_record_kind'),
            models.UniqueConstraint(fields=['story'], condition=models.Q(outcome='open'),
                                    name='uq_pass_record_one_open_per_story'),
        ]

    def __str__(self) -> str:
        return f'pass {self.id} of {self.story_id}: {self.outcome}'


# ---------------------------------------------------------------------------
# v10.1 — the Agent Runtime's threads (agent-runtime.md REQ-03, REQ-05,
# REQ-09, REQ-11, REQ-12, REQ-13)
# ---------------------------------------------------------------------------
#
# A thread is a work item's A2A Task, keyed by the task id, or a child thread
# a subagent relationship created, which has no work item (REQ-09). The
# runtime writes these tables through Core's API with a per-project token
# (`ProjectToken`), and Core derives the project from that token, never from
# the request. Written by `store.py`'s thread functions only; the checkout
# lock is also removed through the admin (REQ-13).

THREAD_STEP_OUTCOMES = ('completed', 'failed', 'cancelled')


class ProjectToken(models.Model):
    """REQ-03 — one project's token for the runtime's calls to Core. Only the
    SHA-256 of the token is kept: ``ck_project_token_hash`` refuses any
    ``token_hash`` that is not 64 lowercase hex digits, as the library
    credential's does. Issued by ``issue_project_token``."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    token_hash = models.TextField(unique=True)
    issued_at = models.DateTimeField(default=timezone.now)
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'project_token'
        constraints = [
            models.CheckConstraint(check=models.Q(token_hash__regex=r'^[0-9a-f]{64}$'), name='ck_project_token_hash'),
        ]

    def __str__(self) -> str:
        return f'project token {self.project} ({self.id})'


class RuntimeThread(models.Model):
    """REQ-03, REQ-09 — a thread the runtime has written to. A work item's
    thread has the work item's id as its id and as ``work_item_id``; a child
    thread has a fresh id, no work item, its ``parent`` and its relationship
    name ``relationship`` (the definition's ``as``), and the initial
    arguments it was created with (CP-20). ``ck_runtime_thread_shape``
    holds both shapes."""

    id = models.TextField(primary_key=True)
    project = models.TextField()
    work_item_id = models.UUIDField(null=True, blank=True)
    parent = models.ForeignKey('self', null=True, blank=True, on_delete=models.PROTECT,
                               db_column='parent_id', related_name='children')
    relationship = models.TextField(null=True, blank=True)
    initial_arguments = models.JSONField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'runtime_thread'
        indexes = [models.Index(fields=['parent', 'relationship'], name='idx_runtime_thread_parent')]
        constraints = [
            models.CheckConstraint(
                check=(models.Q(parent__isnull=True, relationship__isnull=True, work_item_id__isnull=False)
                       | models.Q(parent__isnull=False, relationship__isnull=False, work_item_id__isnull=True)),
                name='ck_runtime_thread_shape',
            ),
        ]

    def __str__(self) -> str:
        return f'thread {self.id} ({self.project})'


class ThreadStep(models.Model):
    """REQ-03 — one runtime step on a thread: its start, written before its
    turn is launched, and its end, with its messages, tool calls, tool
    results and outcome. ``seq`` orders a thread's steps. ``message_id`` is
    the inbound envelope's ``messageId``, unique per thread
    (``uq_thread_step_message``), so a redelivered entry starts no second
    step (REQ-04). An ended step is final: the trigger
    ``thread_step_end_final`` (migration 0016) refuses any UPDATE or DELETE
    of a row whose ``ended_at`` is set, so a late result from a cancelled
    attempt cannot replace the recorded end (REQ-13)."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    thread = models.ForeignKey(RuntimeThread, on_delete=models.PROTECT, db_column='thread_id', related_name='steps')
    seq = models.PositiveIntegerField()
    session = models.TextField(null=True, blank=True)
    message_id = models.TextField(null=True, blank=True)
    started_at = models.DateTimeField(default=timezone.now)
    ended_at = models.DateTimeField(null=True, blank=True)
    outcome = models.TextField(null=True, blank=True)
    stop = models.TextField(null=True, blank=True)
    messages = models.JSONField(default=list)
    tool_calls = models.JSONField(default=list)
    tool_results = models.JSONField(default=list)
    context = models.JSONField(null=True, blank=True)
    detail = models.JSONField(null=True, blank=True)

    class Meta:
        db_table = 'thread_step'
        constraints = [
            models.UniqueConstraint(fields=['thread', 'seq'], name='uq_thread_step_seq'),
            models.UniqueConstraint(fields=['thread', 'message_id'], condition=models.Q(message_id__isnull=False),
                                    name='uq_thread_step_message'),
            models.CheckConstraint(
                check=(models.Q(ended_at__isnull=True, outcome__isnull=True)
                       | models.Q(ended_at__isnull=False, outcome__in=list(THREAD_STEP_OUTCOMES))),
                name='ck_thread_step_outcome',
            ),
        ]

    def __str__(self) -> str:
        return f'step {self.seq} of {self.thread_id}'


class ThreadValue(models.Model):
    """REQ-11 — one key of a thread's durable key-value store (CP-25 to
    CP-31). One row per thread and key (``uq_thread_value_key``); a key set
    to null is deleted, so an unset key has no row."""

    id = models.BigAutoField(primary_key=True)
    thread = models.ForeignKey(RuntimeThread, on_delete=models.PROTECT, db_column='thread_id', related_name='thread_values')
    key = models.TextField()
    value = models.JSONField()
    updated_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'thread_value'
        constraints = [
            models.UniqueConstraint(fields=['thread', 'key'], name='uq_thread_value_key'),
        ]

    def __str__(self) -> str:
        return f'{self.thread_id}:{self.key}'


class ThreadLease(models.Model):
    """REQ-05 — the lease that holds a thread for one flow. The thread is the
    primary key, so a thread has at most one lease row; a holder takes it when
    it is absent or expired and renews it by its ``lease_id``."""

    thread = models.OneToOneField(RuntimeThread, primary_key=True, on_delete=models.PROTECT,
                                  db_column='thread_id', related_name='lease')
    lease_id = models.UUIDField(default=uuid.uuid4)
    holder = models.TextField()
    taken_at = models.DateTimeField(default=timezone.now)
    renewed_at = models.DateTimeField(default=timezone.now)
    expires_at = models.DateTimeField()

    class Meta:
        db_table = 'thread_lease'

    def __str__(self) -> str:
        return f'lease on {self.thread_id} by {self.holder}'


class ProjectActivity(models.Model):
    """What happened in a project that no work item holds
    (quota-aware-dispatch.md REQ-07; delivery-monitoring.md REQ-08). Rows are
    written only by ``activity.record_activity`` and are append-only: a
    trigger (migration 0019) rejects any UPDATE or DELETE, as migration 0002
    does for ``work_item_history``.

    ``kind`` has no closed list, so a new kind needs no migration.
    ``source_message_id`` is unique: a repeated message adds no row."""

    KIND_MAX_LENGTH = 64

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    project = models.TextField()
    kind = models.CharField(max_length=KIND_MAX_LENGTH)
    occurred_at = models.DateTimeField()
    detail = models.JSONField()
    source_message_id = models.TextField(unique=True)

    class Meta:
        db_table = 'project_activity'
        indexes = [
            models.Index(fields=['project', 'occurred_at'], name='idx_project_activity_project'),
        ]

    def __str__(self) -> str:
        return f'{self.project}: {self.kind} at {self.occurred_at}'


# ---------------------------------------------------------------------------
# Assure 2 — acceptance records (story-acceptance.md)
# ---------------------------------------------------------------------------
#
# What a person decided about a delivered story or a release, criterion by
# criterion. Written only by `acceptance.record_acceptance` and never changed
# afterwards: migration 0023 puts an append-only trigger on both tables
# (REQ-01). Every foreign key is PROTECT, so a work item that has a record
# cannot be deleted.

class AcceptanceRecord(models.Model):
    """REQ-01. `outcome` is derived from the entries, never sent by a caller.
    A null `verdict` is how the record says that there was no verdict."""

    ACCEPTED = 'accepted'
    REJECTED = 'rejected'
    OUTCOMES = (ACCEPTED, REJECTED)

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    work_item = models.ForeignKey(
        WorkItem, on_delete=models.PROTECT, db_column='work_item_id', related_name='acceptance_records',
    )
    project = models.TextField()
    outcome = models.TextField()
    # The username of the person's session.
    accepted_by = models.TextField()
    recorded_at = models.DateTimeField(default=timezone.now)
    # The Beta deployment the person was shown, with its values copied. For a
    # release, the candidate's values and no deployment (REQ-02).
    deployment = models.ForeignKey(
        BetaDeploymentRecord, null=True, blank=True, on_delete=models.PROTECT, db_column='deployment_id',
        related_name='+',
    )
    revision = models.TextField(null=True, blank=True)
    build_identifier = models.TextField(null=True, blank=True)
    beta_url = models.TextField(null=True, blank=True)
    # The verification work item the record rested on.
    check_item = models.ForeignKey(
        WorkItem, null=True, blank=True, on_delete=models.PROTECT, db_column='check_id', related_name='+',
    )
    verdict = models.TextField(null=True, blank=True)
    verdict_at = models.DateTimeField(null=True, blank=True)
    # The item's newest status history row at the write.
    review = models.ForeignKey(
        WorkItemHistory, on_delete=models.PROTECT, db_column='review_id', related_name='+',
    )

    class Meta:
        db_table = 'acceptance_record'
        indexes = [
            models.Index(fields=['work_item', 'recorded_at'], name='idx_acceptance_record_item'),
        ]
        constraints = [
            models.CheckConstraint(check=models.Q(outcome__in=['accepted', 'rejected']),
                                   name='ck_acceptance_record_outcome'),
        ]

    def __str__(self) -> str:
        return f'{self.work_item_id}: {self.outcome} by {self.accepted_by}'


class AcceptanceEntry(models.Model):
    """REQ-01. One criterion's decision. `criterion` is its text at the time
    of the write, so a later edit of the story does not change it."""

    ACCEPTED = 'accepted'
    QUALIFIED = 'accepted-with-qualification'
    REJECTED = 'rejected'
    DECISIONS = (ACCEPTED, QUALIFIED, REJECTED)

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    record = models.ForeignKey(AcceptanceRecord, on_delete=models.PROTECT, related_name='entries')
    position = models.PositiveIntegerField()
    criterion = models.TextField()
    decision = models.TextField()
    # The qualification or the reason.
    note = models.TextField(null=True, blank=True)
    accepted_risk = models.TextField(null=True, blank=True)
    verifier_verdict = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'acceptance_entry'
        ordering = ['position']
        constraints = [
            models.UniqueConstraint(fields=['record', 'position'], name='uq_acceptance_entry_position'),
            models.CheckConstraint(check=models.Q(position__gte=1), name='ck_acceptance_entry_position'),
            models.CheckConstraint(
                check=models.Q(decision__in=['accepted', 'accepted-with-qualification', 'rejected']),
                name='ck_acceptance_entry_decision',
            ),
            # `note__isnull=False` is needed beside the pattern: a null note
            # makes the pattern null, and a check that is null passes.
            models.CheckConstraint(
                check=(models.Q(decision='accepted', note__isnull=True)
                       | (~models.Q(decision='accepted') & models.Q(note__isnull=False, note__regex=r'\S'))),
                name='ck_acceptance_entry_note',
            ),
            models.CheckConstraint(
                check=models.Q(accepted_risk__isnull=True) | models.Q(accepted_risk__regex=r'\S'),
                name='ck_acceptance_entry_risk',
            ),
        ]

    def __str__(self) -> str:
        return f'{self.record_id} #{self.position}: {self.decision}'
