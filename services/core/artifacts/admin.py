"""
The upload surface — artifact-ingress.md REQ-01, REQ-04.

Upload is the Django Admin Panel and nothing else (product owner,
September 20, 2026). Humans upload; agents never do (PRD §3). The recorded
actor is the logged-in admin user, so there is no self-declared actor
header to trust and no unauthenticated upload endpoint to protect — the
``@csrf_exempt`` ``/admin/work-items`` HTTP handlers in ``workitems/views.py``
are deliberately NOT the pattern followed here.

Adding an artifact uploads it. Re-uploading is editing the existing record
and choosing a new file (REQ-04): same id, same path, new bytes.

**No validation of the file itself.** No extension check, no MIME check,
no content check, no validator on the field and no size limit beyond
Django's defaults. "Any file MUST be accepted whatever its type, size
class or content, with no metadata supplied alongside it" (REQ-01).

**Except a git-portion document** (v8.0 Agent Document Access, §4 error and
edge cases; I-1). A record whose ``source`` is ``git`` reads ``main``'s bytes
in the library's git repository, and ``main`` is written only by the
library's merge. A re-upload of one is refused, naming the working tree, and
the record and its bytes are left as they were.

**The governing PRD** (Governing PRD Link REQ-05, REQ-06) is a choice of the
library's Major-version PRDs by path. The form refuses what the metadata call
refuses, in the same words, before anything is written.
"""

from __future__ import annotations

import os

from django import forms
from django.contrib import admin
from django.db import models, transaction
from django.utils import timezone

from . import events, storage
from .models import (PRD_TYPE, SOURCE_GIT, UNSET, Artifact, ArtifactAccessLog, ArtifactSupersession, DocumentType,
                     MetadataRefused, apply_metadata, check_governing_prd, lock_records)

GIT_REUPLOAD_REFUSAL = (
    "This document is in the library's git portion: Core serves the bytes on main. Change it in the "
    "library's working tree and merge it to main; a re-upload here is refused."
)


STORED_FILE_LINK_REFUSAL = (
    'The stored file, or its directory, is a symbolic link or not a regular file; a re-upload would write '
    'through it, so it is refused. Restore the stored file first.'
)


def _actor(request) -> str:
    username = getattr(request.user, 'get_username', lambda: None)()
    return username or 'admin-ui'


class GoverningPrdField(forms.ModelChoiceField):
    def label_from_instance(self, obj):
        return obj.path


class ArtifactAdminForm(forms.ModelForm):
    """Refuses a re-upload of a ``source`` ``git`` record before anything
    is written (I-1), and a re-upload over a stored file that resolves
    through a symbolic link (§4 Security; row 36). The second check names
    the refusal; the write itself (``ArtifactFileStorage._save``) follows no
    link whatever happens after it.

    A type or governing PRD the metadata call would refuse is refused here
    too, on the field (Governing PRD Link REQ-05, REQ-06). The two records are
    locked for it, and stay locked until the change view's transaction ends,
    so what was checked is what ``save_model`` writes."""

    # The governing PRD the form changes the link to, for ``apply_metadata``.
    governing_prd = UNSET

    def clean(self):
        cleaned = super().clean()
        if self.instance.pk and 'file' in self.changed_data:
            if self.instance.source == SOURCE_GIT:
                self.add_error('file', GIT_REUPLOAD_REFUSAL)
            else:
                reason = _stored_file_refusal(self.instance.pk)
                if reason is not None:
                    self.add_error('file', reason)
        if self.instance.pk and not {'document_type', 'governing_prd'} & set(self.errors):
            self._check_governing_prd(cleaned)
        return cleaned

    def _get_validation_exclusions(self):
        # The form's type and PRD are not a pair the record will hold: a retype
        # posts the stored PRD, which it then clears. ``clean`` checks what
        # will be written, so ck_artifact_governing_prd is not checked here.
        return super()._get_validation_exclusions() | {'governing_prd'}

    def _check_governing_prd(self, cleaned):
        chosen = cleaned.get('governing_prd')
        with transaction.atomic():
            records = lock_records([self.instance.pk, chosen.pk if chosen is not None else None])
            stored = records.get(self.instance.pk)
            if stored is None:
                return  # the add form: there is no record yet
            new_type = stored.document_type_id
            if self.retypes():
                new_type = cleaned['document_type'].pk if cleaned['document_type'] is not None else None
            # A form that does not post the field leaves the link as it is, and
            # so does one that posts the stored PRD: a retype then clears it.
            if 'governing_prd' in self.data:
                chosen_id = chosen.pk if chosen is not None else None
                if chosen_id != stored.governing_prd_id:
                    self.governing_prd = chosen_id
            try:
                check_governing_prd(stored, new_type, self.governing_prd, records)
            except MetadataRefused as err:
                self.add_error('document_type' if err.http_status == 409 else 'governing_prd', str(err))

    def retypes(self) -> bool:
        """Whether the form changes the type. One that does not post the type
        field (a script re-uploading the file) leaves the type as it is, not
        removes it."""
        return 'document_type' in self.changed_data and 'document_type' in self.data


