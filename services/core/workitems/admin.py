"""
The Django admin UI — this service's human-facing
admin interface. Django is expected to also
host the human-facing admin UI, since that capability
comes with the framework at effectively no additional build cost. This
module is that capability; the Node/Express implementation explicitly
could NOT provide this for free (its own design notes
flagged the missing admin UI as a tracked gap) — wiring it up here is one
of the concrete reasons the product owner chose to rebuild in Django.

Every gated write made through this admin (status transition, assignment)
routes through store.py, so it gets the SAME write-gate, history
recording, and outbound event as a Streams-originated write
— never a raw ORM save that would bypass any of that. Non-gated fields
(display_name, description, priority, writes_files/services, external_key)
are saved via a small helper that still records history + emits an
outbound event, since every such write must still
be recorded and must still produce an outbound event, and that's not scoped
only to the gated fields — it applies to an admin-UI edit
generally.

WorkItemHistory, AccessLog, and OutboxEvent are registered read-only:
they are this service's own append-only/operational records, not things a
human should hand-edit.

**work-items.md REQ-03/REQ-08 — settled (V4).** REQ-03 requires that
recording either reference "from an agent, or from any component acting
on an agent's behalf, MUST travel as a durably queued Streams command
through the core service's existing write path
(`internal-work-item-service.md` REQ-03)," while "[t]he service's own
human-facing administration interface MAY record them directly in the
datastore, as `internal-work-item-service.md` REQ-08 permits for
interactions with no agent party, applying the same resolution check
(REQ-04)." WorkItemSpecificationLinkAdmin/WorkItemArtifactLinkAdmin
(below) are exactly that carve-out: an authenticated admin session has no
agent party, so they call store.record_specification_link/
store.add_artifact_link directly — the SAME established precedent every
other admin-UI write in this module follows — which still enforces
REQ-04's resolution check (both via the real foreign key and via that
function's own pre-check) and still emits the same outbound event a
Streams-originated write produces.

*The requirement's earlier wording read "whether the caller is a
human-facing interface or an agent," which contradicted this carve-out and
every existing admin write in the service; amended September 20, 2026
(product owner decision 1-1, V4 doc-vs-code audit row 6) to the text
quoted above. What this module's admin classes do was never in question —
only the requirement's own wording was.*
"""

from __future__ import annotations

import json
import uuid
from urllib.parse import urlencode

import redis
from django import forms
from django.contrib import admin, messages
from django.core.exceptions import PermissionDenied, ValidationError as DjangoValidationError
from django.db import transaction
from django.http import HttpResponseRedirect
from django.template.response import TemplateResponse
from django.urls import path, reverse
from django.utils import timezone

from . import redis_client, registry, store, write_gate
from .models import (
    AccessLog, DecisionOption, DecisionPremise, DecisionRecord, DecisionWorkItem, OutboxEvent, ProjectConfig, ProjectStatusConfig, WebhookFailure, WorkItem, WorkItemArtifact,
    WorkItemArtifactLink, WorkItemComment, WorkItemHistory, WorkItemLink, WorkItemReleaseDetail,
    WorkItemSpecificationLink, WorkItemStoryDetail,
)


def _actor(request) -> str:
    username = getattr(request.user, 'get_username', lambda: None)()
    return username or 'admin-ui'


