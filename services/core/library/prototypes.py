"""
``GET /api/prototypes?project=<project>``: a person reads the deploy URLs a
project recorded (Prototype View REQ-01).

It is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the view names no scope;
any method but ``GET`` answers 405; a missing or empty ``project``, or any
other parameter, answers 400.

The answer holds two lists, each newest first and at most ``LIMIT`` long:
``beta`` (the project's ``BetaDeploymentRecord`` rows that have a URL) and
``previews`` (the project's Release work items whose detail has a
``preview_url``). Both match the stored project trimmed and lowercased
against the parameter normalized by ``registry.normalize_project_name``,
because a work item's stored project is not normalized.
"""

from __future__ import annotations

from django.db.models.functions import Lower, Trim
from django.http import JsonResponse

from workitems.models import BetaDeploymentRecord, WorkItem
from workitems.registry import normalize_project_name

from .views import library_view

LIMIT = 100


@library_view(['GET'])
def read(request, caller):
    unknown = sorted(set(request.GET) - {'project'})
    if unknown:
        return JsonResponse({'error': f'unknown parameters: {unknown}'}, status=400)
    values = request.GET.getlist('project')
    if len(values) != 1 or not values[0].strip():
        return JsonResponse({'error': 'project takes one non-empty value'}, status=400)
    project = normalize_project_name(values[0])

    beta = (BetaDeploymentRecord.objects.annotate(norm=Lower(Trim('project'))).filter(norm=project)
            .exclude(beta_url__isnull=True).exclude(beta_url='')
            .order_by('-recorded_at', '-id')[:LIMIT])
    previews = (WorkItem.objects.annotate(norm=Lower(Trim('project'))).filter(norm=project, type='release')
                .select_related('release_detail')
                .exclude(release_detail__preview_url__isnull=True).exclude(release_detail__preview_url='')
                .order_by('-updated_at', 'id')[:LIMIT])
    return JsonResponse({
        'beta': [{'url': row.beta_url, 'deployedSha': row.deployed_sha, 'buildIdentifier': row.build_identifier,
                  'buildUrl': row.build_url, 'recordedAt': row.recorded_at} for row in beta],
        'previews': [{'url': item.release_detail.preview_url, 'candidateSha': item.release_detail.candidate_sha,
                      'id': str(item.id), 'display_name': item.display_name, 'status': item.status,
                      'updatedAt': item.updated_at} for item in previews],
    })
