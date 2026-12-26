"""
A project's statuses through the library API (Workflow View REQ-02, REQ-03).
Person routes (``library.auth``): a person's session with
``artifacts.change_artifact``; an agent token is refused 403. The writes need
the admin's model permission on ``ProjectStatusConfig`` as well (add or change
for PUT, delete for DELETE) and carry the CSRF token.

  GET    /api/projects/<project>/statuses            the ten minimum statuses and
                                                     the project's custom ones
  PUT    /api/projects/<project>/statuses/<status>   declare, or change the baseline
  DELETE /api/projects/<project>/statuses/<status>   remove a custom status
"""

from __future__ import annotations

import json
import logging
import re

from django.db import transaction
from django.http import HttpResponse, JsonResponse

from workitems import project_config, write_gate
from workitems.models import ProjectStatusConfig, WorkItem
from workitems.status_vocabulary import MINIMUM_STATUSES, is_minimum_status

from .views import library_view

log = logging.getLogger('core.library.statuses')

STATUS_FORM = re.compile(r'[a-z0-9-]{1,64}')


def _refuse(status: int, message: str) -> JsonResponse:
    return JsonResponse({'error': message}, status=status)


@library_view(['GET'])
def read(request, caller, project):
    custom = sorted(({'status': row['status'], 'baseline': row['baseline_status']}
                     for row in project_config.get_custom_statuses(project)), key=lambda row: row['status'])
    return JsonResponse({'minimum': list(MINIMUM_STATUSES), 'custom': custom})


def _body_baseline(request):
    """The baseline of a PUT's body, or the 400 refusal."""
    try:
        body = json.loads(request.body or b'{}')
    except ValueError:
        return None, _refuse(400, 'body must be JSON')
    if not isinstance(body, dict):
        return None, _refuse(400, 'body must be a JSON object')
    extra = sorted(set(body) - {'baseline'})
    if extra:
        return None, _refuse(400, f'unknown body fields: {extra}')
    baseline = body.get('baseline')
    if not isinstance(baseline, str) or not is_minimum_status(baseline):
        return None, _refuse(400, f'baseline must be one of the minimum statuses: {list(MINIMUM_STATUSES)}')
    return baseline, None


@library_view(['PUT', 'DELETE'])
def write(request, caller, project, status):
    deleting = request.method == 'DELETE'
    permission = 'workitems.delete_projectstatusconfig' if deleting else None
    user = request.user
    if deleting:
        if not user.has_perm(permission):
            return _refuse(403, f'this user lacks the {permission} permission')
    else:
        existing = ProjectStatusConfig.objects.filter(project=project, status=status).first()
        permission = 'workitems.change_projectstatusconfig' if existing else 'workitems.add_projectstatusconfig'
        if not user.has_perm(permission):
            return _refuse(403, f'this user lacks the {permission} permission')

    mode = write_gate.mode_of(project)
    if mode != project_config.LOCAL:
        return _refuse(409, f'project "{project}" is in {mode} mode; edit its custom statuses in the admin')
    if not STATUS_FORM.fullmatch(status) or is_minimum_status(status):
        return _refuse(400, 'a status is 1 to 64 lowercase letters, digits and hyphens, and not one of the minimum ten')

    if deleting:
        with transaction.atomic():
            row = ProjectStatusConfig.objects.select_for_update().filter(project=project, status=status).first()
            if row is None:
                return _refuse(404, f'project "{project}" has not declared the status "{status}"')
            # BF-042: a deleted item counts, or its restore would bring back an unknown status.
            carried = WorkItem.all_objects.filter(project=project, status=status).count()
            if carried:
                return _refuse(409, f'{carried} work item(s) of "{project}" carry the status "{status}"; move them first')
            project_config.remove_custom_status(project, status)
        log.info('custom status removed actor=%s project=%s status=%s baseline=%s',
                 caller.username, project, status, row.baseline_status)
        return HttpResponse(status=204)

    baseline, refusal = _body_baseline(request)
    if refusal is not None:
        return refusal
    with transaction.atomic():
        row = ProjectStatusConfig.objects.select_for_update().filter(project=project, status=status).first()
        project_config.declare_custom_status(project, status, baseline, row.jira_status_name if row else None)
    log.info('custom status declared actor=%s project=%s status=%s baseline=%s',
             caller.username, project, status, baseline)
    return JsonResponse({'status': status, 'baseline': baseline}, status=200 if row else 201)