class GatedAdminMixin:
    """canonical-delivery-state.md REQ-09, "The admin is a person's edit
    interface, so in Jira mode it changes nothing".

    Two things every admin over a work item or one of its children needs,
    and only `WorkItemAdmin` had either of them before v5.2:

    1. **Error on save.** Django's admin machinery has no handling for an
       exception raised out of `save_model`/`save_formset`:
       `ModelAdmin._changeform_view` calls them with no surrounding
       try/except, so a refusal from any admin but `WorkItemAdmin` was an
       unhandled server error — a bare 500, and with DEBUG off, no
       traceback either.
    2. **Error on delete.** A refused delete must show the refusal on the
       delete page or the change list and delete nothing, single or bulk.
       A bulk delete that selects any Jira-mode row is refused WHOLE, its
       local rows included: a half-applied bulk delete is worse than a
       refused one, and the operator can narrow the selection.

    Both are implemented by raising Django's own `ValidationError` from the
    write and catching it in the view that wraps it — `changeform_view`,
    `delete_view` and `changelist_view` (which is where the `delete_selected`
    action runs). Each of those views wraps its call in `transaction.atomic`,
    so by the time the message is flashed nothing has been written.

    The admin reads no mode: `write_gate.route` answers, and in local mode
    every one of these paths saves or deletes exactly as it did (Pass 4
    decision 5.2 — the fields look editable and the refusal comes on
    save; the read-only display is parked)."""

    def gated_project(self, obj) -> str | None:
        """The project whose mode governs this row. Overridden where the
        row reaches its work item by another name."""
        work_item = getattr(obj, 'work_item', None)
        if work_item is not None:
            return work_item.project
        return getattr(obj, 'project', None)

    def _refuse_if_not_recorded(self, obj, what: str) -> None:
        project = self.gated_project(obj)
        if project is None:
            return
        if write_gate.route(project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
            try:
                write_gate.refuse(write_gate.Origins.ADMIN_UI, what)
            except Exception as err:  # noqa: BLE001 - re-raised as the form error the views catch
                _raise_as_form_error(err)

    def _flash(self, request, err: DjangoValidationError, destination: str):
        for message in err.messages:
            messages.error(request, message)
        return HttpResponseRedirect(destination)

    def changeform_view(self, request, object_id=None, form_url='', extra_context=None):
        try:
            return super().changeform_view(request, object_id, form_url, extra_context)
        except DjangoValidationError as err:
            return self._flash(request, err, request.path)

    def delete_view(self, request, object_id, extra_context=None):
        try:
            return super().delete_view(request, object_id, extra_context)
        except DjangoValidationError as err:
            return self._flash(request, err, request.path)

    def changelist_view(self, request, extra_context=None):
        # Where `delete_selected` runs (ModelAdmin.response_action), so where
        # a refused BULK delete has to surface.
        try:
            return super().changelist_view(request, extra_context)
        except DjangoValidationError as err:
            return self._flash(request, err, request.get_full_path())

    def delete_model(self, request, obj):
        """corpus-indexing.md REQ-07: the delete writes an outbox row naming
        the deleted record, in the delete's own transaction, so the index
        learns of it (the row must be written while the object still has its
        key). `store.record_deletion` also stamps the surviving work item(s)
        (both ends of a link, the owning work item of any other record; none
        for a deleted work item) so `/work-items/changes` re-returns them
        (REQ-11); the stamp and the delete share the one transaction."""
        self._refuse_if_not_recorded(obj, 'deleting this row')
        with transaction.atomic():
            store.record_deletion(obj, actor=_actor(request))
            super().delete_model(request, obj)

    def delete_queryset(self, request, queryset):
        """The bulk form of `delete_model`: one `store.record_deletion` per
        row (an outbox row and a stamp of the surviving work item(s) each),
        all in one transaction with the delete; one refused row refuses the
        whole selection."""
        rows = list(queryset)
        for obj in rows:
            self._refuse_if_not_recorded(obj, 'deleting the selected rows (the whole selection is refused)')
        with transaction.atomic():
            for obj in rows:
                store.record_deletion(obj, actor=_actor(request))
            super().delete_queryset(request, queryset)


def _parents_first(items: list) -> list:
    """The selection with every item after any of its ancestors that is also
    selected. A deleted parent is then gone before its children are marked, so
    a child's delete does not roll the parent up to a new status first."""
    selected = {obj.id: obj for obj in items}

    def depth(obj) -> int:
        level, seen, parent_id = 0, set(), obj.parent_id
        while parent_id in selected and parent_id not in seen:
            seen.add(parent_id)
            level += 1
            parent_id = selected[parent_id].parent_id
        return level
    return sorted(items, key=depth)


def _raise_as_form_error(err: Exception):
    """store.py's own exceptions (ValidationError, AssignmentRejectedError,
    DependencyGateError, write_gate.WriteGateRejectedError) all carry a
    `.code`. Re-raised as Django's ValidationError so it carries a type
    WorkItemAdmin.changeform_view (below) specifically catches — Django's
    admin machinery has no handling of its own for an exception raised out
    of save_model(): ModelAdmin._changeform_view calls it with no
    surrounding try/except, so whatever it raises otherwise propagates all
    the way out as an unhandled exception (a bare 500, and one with no
    traceback to go on once DEBUG is off)."""
    raise DjangoValidationError(str(err)) from err


class WorkItemAdminForm(forms.ModelForm):
    """A blank External key must be normalized to NULL before Django's own
    model-level uniqueness check runs (ModelForm._post_clean, during
    form.is_valid(), before save_model is ever reached) — otherwise a
    second work item saved with the field left blank is rejected as a
    duplicate of the first: the browser submits a left-blank TextField as
    '', and '' is a value like any other for a unique constraint, where
    only NULL is guaranteed never to collide with another row. See also
    WorkItem.save(), which applies the same normalization for a write that
    does not go through this form."""

    class Meta:
        model = WorkItem
        fields = '__all__'

    def clean_external_key(self):
        return self.cleaned_data.get('external_key') or None

    def clean_assignee_agent_id(self):
        """BF-065: the store's assignment handler sets an agent assignee but
        has no operation that clears one, so `save_model` cannot apply a
        cleared Agent Assignee. Refused here, as an error on the field,
        rather than dropped from the save without a word. `self.instance`
        is still the stored row at this point: `_post_clean` copies the
        form's values onto it only after the `clean_<field>` methods run."""
        value = self.cleaned_data.get('assignee_agent_id')
        if not value and not self.instance._state.adding and self.instance.assignee_agent_id:
            raise forms.ValidationError(
                'An agent assignee can be changed here but not cleared.', code='assignee_clear_refused')
        return value


NON_GATED_FIELDS = ('display_name', 'description', 'priority', 'writes_files', 'writes_services', 'external_key')


class WorkItemStoryDetailInline(admin.StackedInline):
    """Story schema field contract. Plain ORM-backed inline: the
    Node reference implementation never tracked per-field history for
    story-detail edits either (store.js's history entries are limited to
    `status`/`assignee_agent_id`/`work_item_link`), so this mirrors that
    same scope rather than inventing new tracking that was never part of
    the contract being ported."""

    model = WorkItemStoryDetail
    can_delete = False
    extra = 0


class WorkItemReleaseDetailInline(admin.StackedInline):
    """Release schema field contract. `candidate_sha`/
    `build_identifier`/`preview_url` are rendered but not meant for direct
    hand-editing — they're written by store.record_release_candidate's
    writeback path; left editable here anyway rather than
    read-only, matching WorkItemStoryDetailInline's precedent of not
    inventing field-level history/permission machinery the Node reference
    implementation never had either."""

    model = WorkItemReleaseDetail
    can_delete = False
    extra = 0


class _ReadOnlyLinkInline(admin.TabularInline):
    """canonical-delivery-state.md REQ-09 — read-only, in EVERY mode. These
    two inlines saved through the ORM and so bypassed `store.create_link`
    entirely: no write gate, no history row, no outbound event, local mode
    included. That is the same reasoning `WorkItemCommentInline` and
    `WorkItemArtifactInline` already carried, applied to links; an operator
    adds a link from the link page instead (RELEASE §6)."""

    model = WorkItemLink
    extra = 0
    can_delete = False

    def has_add_permission(self, request, obj=None):
        return False


class WorkItemLinkFromInline(_ReadOnlyLinkInline):
    fk_name = 'from_work_item'
    fields = ('to_work_item', 'link_type', 'created_at')
    readonly_fields = fields
    verbose_name = 'Outgoing link (this item blocks / relates to)'
    verbose_name_plural = 'Outgoing links'


class WorkItemLinkToInline(_ReadOnlyLinkInline):
    fk_name = 'to_work_item'
    fields = ('from_work_item', 'link_type', 'created_at')
    readonly_fields = fields
    verbose_name = 'Incoming link (this item is blocked by / related from)'
    verbose_name_plural = 'Incoming links'


class WorkItemHistoryInline(admin.TabularInline):
    model = WorkItemHistory
    extra = 0
    can_delete = False
    fields = ('field', 'old_value', 'new_value', 'actor', 'occurred_at')
    readonly_fields = fields

    def has_add_permission(self, request, obj=None):
        return False


class WorkItemArtifactInline(admin.TabularInline):
    model = WorkItemArtifact
    extra = 0
    can_delete = False
    fields = ('artifact_type', 'reference', 'created_at')
    readonly_fields = ('created_at',)

    def has_add_permission(self, request, obj=None):
        # Adding an artifact via the inline would bypass store.attach_artifact's
        # outbox-event publication — use the dedicated
        # WorkItemArtifact admin (routes through store.py) to add one.
        return False


class WorkItemCommentInline(admin.TabularInline):
    model = WorkItemComment
    extra = 0
    can_delete = False
    fields = ('author', 'body', 'created_at')
    readonly_fields = fields

    def has_add_permission(self, request, obj=None):
        return False  # see WorkItemArtifactInline's comment — use WorkItemComment admin.


class WorkItemSpecificationLinkInline(admin.StackedInline):
    """work-items.md REQ-01. Read-only for visibility on the work item's
    own change page, same reasoning as WorkItemArtifactInline just above:
    adding/changing it here would bypass store.record_specification_link's
    REQ-04 check and outbox-event publication — use the dedicated
    WorkItemSpecificationLink admin (below), which routes through
    store.py."""

    model = WorkItemSpecificationLink
    can_delete = False
    extra = 0
    fields = ('artifact', 'requirement_id', 'created_at', 'updated_at')
    readonly_fields = fields

    def has_add_permission(self, request, obj=None):
        return False


class WorkItemArtifactLinkInline(admin.TabularInline):
    """work-items.md REQ-02. Same read-only-plus-dedicated-admin split as
    WorkItemArtifactInline."""

    model = WorkItemArtifactLink
    fk_name = 'work_item'
    extra = 0
    can_delete = False
    fields = ('artifact', 'position', 'created_at')
    readonly_fields = fields

    def has_add_permission(self, request, obj=None):
        return False


class AssignedToMeFilter(admin.SimpleListFilter):
    """human-work-items.md REQ-07 — "Assigned to me": every work item whose
    User Assignee is the signed-in user, whatever its status."""
    title = 'Assigned to me'
    parameter_name = 'assigned_to_me'

    def lookups(self, request, model_admin):
        return [('yes', 'Assigned to me')]

    def queryset(self, request, queryset):
        if self.value() == 'yes':
            return queryset.filter(assignee_user=request.user)
        return queryset


class DeletedFilter(admin.SimpleListFilter):
    """BF-042: the list hides a deleted work item by default; "Deleted" shows
    only the deleted ones, which is where an operator finds one to restore."""
    title = 'Deleted'
    parameter_name = 'deleted'

    def lookups(self, request, model_admin):
        return [('yes', 'Deleted')]

    def queryset(self, request, queryset):
        if self.value() == 'yes':
            return queryset.filter(deleted_at__isnull=False)
        return queryset.filter(deleted_at__isnull=True)


# ---------------------------------------------------------------------------
# Dispatch Admission REQ-12: in-flight and held work can be listed
# ---------------------------------------------------------------------------
#
# A read-only page per project over ScrumMaster's flight and hold records
# (`vertair:dispatch:flights:{project}` / `vertair:dispatch:holds:{project}`,
# each one JSON object keyed by work item id; ScrumMaster is their only
# writer) joined with the items Core holds. The page writes nothing, to Redis
# or to Core. It is gated by the admin site's own login and by the work item
# admin's view permission; the admin site has no rule per project, and this
# adds none.

ADMISSION_URL_NAME = 'workitems_workitem_admission'

# A flight ends when a later status row moves its item to one of these
# (the record format's `statusRowId`); until an admission or the next offer
# pass removes the record, a reader can see a flight whose item has finished.
FINISHED_STATUSES = ('done', 'cancelled')


def admission_flights_key(project: str) -> str:
    return f'vertair:dispatch:flights:{registry.normalize_project_name(project)}'


def admission_holds_key(project: str) -> str:
    return f'vertair:dispatch:holds:{registry.normalize_project_name(project)}'


class AdmissionRecordsUnreadable(Exception):
    """Redis did not answer, or answered with something that is not the
    record format. The page then says the records cannot be read, never
    shows empty lists: an empty list would read as "nothing is in flight"."""


def _parse_record_set(raw, key: str) -> dict:
    if raw is None:
        return {}  # A missing key is an empty object.
    try:
        value = json.loads(raw)
    except (TypeError, ValueError) as err:
        raise AdmissionRecordsUnreadable(f'{key} is not JSON') from err
    if not isinstance(value, dict):
        raise AdmissionRecordsUnreadable(f'{key} is not a JSON object')
    return value


def read_admission_records(project: str, client=None) -> tuple[dict, dict]:
    """(flights, holds) for `project`, read in one MGET. Read only."""
    keys = [admission_flights_key(project), admission_holds_key(project)]
    try:
        client = client or redis_client.get_client()
        raw_flights, raw_holds = client.mget(keys)
    except (redis.RedisError, OSError) as err:
        raise AdmissionRecordsUnreadable(str(err)) from err
    return _parse_record_set(raw_flights, keys[0]), _parse_record_set(raw_holds, keys[1])


def _canonical_id(value) -> str | None:
    try:
        return str(uuid.UUID(str(value)))
    except (TypeError, ValueError, AttributeError):
        return None


def _as_dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _as_list(value) -> list:
    return value if isinstance(value, list) else []


def _record_id(key, record: dict) -> str:
    return str(record.get('workItemId') or key)


def _named_ids(flights: dict, holds: dict) -> set[str]:
    """Every work item id the records name: the flights, the held items,
    and each reason's item waited for."""
    ids = set()
    for key, record in flights.items():
        ids.add(_record_id(key, _as_dict(record)))
    for key, record in holds.items():
        record = _as_dict(record)
        ids.add(_record_id(key, record))
        for reason in _as_list(record.get('reasons')):
            reason = _as_dict(reason)
            if reason.get('workItemId'):
                ids.add(str(reason['workItemId']))
            for other in _as_list(reason.get('undeclared')):
                ids.add(str(other))
    return ids


def _load_items(ids) -> dict[str, WorkItem]:
    """The named items, in ONE query, keyed by canonical id. An id that is
    not a UUID cannot name a Core item and is left out of the query."""
    canonical = {c for c in (_canonical_id(i) for i in ids) if c}
    if not canonical:
        return {}
    return {str(item.id): item for item in WorkItem.objects.filter(id__in=canonical)}


def _item_ref(raw_id, items: dict) -> dict:
    """An item as the page names it: its id always, and what Core knows
    of it — or that Core has no such item, or that it has finished."""
    item = items.get(_canonical_id(raw_id))
    return {
        'id': str(raw_id),
        'item': item,
        'missing': item is None,
        'finished': item is not None and item.status in FINISHED_STATUSES,
    }


def _flight_rows(flights: dict, items: dict) -> list[dict]:
    rows = []
    for key, record in flights.items():
        record = _as_dict(record)
        ref = _item_ref(_record_id(key, record), items)
        item = ref['item']
        rows.append({
            **ref,
            'admitted_at': record.get('admittedAt'),
            'published_at': record.get('publishedAt'),
            'dispatch_id': record.get('dispatchId'),
            'writes_files': list(item.writes_files or []) if item else [],
            'writes_services': list(item.writes_services or []) if item else [],
        })
    return sorted(rows, key=lambda r: (str(r['admitted_at'] or ''), r['id']))


def _reason_row(reason, items: dict) -> dict:
    reason = _as_dict(reason)
    files = []
    for entry in _as_list(reason.get('files')):
        entry = _as_dict(entry)
        files.append({'held': entry.get('held'), 'in_flight': entry.get('inFlight')})
    return {
        'kind': reason.get('kind'),
        'waits_for': _item_ref(reason.get('workItemId'), items) if reason.get('workItemId') else None,
        'text': reason.get('text'),
        'blocker_status': reason.get('status'),
        'files': files,
        'services': [str(s) for s in _as_list(reason.get('services'))],
        'undeclared': [str(i) for i in _as_list(reason.get('undeclared'))],
        'build_url': reason.get('buildUrl'),
        # Escaping keeps a record's text out of the markup, not a
        # `javascript:` URL out of an href, so only http(s) is linked.
        'build_url_linkable': str(reason.get('buildUrl') or '').lower().startswith(('http://', 'https://')),
    }


def _hold_rows(holds: dict, items: dict) -> list[dict]:
    rows = []
    for key, record in holds.items():
        record = _as_dict(record)
        ref = _item_ref(_record_id(key, record), items)
        rows.append({
            **ref,
            'priority': ref['item'].priority if ref['item'] else None,
            'held_status': record.get('status'),
            'path': record.get('path'),
            'first_held_at': record.get('firstHeldAt'),
            'reasons': [_reason_row(r, items) for r in _as_list(record.get('reasons'))],
        })
    return sorted(rows, key=lambda r: (str(r['first_held_at'] or ''), r['id']))


def admission_projects() -> list[str]:
    """The projects the page offers, in their normalized form."""
    names = set(WorkItem.objects.values_list('project', flat=True).distinct())
    names.update(ProjectConfig.objects.values_list('project', flat=True))
    return sorted({registry.normalize_project_name(n) for n in names if n})


def admission_url(project: str | None = None) -> str:
    url = reverse(f'admin:{ADMISSION_URL_NAME}')
    if project:
        url += '?' + urlencode({'project': registry.normalize_project_name(project)})
    return url


class AdmissionPageLinkFilter(admin.SimpleListFilter):
    """The work item list's link to the admission page, one choice per
    project. It filters nothing: each choice is a link to the page, not a
    query string on the list."""
    title = 'in-flight and held work'
    parameter_name = 'admission_page'

    def lookups(self, request, model_admin):
        return [(p, p) for p in admission_projects()]

    def queryset(self, request, queryset):
        return queryset

    def choices(self, changelist):
        for value, label in self.lookup_choices:
            yield {'selected': False, 'query_string': admission_url(value), 'display': label}


@admin.register(WorkItem)
class WorkItemAdmin(GatedAdminMixin, admin.ModelAdmin):
    list_display = ('display_name', 'type', 'project', 'status', 'assignee_agent_id', 'assignee_user', 'priority',
                    'external_key', 'updated_at')
    list_filter = (AssignedToMeFilter, DeletedFilter, 'project', 'type', 'status', AdmissionPageLinkFilter)
    actions = ['restore_selected']
    list_select_related = ('assignee_user',)
    search_fields = ('=id', 'external_key', 'display_name', 'description')
    readonly_fields = ('created_at', 'updated_at')
    form = WorkItemAdminForm
    inlines = [WorkItemStoryDetailInline, WorkItemReleaseDetailInline, WorkItemLinkFromInline, WorkItemLinkToInline,
               WorkItemArtifactInline, WorkItemCommentInline, WorkItemHistoryInline,
               WorkItemSpecificationLinkInline, WorkItemArtifactLinkInline]
    fields = ('id', 'project', 'type', 'display_name', 'description', 'status', 'assignee_agent_id',
               'assignee_user', 'priority', 'writes_files', 'writes_services', 'parent', 'external_key', 'created_at', 'updated_at')

    def get_urls(self):
        # Ahead of the inherited `<path:object_id>/` change view, which
        # would otherwise take `admission/` as an object id.
        page = path('admission/', self.admin_site.admin_view(self.admission_view), name=ADMISSION_URL_NAME)
        return [page] + super().get_urls()

    def admission_view(self, request):
        """Dispatch Admission REQ-12. `admin_view` supplies the admin
        site's login; the work item view permission is checked here."""
        if not self.has_view_permission(request):
            raise PermissionDenied
        raw_project = (request.GET.get('project') or '').strip()
        project = registry.normalize_project_name(raw_project) if raw_project else None
        context = {
            **self.admin_site.each_context(request),
            'opts': self.model._meta,
            'title': f'In-flight and held work: {project}' if project else 'In-flight and held work',
            'projects': admission_projects(),
            'project': project,
            'unreadable': False,
            'flights': [],
            'holds': [],
        }
        if project:
            try:
                flights, holds = read_admission_records(project)
            except AdmissionRecordsUnreadable:
                context['unreadable'] = True
            else:
                items = _load_items(_named_ids(flights, holds))
                context['flights'] = _flight_rows(flights, items)
                context['holds'] = _hold_rows(holds, items)
        return TemplateResponse(request, 'admin/workitems/admission.html', context)

    def get_inlines(self, request, obj):
        """WorkItemStoryDetail/WorkItemReleaseDetail are 1:1 child tables
        keyed by the PARENT's own primary key (OneToOneField(primary_key=
        True)) — and this admin's `id` field is human-editable on add
        (models.py: "a human-admin UX convenience," not a relaxation of
        that rule). Those two facts don't compose: Django's `_changeform_view`
        builds every inline formset from `form.instance` BEFORE
        `form.is_valid()` runs, so each inline's hidden pk_field bakes in
        the PARENT's pre-validation random-default id — never whatever a
        human types into the visible `id` field. The mismatch (or, when
        the hidden field is simply omitted, a silent `None`) corrupts
        `form.instance.id` by the time `save_model` runs, so the work item
        gets created under the WRONG id entirely, silently.
        Story/Release detail can only be added correctly once the object
        already has a real, saved pk (i.e., on the change/edit form, where
        `_create_formsets` builds inlines from an existing `obj` and there
        is no pre/post-validation id mismatch) — so they're hidden here on
        add. WorkItemSpecificationLinkInline has the exact same shape
        (OneToOneField(primary_key=True) to WorkItem) and is hidden on add
        for the identical reason. Every other inline here (links, artifacts,
        artifact links, comments, history) is a normal FK, not a same-table
        pk, and unaffected."""
        if obj is None:
            return [i for i in self.inlines
                    if i not in (WorkItemStoryDetailInline, WorkItemReleaseDetailInline, WorkItemSpecificationLinkInline)]
        return self.inlines

    # ------------------------------------------------------------------
    # BF-042: the delete marks the item and keeps its row
    # ------------------------------------------------------------------

    def get_queryset(self, request):
        # Every row, deleted ones included: `DeletedFilter` decides what the
        # list shows, and a deleted item's page must still open.
        queryset = WorkItem.all_objects.get_queryset()
        ordering = self.get_ordering(request)
        return queryset.order_by(*ordering) if ordering else queryset

    def has_change_permission(self, request, obj=None):
        # A deleted item's page opens read-only, with its history and comments.
        if obj is not None and obj.deleted_at is not None:
            return False
        return super().has_change_permission(request, obj)

    def has_delete_permission(self, request, obj=None):
        if obj is not None and obj.deleted_at is not None:
            return False
        return super().has_delete_permission(request, obj)

    def get_inline_instances(self, request, obj=None):
        instances = super().get_inline_instances(request, obj)
        if obj is not None and obj.deleted_at is not None:
            for inline in instances:
                inline.has_add_permission = lambda *args, **kwargs: False
                inline.has_change_permission = lambda *args, **kwargs: False
                inline.has_delete_permission = lambda *args, **kwargs: False
        return instances

    def get_deleted_objects(self, objs, request):
        """Django's confirmation page lists each related row as "will be
        deleted", and it refuses outright on the `PROTECT` keys of decision
        links and pass records. Nothing but the work items changes, so the
        page names only them."""
        objs = list(objs)
        named = [f'{WorkItem._meta.verbose_name.capitalize()}: {obj}' for obj in objs]
        model_count = {WorkItem._meta.verbose_name_plural: len(objs)} if objs else {}
        perms_needed = set() if self.has_delete_permission(request) else {WorkItem._meta.verbose_name}
        return named, model_count, perms_needed, []

    def delete_model(self, request, obj):
        """Marks the item deleted (`store.mark_work_item_deleted`), which also
        writes `store.record_deletion`'s outbox row and stamps; it never calls
        Django's delete."""
        self._mark_deleted(request, [obj], 'deleting this row')

    def delete_queryset(self, request, queryset):
        """The bulk form of `delete_model`. One refused item refuses the whole
        selection, and nothing is marked."""
        self._mark_deleted(request, list(queryset),
                           'deleting the selected rows (the whole selection is refused)')

    def _mark_deleted(self, request, items, what: str) -> None:
        for obj in items:
            self._refuse_if_not_recorded(obj, what)
        problems = self._delete_refusals(items)
        if problems:
            raise DjangoValidationError(problems)
        actor = _actor(request)
        with transaction.atomic():
            for obj in _parents_first(items):
                try:
                    store.mark_work_item_deleted(obj.id, actor=actor)
                except store.ValidationError as err:
                    _raise_as_form_error(err)

    @staticmethod
    def _delete_refusals(items) -> list[str]:
        """Why these items cannot be deleted together; empty when they can.
        An item in flight must be cancelled first, and when a project's flight
        records cannot be read, its items are refused for that reason. An item
        with a child that is not deleted is refused, unless the child is in the
        same selection. An item that is only held may be deleted: ScrumMaster
        drops the hold when Core no longer returns the item."""
        problems = []
        by_project: dict[str, list[WorkItem]] = {}
        for obj in items:
            by_project.setdefault(obj.project, []).append(obj)
        for project, members in by_project.items():
            try:
                flights, _holds = read_admission_records(project)
            except AdmissionRecordsUnreadable:
                names = ', '.join(f'"{obj.display_name}"' for obj in members)
                problems.append(f'The in-flight records of project {project} cannot be read, so it cannot be '
                                f'shown that {names} is not in flight. Nothing was deleted.')
                continue
            in_flight = {_canonical_id(_record_id(key, _as_dict(record))) for key, record in flights.items()}
            for obj in members:
                if str(obj.id) in in_flight:
                    problems.append(f'Work item "{obj.display_name}" ({obj.id}) is in flight. Cancel the work '
                                    'first, then delete it. Nothing was deleted.')
        selected = {obj.id for obj in items}
        children = WorkItem.objects.filter(parent_id__in=selected).exclude(id__in=selected).order_by('created_at')
        named: dict = {}
        for child in children:
            named.setdefault(child.parent_id, []).append(f'"{child.display_name}" ({child.id})')
        for obj in items:
            if obj.id in named:
                problems.append(f'Work item "{obj.display_name}" ({obj.id}) has children that are not deleted: '
                                f'{", ".join(named[obj.id])}. Delete them first, or select them too. '
                                'Nothing was deleted.')
        return problems

    @admin.action(permissions=['change'], description='Restore the selected deleted work items')
    def restore_selected(self, request, queryset):
        """BF-042: clears the mark (`store.restore_work_item`). The same
        refusal in a mode where Core does not own work items applies, and one
        refused item refuses the whole selection."""
        items = list(queryset)
        for obj in items:
            self._refuse_if_not_recorded(obj, 'restoring the selected rows (the whole selection is refused)')
        actor = _actor(request)
        with transaction.atomic():
            for obj in items:
                try:
                    store.restore_work_item(obj.id, actor=actor)
                except store.ValidationError as err:
                    _raise_as_form_error(err)
        self.message_user(request, f'Restored {len(items)} work item(s).', messages.SUCCESS)

    def get_readonly_fields(self, request, obj=None):
        """canonical-delivery-state.md REQ-09 — the 2026-09-07 Jira-mode
        rule that rendered `status` and `assignee_agent_id` read-only is
        GONE, with the `get_mode` call behind it. The admin reads no mode:
        in Jira mode every change is refused on save, not hidden before it
        (Pass 4 decision 5.2), and showing a subset of the fields read-only
        while every other field is refused anyway was the worse of the two
        (showing them all read-only up front is parked:
        `parking-lot/remote-mode-admin-read-only-display.md`). This also
        supersedes `internal-work-item-service.md` REQ-08's "render
        read-only in Jira mode"."""
        ro = list(self.readonly_fields)
        if obj is not None:
            # Canonical identity is never reissued once created.
            ro = ['id'] + ro
        return ro

    def save_model(self, request, obj, form, change):
        actor = _actor(request)

        if not change:
            self._create(request, obj, form, actor)
            return

        changed = set(form.changed_data)
        try:
            # Every other admin write to a Jira-mode work item is refused
            # too, not only the gated fields (REQ-09): `transition_status`
            # and `assign_work_item` ask the router themselves, but the
            # non-gated edit below is a raw ORM save with no handler to ask
            # for it.
            non_gated_changed = changed.intersection(NON_GATED_FIELDS + ('parent',))
            if non_gated_changed:
                self._refuse_if_not_recorded(obj, 'editing a work item')

            # The form's values for the non-gated fields, taken before any
            # step below: the gated steps return a fresh database read, and
            # `_copy_fields` overwrites every field on `obj` with it.
            submitted = {f: getattr(obj, 'parent_id' if f == 'parent' else f) for f in non_gated_changed}

            # The assignee goes first, so a transition to `ready` sees it.
            new_status, new_assignee = obj.status, obj.assignee_agent_id
            new_user = obj.assignee_user.get_username() if obj.assignee_user_id else None
            if 'assignee_agent_id' in changed and new_assignee:
                updated = store.assign_work_item(obj.pk, new_assignee, actor=actor, origin=write_gate.Origins.ADMIN_UI)
                self._copy_fields(obj, updated)
            # human-work-items.md REQ-04: the User Assignee, set or cleared
            # through the store's assignment handler — a clear included, so
            # it is validated, recorded in history and announced like a set.
            if 'assignee_user' in changed:
                updated = store.assign_work_item(obj.pk, user=new_user, actor=actor,
                                                 origin=write_gate.Origins.ADMIN_UI)
                self._copy_fields(obj, updated)
            if 'status' in changed:
                updated = store.transition_status(obj.pk, new_status, actor=actor, origin=write_gate.Origins.ADMIN_UI)
                self._copy_fields(obj, updated)

            if non_gated_changed:
                for f, value in submitted.items():
                    setattr(obj, 'parent_id' if f == 'parent' else f, value)
                self._apply_non_gated_edit(obj, non_gated_changed, actor)
        except DjangoValidationError:
            raise
        except Exception as err:
            _raise_as_form_error(err)

    def save_formset(self, request, form, formset, change):
        """The story- and release-detail inlines are edited through here,
        and they are plain ORM saves. REQ-09 refuses them in Jira mode like
        any other admin write to the item (no inline on this page offers
        delete any more, now that the two link inlines are read-only)."""
        self._refuse_if_not_recorded(form.instance, 'editing a work item\'s detail')
        super().save_formset(request, form, formset, change)

    def _create(self, request, obj, form, actor):
        payload = {
            'id': obj.id or uuid.uuid4(),
            'project': obj.project,
            'type': obj.type,
            'displayName': obj.display_name,
            'description': obj.description,
            'status': obj.status or 'proposed',
            'priority': obj.priority if obj.priority is not None else 0,
            'assigneeAgentId': obj.assignee_agent_id,
            'assigneeUser': obj.assignee_user.get_username() if obj.assignee_user_id else None,
            'parentId': obj.parent_id,
            'writesFiles': obj.writes_files,
            'writesServices': obj.writes_services,
            'externalKey': obj.external_key,
        }
        try:
            created = store.create_work_item(payload, actor=actor, origin=write_gate.Origins.ADMIN_UI)
        except Exception as err:
            _raise_as_form_error(err)
            return
        self._copy_fields(obj, created)

    @staticmethod
    def _copy_fields(obj, source: WorkItem) -> None:
        for f in ('id', 'external_key', 'type', 'display_name', 'description', 'status', 'assignee_agent_id',
                  'assignee_user_id', 'priority', 'writes_files', 'writes_services', 'parent_id', 'project', 'created_at', 'updated_at'):
            setattr(obj, f, getattr(source, f))

    @staticmethod
    def _apply_non_gated_edit(obj: WorkItem, changed_fields, actor: str) -> None:
        """Every such write must still be recorded in the
        append-only history, and must still produce an outbound event,
        so it remains visible to the rest of the platform after the fact
        even though the request itself did not arrive as a Streams
        command. Applies to any admin write, not only the gated
        fields — display_name/description/priority/writes_files/
        writes_services/external_key/parent are not individually tracked
        in work_item_history (mirroring store.js's own scope, which never
        tracked these either), but an outbound event still fires so a
        subscriber sees the change."""
        with transaction.atomic():
            obj.updated_at = timezone.now()
            update_fields = list(changed_fields) + ['updated_at']
            # `parent` is the ORM accessor; the DB column is `parent_id`.
            update_fields = ['parent_id' if f == 'parent' else f for f in update_fields]
            obj.save(update_fields=update_fields)
            store.write_outbox_event(
                project=obj.project, event_type='work_item.updated', work_item_id=obj.id,
                payload={'id': str(obj.id), 'changed': sorted(changed_fields)},
            )


@admin.register(WorkItemLink)
class WorkItemLinkAdmin(GatedAdminMixin, admin.ModelAdmin):
    list_display = ('from_work_item', 'link_type', 'to_work_item', 'created_at')
    autocomplete_fields = ('from_work_item', 'to_work_item')
    readonly_fields = ('created_at',)

    def gated_project(self, obj):
        return obj.from_work_item.project if obj.from_work_item_id else None

    def has_change_permission(self, request, obj=None):
        """canonical-delivery-state.md REQ-09 — an edit is refused, in
        every mode. The dependency graph's contract has no "edit a link"
        concept: a link is created or it isn't, `create_link` is store.py's
        only mutator, and the change form here saved through the ORM past
        it. So a link is created only through `save_model`'s add path, and
        this page is add/delete/view."""
        return False

    def save_model(self, request, obj, form, change):
        try:
            result = store.create_link(obj.from_work_item_id, obj.to_work_item_id, obj.link_type,
                                        actor=_actor(request), origin=write_gate.Origins.ADMIN_UI)
        except Exception as err:
            _raise_as_form_error(err)
            return
        obj.id = uuid.UUID(result['id'])
        if result.get('deduped'):
            messages.info(request, 'An identical link already existed — no duplicate was created.')


@admin.register(WorkItemArtifact)
class WorkItemArtifactAdmin(GatedAdminMixin, admin.ModelAdmin):
    list_display = ('work_item', 'artifact_type', 'reference', 'created_at')
    autocomplete_fields = ('work_item',)
    readonly_fields = ('created_at',)

    def save_model(self, request, obj, form, change):
        # An association is not one of the router's five kinds of write
        # (Jira carries no field for one), so there is no handler to ask
        # for it — REQ-09 refuses it here instead, as it does every other
        # admin write to a Jira-mode work item.
        self._refuse_if_not_recorded(obj, 'attaching an artifact association')
        if change:
            obj.save()
            return
        try:
            result = store.attach_artifact(obj.work_item_id, obj.artifact_type, obj.reference, actor=_actor(request))
        except Exception as err:
            _raise_as_form_error(err)
            return
        obj.id = uuid.UUID(result['id'])

    def has_change_permission(self, request, obj=None):
        return False  # artifacts are immutable associations once recorded.


@admin.register(WorkItemSpecificationLink)
class WorkItemSpecificationLinkAdmin(GatedAdminMixin, admin.ModelAdmin):
    """work-items.md REQ-01/REQ-03 — where a human links a story (or any
    work item) to the requirement it was created to satisfy. A direct
    write, same as WorkItemArtifactAdmin/WorkItemCommentAdmin just above:
    REQ-03's Streams-only rule ("whether the caller is a human-facing
    interface or an agent") is written for the internal-work-item-service.md
    REQ-08 carve-out this admin already operates under for every other
    field — no agent is a party to an admin-UI write, so REQ-08 governs
    here, not REQ-03. See this module's own top-of-file comment and the
    build report for the fuller account of that tension.

    `artifact` uses raw_id_fields rather than autocomplete_fields: the
    Artifact admin (a different app, out of this track's ownership) has no
    search_fields configured, which autocomplete_fields requires.
    save_model still runs store.record_specification_link's REQ-04 check
    on this path (the instance's own admin form validation already
    enforces it too, since `artifact` is a real ForeignKey — this call is
    the belt to that form-level braces, and the same call every other
    write path uses)."""

    list_display = ('work_item', 'artifact', 'requirement_id', 'updated_at')
    autocomplete_fields = ('work_item',)
    raw_id_fields = ('artifact',)
    readonly_fields = ('created_at', 'updated_at')

    def save_model(self, request, obj, form, change):
        self._refuse_if_not_recorded(obj, 'recording a specification link')
        try:
            store.record_specification_link(obj.work_item_id, obj.artifact_id, obj.requirement_id, actor=_actor(request))
        except Exception as err:
            _raise_as_form_error(err)


@admin.register(WorkItemArtifactLink)
class WorkItemArtifactLinkAdmin(GatedAdminMixin, admin.ModelAdmin):
    """work-items.md REQ-02/REQ-03 — where a human links an artifact that
    informs a work item. Same direct-write pattern and same REQ-03/REQ-08
    reasoning as WorkItemSpecificationLinkAdmin above.

    No dedupe-message branch here (contrast WorkItemLinkAdmin above, which
    has one for its own idempotent create_link): WorkItemArtifactLink's
    (work_item, artifact) UniqueConstraint makes Django's ModelForm reject
    a duplicate submission during form validation, before save_model ever
    runs — confirmed by test_work_item_references_admin.py's own dedupe
    test, which observes a 200-with-form-error, never save_model's
    `deduped` branch. store.add_artifact_link's own idempotent-redelivery
    behavior still matters on the Streams command path (command_consumer.py),
    which has no ModelForm to validate against."""

    list_display = ('work_item', 'artifact', 'position', 'created_at')
    autocomplete_fields = ('work_item',)
    raw_id_fields = ('artifact',)
    readonly_fields = ('position', 'created_at')

    def save_model(self, request, obj, form, change):
        self._refuse_if_not_recorded(obj, 'adding an artifact link')
        if change:
            obj.save()
            return
        try:
            result = store.add_artifact_link(obj.work_item_id, obj.artifact_id, actor=_actor(request))
        except Exception as err:
            _raise_as_form_error(err)
            return
        obj.id = uuid.UUID(result['id'])
        obj.position = result['position']

    def has_change_permission(self, request, obj=None):
        return False  # artifact links are immutable associations once recorded, same as WorkItemArtifactAdmin.


@admin.register(WorkItemComment)
class WorkItemCommentAdmin(GatedAdminMixin, admin.ModelAdmin):
    list_display = ('work_item', 'author', 'created_at')
    autocomplete_fields = ('work_item',)
    readonly_fields = ('created_at', 'source_message_id')

    def save_model(self, request, obj, form, change):
        if change:
            obj.save()
            return
        try:
            # REQ-09 — `ADMIN_UI`, which this admin did not pass before
            # v5.2. The comment path is the one place a comment's write
            # differs by mode, and without the origin it could not tell a
            # person's comment from a machine's: in a Jira-mode project a
            # person comments in Jira, so `route` refuses this one.
            comment = store.append_comment(
                obj.work_item_id, obj.author or _actor(request), obj.body,
                reference_file=obj.reference_file, reference_function=obj.reference_function,
                origin=write_gate.Origins.ADMIN_UI,
            )
        except Exception as err:
            _raise_as_form_error(err)
            return
        obj.id = uuid.UUID(comment['id'])

    def has_change_permission(self, request, obj=None):
        return False  # comments are append-only, same as history.


@admin.register(WorkItemHistory)
class WorkItemHistoryAdmin(admin.ModelAdmin):
    """Append-only. No add/change/delete — this is a read-only
    audit view, matching store.py never issuing UPDATE/DELETE against this
    table."""

    list_display = ('work_item', 'field', 'old_value', 'new_value', 'actor', 'occurred_at')
    list_filter = ('field',)
    search_fields = ('=work_item__id', 'actor')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


class _ReadOnlyDecisionInline(admin.TabularInline):
    """decision-records.md REQ-12: a row of a decision record, shown on the
    record's page and never offered for add, change or delete."""

    extra = 0
    can_delete = False

    def has_add_permission(self, request, obj=None):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


class DecisionPremiseInline(_ReadOnlyDecisionInline):
    model = DecisionPremise
    fields = ('position', 'kind', 'statement', 'binding')


class DecisionOptionInline(_ReadOnlyDecisionInline):
    model = DecisionOption
    fields = ('number', 'what_happens', 'example', 'cost')


class DecisionWorkItemInline(_ReadOnlyDecisionInline):
    model = DecisionWorkItem
    fields = ('work_item',)


@admin.register(DecisionRecord)
class DecisionRecordAdmin(admin.ModelAdmin):
    """decision-records.md REQ-12: where a person sees what was decided and
    against what. A plain ModelAdmin with add, change and delete all false,
    as WorkItemHistoryAdmin: a record is written only by the `recordDecision`
    command (REQ-07) and never changed (REQ-08). With view permission Django
    still serves a read-only page at `/change/`; there is no form on it."""

    list_display = ('id', 'project', 'question', 'menu_pick_number', 'chosen_option_number', 'decided_by',
                    'decided_at', 'recorded_at')
    list_filter = ('project',)
    search_fields = ('=id', 'question', 'decided_by')
    ordering = ('-decided_at',)
    inlines = (DecisionPremiseInline, DecisionOptionInline, DecisionWorkItemInline)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(OutboxEvent)
class OutboxEventAdmin(admin.ModelAdmin):
    """Operational visibility into the transactional outbox — whether
    the relay (`python manage.py relay`) is keeping up. Read-only: rows are
    written exclusively by store.py inside the same transaction as the
    write they describe, and marked published by the relay process.

    The table is also the durable history of every announcement V4's
    artifact ingress and librarian make (durable-artifact-event-history.md
    REQ-06), so it cannot be deleted from here either, and the destination
    stream is shown and filterable to tell an announcement row (which names
    its stream) from a work-item row (which names none)."""

    list_display = ('event_type', 'project', 'stream', 'work_item_id', 'created_at', 'published_at')
    list_filter = ('project', 'event_type', 'stream')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(AccessLog)
class AccessLogAdmin(admin.ModelAdmin):
    """Read access must be recorded in the service's own API/access
    logs. Read-only audit view."""

    list_display = ('operation', 'project', 'work_item_id', 'actor', 'occurred_at')
    list_filter = ('operation', 'project')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(WebhookFailure)
class WebhookFailureAdmin(admin.ModelAdmin):
    """Operator-visible record of a Jira-originated
    webhook event rejected by validation. Read-only except for delete, so
    an operator can clear entries once investigated."""

    list_display = ('project', 'work_item_id', 'external_key', 'reason', 'occurred_at')
    list_filter = ('project',)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False


@admin.register(ProjectConfig)
class ProjectConfigAdmin(admin.ModelAdmin):
    """Mode selection, **read-only from v5.2** (canonical-delivery-state.md
    REQ-10; Shovel Ready Pass 5, decision 6.2).

    Up to v5.1 this was plain CRUD over the row that decides a project's
    mode, described as an operational escape hatch. It is not one any more:
    switching a project to Jira mode without pushing its work items into
    Jira leaves `core` holding items no Jira issue corresponds to, and
    every write for them routed at an empty tracker. So `mode` and
    `jira_project_key` are read-only on ADD as well as on change, and no
    row is deleted here, because a project with no row is local mode by
    definition (`models.py`) — deleting the row of a Jira-mode project
    would switch it back with no `disconnect_jira` and no record of it.

    The two management commands are the only paths that change a project's
    mode: `connect_jira <project> <jira-key>`, which refuses unless the
    credentials, the field ids and the webhook's events are all in place
    and no Release is open, pushes every keyless work item into Jira,
    re-syncs each keyed item's status and Blocks links, and only then
    switches; and `disconnect_jira <project>`, which switches back and
    makes no Jira write. Both are run with ScrumMaster stopped and the
    project otherwise left alone.

    An add form therefore creates a LOCAL row with no key — which is what a
    project's first row always was — and the row's own project name and
    timestamps are all this admin still writes."""

    # `automatic_collaboration` (automatic-collaboration.md REQ-03) is the one
    # field here a person edits: it is not in `_ALWAYS_READONLY`.
    list_display = ('project', 'mode', 'jira_project_key', 'automatic_collaboration', 'updated_at')
    _ALWAYS_READONLY = ('mode', 'jira_project_key', 'created_at', 'updated_at')
    readonly_fields = _ALWAYS_READONLY

    def get_readonly_fields(self, request, obj=None):
        # `obj is None` is the ADD form, which Django otherwise renders with
        # every field editable — REQ-10 requires the two mode fields
        # read-only there too, so a new row cannot be created straight into
        # Jira mode.
        return self._ALWAYS_READONLY

    def has_delete_permission(self, request, obj=None):
        """No row is deleted through this admin, single or bulk: Django
        hides the delete button and drops `delete_selected` from the action
        list when this is False, so the refusal is visible rather than a
        rejection on submit."""
        return False

    def delete_model(self, request, obj):
        _raise_as_form_error(write_gate.WriteGateRejectedError(
            'a ProjectConfig row is not deleted through the admin — a project with no row is in local '
            'mode, so deleting one would switch its project back with no disconnect_jira; run '
            'disconnect_jira instead'
        ))

    def delete_queryset(self, request, queryset):
        """Belt to `has_delete_permission`'s braces, for a caller that
        reaches the model admin directly rather than through the change
        list. A selection containing any Jira-mode row is refused WHOLE,
        its local rows included, as every other bulk delete in this module
        is (REQ-09)."""
        self.delete_model(request, None)


@admin.register(ProjectStatusConfig)
class ProjectStatusConfigAdmin(admin.ModelAdmin):
    list_display = ('project', 'status', 'baseline_status', 'jira_status_name')
    list_filter = ('project',)