def _stored_file_refusal(artifact_id) -> str | None:
    """Why a re-upload may not write the artifact's stored file, or None. A
    missing file may be written again."""
    try:
        os.close(storage.open_stored_file(storage.artifact_relative_path(artifact_id)))
    except FileNotFoundError:
        return None
    except storage.NotAStoredFile:
        return STORED_FILE_LINK_REFUSAL
    return None


@admin.register(Artifact)
class ArtifactAdmin(admin.ModelAdmin):
    form = ArtifactAdminForm
    list_display = ('id', 'original_filename', 'path', 'source', 'uploaded_by', 'created_at', 'updated_at')
    ordering = ('-created_at',)
    readonly_fields = ('id', 'path', 'source', 'uploaded_by', 'created_at', 'updated_at', 'status', 'latest_commit',
                       'supersedes_list', 'superseded_by_list')

    # Django's form-level FileField refuses a zero-byte upload outright
    # ("The submitted file is empty."). That is a judgement about the
    # file's contents, and REQ-01 admits any file whatever its content —
    # an empty file is a file. `allow_empty_file` turns the check off. It
    # is the only adjustment this app makes to Django's file handling;
    # nothing here adds a check of its own.
    formfield_overrides = {
        models.FileField: {'allow_empty_file': True},
    }

    def get_fields(self, request, obj=None):
        if obj is None:
            # An upload requires the file and nothing else (REQ-01); the
            # rest is assigned by the service and has no value to show yet.
            return ('file', 'original_filename')
        # The type is a single choice from Core's valid-types table (REQ-08).
        # So is a Feature Specification's governing PRD.
        # The status and the supersession links are shown, not edited here: they are set
        # through the authenticated call (REQ-04, REQ-05).
        return ('file', 'original_filename', 'document_type', 'governing_prd', 'status', 'latest_commit', 'supersedes_list',
                'superseded_by_list', 'id', 'path', 'source', 'uploaded_by', 'created_at', 'updated_at')

    def formfield_for_foreignkey(self, db_field, request, **kwargs):
        if db_field.name == 'governing_prd':
            kwargs.update(form_class=GoverningPrdField,
                          queryset=Artifact.objects.filter(document_type=PRD_TYPE).order_by('file'))
        return super().formfield_for_foreignkey(db_field, request, **kwargs)

    def formfield_for_dbfield(self, db_field, request, **kwargs):
        field = super().formfield_for_dbfield(db_field, request, **kwargs)
        if db_field.name == 'governing_prd':
            # The choice names a document; it does not add or edit one.
            field.widget.can_add_related = field.widget.can_change_related = field.widget.can_view_related = False
        return field

    @admin.display(description='Supersedes')
    def supersedes_list(self, obj):
        return ', '.join(str(l.superseded_id) for l in obj.supersedes_links.order_by('id')) or '-'

    @admin.display(description='Superseded by')
    def superseded_by_list(self, obj):
        return ', '.join(str(l.superseding_id) for l in obj.superseded_by_links.order_by('id')) or '-'

    def has_delete_permission(self, request, obj=None):
        """V4 specifies no artifact deletion, and Django's default delete
        would remove the record while leaving the file on the volume —
        exactly the record/filesystem disagreement PRD §8 rules out. Off
        until deletion is specified."""
        return False

    def save_model(self, request, obj, form, change):
        file_uploaded = 'file' in form.changed_data
        # A retype or a new governing PRD goes through apply_metadata, so it
        # clears what the new type cannot hold, is in the history and is
        # announced; the plain save below must not carry either on its own.
        metadata = {}
        if change:
            if form.retypes():
                metadata['document_type'] = obj.document_type_id
            if form.governing_prd is not UNSET:
                metadata['governing_prd'] = form.governing_prd
            # ``obj`` was loaded before the form's check locked the record, and
            # the save writes every column. So the ones the form does not edit
            # are read again too: a call the lock waited for may have set them.
            obj.refresh_from_db(fields=['document_type', 'governing_prd', 'status', 'latest_commit', 'uploaded_by',
                                        'updated_at'])

        if file_uploaded:
            obj.uploaded_by = _actor(request)
            obj.updated_at = timezone.now()
            if not (obj.original_filename or '').strip():
                uploaded = form.cleaned_data.get('file')
                # Whatever the client called it, kept verbatim and opaque.
                # It is never a path component — artifacts/storage.py's
                # upload_to ignores it outright (REQ-05).
                obj.original_filename = getattr(uploaded, 'name', '') or ''

        # REQ-06's one event per upload and per re-upload, and none for an
        # edit that did not bring new bytes — written to the outbox in the
        # same transaction as the record it announces
        # (durable-artifact-event-history.md REQ-01), so a rolled-back save
        # announces nothing and a committed one is announced whether or not
        # Redis is up. The admin already wraps the whole change view in a
        # transaction; this block makes the pairing hold for any caller.
        with transaction.atomic():
            # obj.save() is what assigns the stored path (FileField.pre_save
            # -> storage.upload_to), so the event must be built after it.
            super().save_model(request, obj, form, change)
            if file_uploaded:
                events.record_upload(obj, created=not change)
            if metadata:
                apply_metadata(obj.pk, actor=_actor(request), **metadata)
                obj.refresh_from_db(fields=['document_type', 'status', 'governing_prd'])


