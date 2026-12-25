# Artifact Ingress

The Django application that implements
`strategy/v4.0/features/artifact-ingress.md` (Management repository) in the
core service.

An artifact is a file a human hands to a running Vertair. This app stores
it, fixes its path, gives it a canonical id, and hands the bytes back when
something names that id. It never parses a file or requires one to be shaped a
particular way to be accepted. Since v7.0 a person may set metadata on the
record (below); nothing is derived from the file's content. Since v8.0 an
agent in the PM Agents container may register a file it wrote, and set
metadata, with a credential of its own (below, "Agent access").

## Storage layout

Artifact files live on a mounted volume rooted at `settings.ARTIFACT_ROOT`
(environment variable `ARTIFACT_ROOT`, default `/var/lib/vertair/artifacts`).
The path of an artifact under that root is derived from its canonical id
and from nothing else:

```
<ARTIFACT_ROOT>/<first two characters of the id>/<the id>
```

For example, artifact `3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77` is the file:

```
/var/lib/vertair/artifacts/3f/3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77
```

Three properties of that layout are load-bearing:

- **Derived from the id alone.** A human or an agent on the host finds the
  file for an id without consulting the service, which is what in-place
  editing depends on (REQ-02).
- **No extension, and no trace of the original filename.** The name the
  uploader's client supplied never reaches the filesystem (REQ-05). It is
  kept verbatim on the record as an opaque string, and nowhere else.
- **Two-character shard.** So the root does not become one directory
  holding every artifact in the instance. `3f` above is simply the id's
  first two characters.

The path is recorded on the artifact record (the `path` column) as well as
being derivable, and the two are the same string: `Artifact.file.name` *is*
that column.

### Editing a stored artifact in place

Every read opens the file on the volume during the request; the service
keeps no copy of the bytes. Writing to the file above changes what the next
retrieval returns, with no upload and no restart.

An in-place edit publishes **no** event — the platform does not observe it.
That asymmetry is a property of the design, not an oversight (REQ-06, PRD
§14).

To find the host path of the volume in a Compose deployment:

```
docker volume inspect vertair-core_artifact-data
```

## Upload

Upload is the Django Admin Panel and nothing else:

```
/django-admin/artifacts/artifact/add/
```

The uploader is authenticated, and the admin user's username is the actor
recorded on the artifact. There is no unauthenticated HTTP upload endpoint,
and no self-declared actor header is honoured.

