"""
URL routing for the HTTP interface. Paths and methods match
the Node service's src/httpApi.js exactly — see that mapping preserved
here so services/scrummaster/src/canonicalWorkItems.js's requests resolve
unchanged:

  GET  /health
  GET  /projects/<project>/mode
  GET  /projects/<project>/parked-items  — verdict-check-and-rework.md
    REQ-08: each item that is parked or was ever cleared, with its open
    marker and its newest clearing. Access-logged.
  GET  /projects/<project>/newest-beta-deployment  — story-gate.md REQ-04:
    the project's newest Beta deployment record as `{"deployedSha",
    "buildIdentifier", "betaUrl", "recordedAt"}`, with `betaUrl` null when
    the record holds no address; `null` with 200 when the project has no
    record. Access-logged.
  GET  /work-items/<uuid>[?full=true]  — work-items.md REQ-01/REQ-02/REQ-05:
    both the specification link and the ordered artifact links appear on
    this read, bare or full.
  GET  /work-items?project=&status=&assigneeAgentId=&assigneeUser=&parentId=
       [&specArtifactId=&requirementId=][&pullRequest=]  — the
    specArtifactId/requirementId pair is
    work-items.md REQ-06's forward query: every work item recording that
    (artifact id, requirement id) specification link, each with its own
    REQ-06 delivery associations included. A direct read (REQ-04), not a
    Streams command — same access-logging as every other read here.
    `pullRequest` is Pull Request Verification REQ-04's filter: the
    project's items that record that pull request (the reference
    normalized, the pull-request association kind only), in the order in
    which they recorded it, in the same row shape. It needs `project`
    (400 without it); an empty or unknown reference gives `[]`.
  GET  /work-item-artifacts/<uuid>/specification-link  — work-items.md
    REQ-06's backward query (AC-04): resolve the specification link of the
    work item a `work_item_artifact` delivery association belongs to, in
    one lookup. Addressed by that association's OWN id, not by a work
    item's id.
  POST /admin/work-items
  POST /admin/work-items/<uuid>/transition
  POST /admin/work-items/<uuid>/comments
  POST /admin/work-items/<uuid>/release-cut  — Release in Vertair REQ-03:
    the release-candidate job sends the facts of the commit it pinned, and
    Core answers `cut` with the candidate, `refused` or `not-requested`, each
    with status 200.
  POST /admin/work-items/<uuid>/release-steps  — Release in Vertair REQ-09
    and REQ-10: the production job reports the merge, the deployment and the
    tag, and Core writes each value once. 409 for another value than the
    recorded one.
  POST /admin/work-items/<uuid>/release-candidate  — the release-candidate
    writeback target, new in V2.1

  GET  /work-items/changes[?cursor=&limit=]
  GET  /work-item-comments/changes[?cursor=&limit=]
  GET  /work-item-artifacts/changes[?cursor=&limit=]  — corpus-indexing.md
    REQ-11: the paged, changed-since enumerations of work items (each with its
    history and links), work-item comments and delivery artifacts. Not
    access-logged. Reads only.

  GET  /a2a/tasks[?cursor=&limit=]  — durable-a2a-message-record.md
    REQ-11: the paged, changed-since enumeration of A2A Tasks, each with its
    full record. Not access-logged.
  GET  /a2a/tasks/<task id>  — REQ-06: one Task's full durable A2A record,
    access-logged. Both are reads only: the record is written by the
    `core-a2a-archive` group and the `recordA2AVerdict` command, never here
    (REQ-05).

  Agent Runtime (v10.1, agent-runtime.md REQ-03, REQ-05, REQ-09, REQ-11,
  REQ-12, REQ-13): the runtime's thread routes, each called with the
  project's token as a bearer token. Core derives the project from the token
  and refuses a thread of another project with 403. `GET /a2a/tasks/<task
  id>` above also answers the thread's `steps`, and `GET /work-items/<uuid>`
  its status's `baseline`. `GET /a2a/tasks/<task id>` also answers `values`
  (Verdict Check and Rework REQ-01): the thread's `qe-report` and
  `qe-verdict` only, keyed by name, each as `{"value", "recordedAt"}`; an
  unset value has no key, and a Task with neither, or with no thread, has
  `{}`. No other field of that read changes.
  POST   /a2a/tasks/<task id>/steps  — record a step's start
  PATCH  /a2a/tasks/<task id>/steps/<step id>  — record its end, once
  POST, PUT, DELETE /a2a/tasks/<task id>/lease  — take, renew, release the
    thread's lease; take and renew answer the work item's status and baseline
  GET, PUT, DELETE /a2a/tasks/<task id>/values/<key>  — the thread's values
  POST   /a2a/tasks/<task id>/children  — create a child thread
  GET    /a2a/threads/<thread id>  — a thread with its steps, messages,
    parent link, children and values

  GET  /decision-records[?project=&workItemId=]  — decision-records.md
    REQ-11: every matching decision record in `decided_at` order, not paged.
  GET  /decision-records/<id>  — REQ-11: one record with its premises,
    options, sources, linked work item ids and both supersession directions;
    404 when none. Both are access-logged in `decision_access_log` and are
    reads only: a record is written by the `recordDecision` command and
    nowhere else (REQ-07).

  POST /work-items/<uuid>/start-pass  — shovel-ready-audit-story.md REQ-06:
    a PM Agent starts a pass on its `audit-pass` task, authenticated by its
    library credential's bearer token and `status` scope (not `X-Actor`).
  POST /work-items/<uuid>/record-pass  — REQ-13: the pass's verdict, `Pass`
    or `Fail`, under the same credential.
  GET  /work-items/<uuid>/pass-records  — REQ-10: every pass record of an
    audit story, all outcomes.
  GET  /document-authors/<uuid>[?upTo=<commit>]  — REQ-09: the authorship
    rows of a library document. Reads only.

  POST /webhooks/jira  — amended
    2026-09-09: the Jira webhook endpoint, moved here from
    services/scrummaster/src/server.js's deleted `/webhook/jira` route now that
    this service is Vertair's sole external-facing surface.

There is deliberately NO write route here for the specification link or the
artifact links (work-items.md REQ-03) — recording either travels only as a
Streams command (workitems/command_consumer.py) or the Django admin
(workitems/admin.py); this module exposes reads only for both.
"""