@admin.register(ArtifactAccessLog)
class ArtifactAccessLogAdmin(admin.ModelAdmin):
    """This app's own operational record — visible, never hand-edited,
    mirroring ``workitems``' AccessLogAdmin."""

    list_display = ('occurred_at', 'operation', 'artifact_id', 'actor')
    ordering = ('-occurred_at',)
    readonly_fields = ('occurred_at', 'operation', 'artifact_id', 'actor')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(DocumentType)
class DocumentTypeAdmin(admin.ModelAdmin):
    """Core's table of valid document types (REQ-08). A new type is a row.
    The specification flag is not offered: it is fixed per row by the
    database (``ck_document_type_specification_fixed``), so a row added here
    is never a specification type. Every add, edit and removal is announced
    on the artifact event stream (Memory records a concept per row). A row a
    document's type names cannot be removed: the foreign key is PROTECT."""

    list_display = ('name', 'template', 'is_specification')
    fields = ('name', 'template', 'is_specification')
    readonly_fields = ('is_specification',)

    def get_readonly_fields(self, request, obj=None):
        # The name is the key: renaming would be a different row.
        return ('is_specification', 'name') if obj is not None else ('is_specification',)

    def save_model(self, request, obj, form, change):
        with transaction.atomic():
            super().save_model(request, obj, form, change)
            events.record_document_type_change(
                obj, action=events.TYPE_UPDATED if change else events.TYPE_CREATED, actor=_actor(request),
                changed_at=timezone.now(),
            )

    def delete_model(self, request, obj):
        with transaction.atomic():
            events.record_document_type_change(
                obj, action=events.TYPE_DELETED, actor=_actor(request), changed_at=timezone.now(),
            )
            super().delete_model(request, obj)

    def delete_queryset(self, request, queryset):
        with transaction.atomic():
            for obj in queryset:
                self.delete_model(request, obj)


@admin.register(ArtifactSupersession)
class ArtifactSupersessionAdmin(admin.ModelAdmin):
    """The links, visible and never hand-edited: they are added through the
    authenticated call, and removal is unspecified (REQ-04)."""

    list_display = ('superseding', 'superseded', 'actor', 'added_at')
    readonly_fields = ('superseding', 'superseded', 'actor', 'added_at')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