Re-uploading is editing the existing artifact in the admin and choosing a
new file: same id, same path, new bytes (REQ-04). Prior versions are not
retained (PRD §9). A re-upload whose stored file, or its shard directory, is
a symbolic link or not a regular file is refused and nothing is written: the
change form shows the refusal ("The stored file, or its directory, is a
symbolic link or not a regular file; ... Restore the stored file first."),
and one swapped in after that check is refused at the write
(`ArtifactFileStorage._save` raises `NotAStoredFile`, which the admin does
not catch, so the request ends in a 500), with the link's target, the record
and the outbox unchanged.

**Any file is accepted.** No extension check, no MIME check, no content
check, no field validator.

### Size limits

None are imposed by this app; Django's own defaults apply, and the open
question the specification left (§6.2) is settled as "no limit added".
In practice that means:

- `DATA_UPLOAD_MAX_MEMORY_SIZE` (Django default 2.5 MB) does **not** bound
  an upload — Django excludes file-part bytes from that check.
- `FILE_UPLOAD_MAX_MEMORY_SIZE` (Django default 2.5 MB) is not a limit
  either; it is the threshold above which an upload is spooled to a temp
  file instead of held in memory. Both paths write the same file at the
  same path.
- The real bound is free space on the artifact volume.

## Retrieval

Retrieval is a direct synchronous GET. The table below lists this app's
HTTP routes: its `GET` routes are unauthenticated like the service's other
reads, and its two `POST`s are authenticated: `POST /artifacts/<id>/metadata`
by an admin session or an agent credential (see "The call", below), and
`POST /artifacts/register` by an agent credential (see "Agent access"). A read of one artifact (`GET /artifacts/<id>`) is recorded in
the `artifact_access_log` table rather than on Streams
(`internal-work-item-service.md` REQ-04); the listing, `GET /artifacts`,
writes no `artifact_access_log` row.

| Method and path | Returns |
| --- | --- |
| `GET /artifacts/<id>` | The artifact's bytes, as `application/octet-stream` |
| `GET /artifacts/<id>?record=true` | The record: `id`, `path`, `originalFilename`, `uploadedBy`, `createdAt`, `updatedAt`, `source`, and the document metadata below |
| `GET /artifacts[?cursor=&limit=]` | The listing: `artifacts` (each `id` and `updatedAt`), `nextCursor`, `hasMore`; id order, at most 1000 a page |
| `GET /artifacts/document-types` | Core's whole valid-types table (`views.list_document_types`) |
| `POST /artifacts/<id>/metadata` | Sets type, status and supersession; an authenticated admin session or an agent credential with `status` (`views.set_metadata`) |
| `POST /artifacts/register` | Makes a file an agent wrote under `_incoming/<agentId>/` an artifact; an agent credential with `register` (`views.register`) |

All six are defined in `artifacts/urls.py`; this app registers no other route.

The listing exists for the extraction sweep (`artifact-text-extraction.md`
REQ-04), which compares every file against its extraction record to find one
no upload event announced. It returns identity and `updatedAt` only, never
bytes, and writes no `artifact_access_log` row, so a sweep over the whole
library does not write one row per file. Pass the previous page's
`nextCursor` as `cursor` until `hasMore` is false.

- An id with no record is `404`.
- A record whose file is gone from the volume is also `404` — the record
  says where a copy was put, the filesystem says whether it is still there,
  and the filesystem wins (PRD §8).
- A record whose stored file, or a directory above it, is a symbolic link,
  or is not a regular file, is also `404`
  `{"error": "artifact file is not a regular file reached without a link", "path"}`:
  no link is followed (`storage.open_stored_file` raises `NotAStoredFile`).
- The content type is never guessed from the bytes or from the original
  filename: V4 does not interpret content.
- `X-Actor` on a read names the reader in the access log, the same
  convention `workitems`' read endpoints use. It is an access-log label,
  not authentication.

## The upload event

One Redis Streams entry per upload and per re-upload (REQ-06):

| | |
| --- | --- |
| Stream | `vertair:artifacts:events` |
| Envelope `kind` | `artifact_event` |
| Envelope `project` | `_instance` |
| Payload `eventType` | `artifact.uploaded` |
| Payload `action` | `created` on a first upload, `replaced` on a re-upload |

Payload fields: `eventType`, `artifactId`, `path`, `action`, `actor`,
`uploadedAt`.

The stream is **instance-wide**, not per-project: an upload names no
project, so there is no `{project}` segment to fill, and artifacts are not
a work-item feature — nothing here publishes under
`vertair:workitems:{project}:events`. No fixed consumer group is created;
an interested subscriber creates its own, as with the work-item event
stream.

The envelope is the wire shape `workitems/envelope.py` defines (single
`data` field, `msg-<uuid>` message id, `schemaVersion` 1). Its `kind`,
`artifact_event`, is in that module's `VALID_KINDS`
(`workitems/envelope.py`), and `store.write_outbox_event` validates the
envelope against it on write. There is no stream consumer of these entries
today.

The event is written to Core's transactional outbox in the same
transaction as the `artifact` row it announces, naming
`vertair:artifacts:events` as its destination, and `python manage.py relay`
publishes it verbatim (V6 `durable-artifact-event-history.md` REQ-01). An
upload whose record did not commit announces nothing, and a committed upload
is announced even if Redis was down when it committed. The `outbox_event`
rows are the event history, queryable after the stream is trimmed.

## Tables

| Table | Holds |
| --- | --- |
| `artifact` | The artifact record: id, path, original filename, uploader, timestamps |
| `artifact_access_log` | One row per retrieval of a single artifact (the `GET /artifacts` listing writes none), per `internal-work-item-service.md` REQ-04 |
| `document_type` | Core's table of valid document types (`DocumentType`) |
| `artifact_status_change` | One row per change of an artifact's status (`ArtifactStatusChange`) |
| `artifact_governing_prd_change` | One row per change of a Feature Specification's governing PRD (`ArtifactGoverningPrdChange`) |
| `artifact_supersession` | One row per supersession link between artifacts (`ArtifactSupersession`) |
| `library_credential` | One row per library credential: id, class, name, scopes, the token's SHA-256, issue and revocation times (`LibraryCredential`) |

All are in the same Postgres instance as canonical work items, so the
work-item side's "does this artifact id resolve" check is a local read
(spec §4). `library_credential` is not in the admin: the operator's commands
issue and revoke credentials. Four of them are registered in the Django Admin Panel
(`admin.py`): `artifact`, `artifact_access_log`, `document_type` and
`artifact_supersession`. `artifact_status_change` and
`artifact_governing_prd_change` are not; the admin shows only an artifact's
current status and governing PRD, on its change view.

`artifact_access_log` is this app's own rather than a row in `workitems`'
`access_log`, whose subject column is `work_item_id` — an artifact id is
not a work-item id.

## Deployment

`docker-compose.yml` mounts the named volume `artifact-data` at
`/var/lib/vertair/artifacts` on the `api` service, read-write: upload is the
admin's, the admin is `api`, and `api` moves a registered file to its id
path. Since the librarian merged, the `librarian` service mounts that same
volume **read-only** at the same path and copies out of it
(`librarian/delivery.py`); `librarian/README.md` states that side. Since
v8.0 the PM Agents container (`pm-agents`) mounts it read-write; nothing
else does. The library's git portion is two more volumes: `library-main`
(`main`), mounted at the subpath `git/` of the artifact root, read-write in
`api` and read-only in `librarian`, `pm-agents` and `library-reconcile`; and `library-work` (the
working tree), at `/var/lib/vertair/library-work`, read-write in `api` and
`pm-agents`.

`api` runs `python manage.py prepare_library_volumes` as it starts, before
gunicorn: it creates `_incoming/` and gives the artifact volume's
directories (but `git/`) the group `LIBRARY_GID` (the PM Agents container's
group) with mode `2775`, and its files that group and mode `0664`. The
working tree's root gets that group with mode `2755`: the agents cannot
rename or replace a repository's working tree there, and the working trees
under it, which Core's git makes, are `2775` for them to write. New files inherit the group from the set-group-id bit, and
`storage.py` writes them `0664` in `0775` directories, so the PM Agents
container's non-root user can write and edit them.
`docker-compose.test.yml` mounts nothing: the test suite runs on the host
with `ARTIFACT_ROOT` pointed at a per-test temporary directory.

## Tests

`tests/test_artifacts_*.py`, with shared helpers in
`tests/artifacts_support.py`; v8.0's agent access in
`tests/test_library_access_*.py`, with shared helpers in
`tests/test_library_access_support.py`. They drive the real surfaces — the admin
add/change views through a logged-in Django test client, the retrieval URL
through a plain GET, the event stream through XRANGE against the test
Redis — rather than calling this app's own functions in place of them.


## Document metadata (v7.0, Document Declarations REQ-04, REQ-05, REQ-08)

A person sets a document's type, status and supersession links on its
record. Setting them never moves `updated_at` (V6 reads that as moving only
on a re-upload) and never changes the file.

| Item | Where | Notes |
| --- | --- | --- |
| Valid types | table `document_type` (admin: Document types) | Seeded by migration `0003` with six rows, and by `0006` with eight more whose template is empty: Decision Record, Research, Parked Item, Shovel Ready Audit, Release Brief, Post-mortem, Release Notes and Design System. A new type is a row. Primary key is the name; an artifact's `document_type` column references it, so the database refuses any other value and refuses removal of a row a document names. `is_specification` is fixed per row by `ck_document_type_specification_fixed` (true only for Major-version PRD and Feature Specification); the admin does not offer it. |
| Type | `artifact.document_type` | Set in the admin change view (a single choice) or by the call. |
| Status | `artifact.status` | One of Draft, WIP, Ready for Audit, Audited, In Progress, Delivered (`ck_artifact_status`). Empty until set. Held only on a specification type: the call refuses it otherwise, and a retype to a non-specification type or no type clears it. Each change is a row in `artifact_status_change` (actor, time, previous value). |
| Governing PRD | `artifact.governing_prd` | The Major-version PRD a Feature Specification belongs to. `ck_artifact_governing_prd` refuses a link on any other record; the linked record's type is checked in code with its row locked. Required when a document becomes a Feature Specification, by a merge, a registration or a retype; changed but never emptied; cleared by a retype to another type. A PRD that governs a specification cannot be retyped (409). Set in the admin change view or by the call. A link is empty only on a specification typed before migration `0007`: `manage.py fill_governing_prds` sets those from each document's `Governing PRD` row and lists the ones it cannot. Each change is a row in `artifact_governing_prd_change` (actor, time, PRD before and after). |
| Latest commit | `artifact.latest_commit` | Empty in v7.0: no component commits documents. Not settable by the call. |
| Supersession | table `artifact_supersession` | One row per link (superseding, superseded, actor, time). Added through the call only; the admin lists links read-only. Removal, self-links and cycles are unspecified and not built. |

### The call

`POST /artifacts/<id>/metadata`, JSON body, every key optional:
`{"type": "<name>" | null, "status": "<Draft | WIP | Ready for Audit | Delivered>", "supersedes": ["<artifact id>", ...], "governingPrd": "<artifact id>", "sessionId": "<id>", "taskId": "<work item id>", "basis": ["<artifact id>", ...], "actor": <ignored>}`.
`taskId` and `basis` are read only when the status is Delivered (an agent's call; `artifacts.delivered`).
It authenticates one of two ways (v8.0 Agent Document Access REQ-12):

- An agent's bearer token (`Authorization: Bearer <token>`) with the `status`
  scope. `sessionId` is required; the actor recorded is
  `<agentId>:<sessionId>`. No CSRF token: the call carries no cookie.
- Otherwise, as the admin does: a Django session login with the
  `artifacts.change_artifact` permission (403 without it), and the CSRF
  token like any admin POST. The actor recorded is the logged-in username.

With neither, 401. An `actor` key and an `X-Actor` header are ignored. The
whole call is one transaction, the type set before the status. Responds with
the artifact record.

Which status each caller may set (Definition Work Tracking REQ-10):

| Caller | May set |
| --- | --- |
| A person (admin login, `artifacts.change_artifact`) | Draft, WIP, Ready for Audit |
| An agent (bearer token, `status` scope) | Draft, WIP, Ready for Audit, Delivered (with `taskId` and `basis`) |
| Core itself (the In Progress pass and registration trigger, and the audit record) | In Progress, Audited, Ready for Audit |

These rows are `SETTABLE_BY_CALLER` in `artifacts/models.py`. Audited is reachable only through `artifacts.audited`: no HTTP route passes the Core caller class. A person's call never sets Delivered. A status refusal answers
`{"error": "<code>", "message": "<reason>"}`, the code being one of these,
checked in this order: `status-not-on-ladder` (400, not one of the six values),
`status-not-settable-by-caller` (403, a status outside the caller's row
above), `no-statuses-for-type` (400, the document's type is not a
specification type, or it has none).

### Reads

- `GET /artifacts/<id>?record=true` adds `documentType`, `status`, `statusHistory`,
  `governingPrd` (an artifact id or null), `governingPrdHistory` (PRD before and
  after, actor and time, oldest first),
  `latestCommit`, `supersedes` and `supersededBy` (each link carries its link id,
  the other artifact's id, actor and time).
- `GET /artifacts/document-types` returns the whole valid-types table.

### Events

On `vertair:artifacts:events`, written to the outbox in the same transaction:
`artifact.metadata_changed` (artifact id, what changed, type and status as they
now stand, links added, actor, time) and `document_type.changed` (a row added,
edited or removed, with its action). A consumer that handles only
`artifact.uploaded` skips both.

## Agent access (v8.0, Agent Document Access REQ-01 – REQ-08, REQ-12)

| Item | Where | Notes |
| --- | --- | --- |
| Credential | table `library_credential` | Class `agent` only, named for an id an installed module offers (the manifests under `VERTAIR_MODULES_PATH`, read at issue and at every use). Scopes `register`, `status`, `merge`, stored on the row; every call is authorized by them. Only the token's SHA-256 is stored (`ck_library_credential_token_hash`). |
| Issue | `python manage.py issue_library_credential --class agent --name <agent id>` | Prints the token alone on standard output, once; the id and scopes go to standard error. |
| Revoke | `python manage.py revoke_library_credential <id>` | The credential is refused (401) from its next call. |
| The token in the container | `services/pm-agents/credentials/<agent id>`, mounted read-only at `/run/pm-agents-source/library/<agent id>` (root only) and copied at every start to `/run/secrets/library/<agent id>`, owned by that agent's user and readable by it alone | Never committed, never in the image. The copy is made at start, so a reissued token takes a container restart. |
| Source | `artifact.source` | `upload`, `agent` or `git` (`ck_artifact_source`), database default `upload`. |

### Registration

An agent writes its file under `_incoming/<agentId>/` on the artifact volume,
then calls `POST /artifacts/register` with
`{"incomingPath": "_incoming/<agentId>/<file>", "originalFilename": "<name>", "sessionId": "<id>", "documentType": "<type>", "governingPrd": "<artifact id>"}`
(`documentType` optional, one of the valid types; any other is 400 and
creates nothing). `governingPrd` is the artifact id of a `Major-version PRD`:
the type `Feature Specification` needs it, and with any other type, or none,
it must be left out. A call that breaks this rule is 400 with the reason in
`error`, and creates nothing. In one step Core assigns the id, renames the file to its
id path, creates the record (`source` `agent`, `uploadedBy`
`<agentId>:<sessionId>`) and writes `artifact.uploaded` (`created`) to the
outbox. Responds `201 {"id", "path", "uploadedBy"}`.

Refused with 400: a path outside the credential's own `_incoming/<agentId>/`
once normalized (another agent's directory is named as such), one that
resolves through a symbolic link, a directory, or anything but a regular
file. A path naming no file, as a replay does, is 404
`incoming file not found`. Refused with 409 when the id path's shard
directory (`<first two characters of the id>/`) is a symbolic link or not a
directory: nothing is registered and the file stays in `_incoming/`. No valid token is 401; a credential without
`register` is 403.

### A git-portion record

A record whose `source` is `git` reads `main`'s bytes in the library's git
portion. The admin refuses to re-upload one, naming the working tree; the
document changes by a save to the working tree and a merge.