from django.urls import path

from . import views

urlpatterns = [
    path('health', views.health),
    path('projects/<str:project>/mode', views.project_mode),
    path('projects/<str:project>/parked-items', views.parked_items),
    path('projects/<str:project>/newest-beta-deployment', views.newest_beta_deployment),
    path('work-items', views.list_work_items),
    path('work-items/changes', views.changed_work_items),
    path('work-item-comments/changes', views.changed_work_item_comments),
    path('work-item-artifacts/changes', views.changed_delivery_artifacts),
    path('work-items/<uuid:work_item_id>', views.get_work_item),
    path('work-item-artifacts/<uuid:work_item_artifact_id>/specification-link',
         views.get_specification_link_for_delivery_artifact),
    path('admin/work-items', views.admin_create_work_item),
    path('admin/work-items/<uuid:work_item_id>/transition', views.admin_transition_work_item),
    path('admin/work-items/<uuid:work_item_id>/comments', views.admin_add_comment),
    path('admin/work-items/<uuid:work_item_id>/release-cut', views.admin_cut_release),
    path('admin/work-items/<uuid:work_item_id>/release-steps', views.admin_record_release_step),
    path('admin/work-items/<uuid:work_item_id>/release-candidate', views.admin_record_release_candidate),
    path('webhooks/jira', views.jira_webhook),
    path('a2a/tasks', views.list_a2a_tasks),
    path('a2a/tasks/<str:task_id>', views.get_a2a_task),
    path('a2a/tasks/<str:task_id>/steps', views.thread_steps),
    path('a2a/tasks/<str:task_id>/steps/<uuid:step_id>', views.thread_step),
    path('a2a/tasks/<str:task_id>/lease', views.thread_lease),
    path('a2a/tasks/<str:task_id>/values/<str:key>', views.thread_value),
    path('a2a/tasks/<str:task_id>/children', views.thread_children),
    path('a2a/threads/<str:thread_id>', views.get_thread),
    path('decision-records', views.list_decision_records),
    path('decision-records/<str:decision_id>', views.get_decision_record),
    path('work-items/<uuid:work_item_id>/start-pass', views.start_pass),
    path('work-items/<uuid:work_item_id>/record-pass', views.record_pass),
    path('work-items/<uuid:work_item_id>/pass-records', views.list_pass_records),
    path('document-authors/<uuid:artifact_id>', views.document_authors),
]
