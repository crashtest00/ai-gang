"""
Assignment validation — the platform's only assignment validator
(human-work-items.md REQ-03, REQ-12). Every write that sets either assignee
goes through `validate_assignment`: the `assign` command, the admin's save,
item creation and a decomposition's subtasks. ScrumMaster's gateway checks
nothing and forwards; a rejection is reported by the command consumer's one
rejection comment (`command_consumer.append_rejection_comment`).

Two kinds of assignee:

- **An agent** (`assignee_agent_id`), checked against the installed
  modules' manifests and the project's permitted agents, read from the same
  on-disk files ScrumMaster's registry reads — see registry.py's module
  comment for why this reads them rather than calling ScrumMaster at runtime.
  An agent no installed module offers is absent: refused as UNKNOWN_AGENT, and
  left out of every `permittedAgents` list.
- **A person** (the User Assignee, `assignee_user`, REQ-01), checked against
  the platform's own user accounts: only an active member of the
  `assignable-users` group may be chosen (REQ-02). A service account is not
  in that group, so it cannot be chosen.

No tracker, Streams or HTTP calls, so callers on any transport can use it
identically. The user check reads the user tables.
"""

from __future__ import annotations

from typing import Any, Optional

from django.contrib.auth import get_user_model

from . import registry

UNKNOWN_AGENT = 'UNKNOWN_AGENT'              # no installed module offers this id (absent)
AGENT_NOT_AVAILABLE = 'AGENT_NOT_AVAILABLE'  # registered, but not enabled for this project
UNKNOWN_PROJECT = 'UNKNOWN_PROJECT'          # projectName has no project configuration at all

# REQ-02's user reason codes, one per refusal.
UNKNOWN_USER = 'UNKNOWN_USER'                # no user account has this username
USER_INACTIVE = 'USER_INACTIVE'              # the account exists but is deactivated
USER_NOT_ASSIGNABLE = 'USER_NOT_ASSIGNABLE'  # active, but not a member of ASSIGNABLE_USERS_GROUP

USER_CODES = (UNKNOWN_USER, USER_INACTIVE, USER_NOT_ASSIGNABLE)

# Created by migration 0012; membership is granted by an administrator.
ASSIGNABLE_USERS_GROUP = 'assignable-users'


def _validate_agent(project_name: str, agent_id: Optional[str]) -> dict[str, Any]:
    project = registry.get_project(project_name)
    if not project:
        return {'ok': False, 'code': UNKNOWN_PROJECT, 'requestedAgent': agent_id, 'permittedAgents': []}

    permitted_agents = registry.get_installed_project_agents(project_name)

    catalog_agent = registry.get_agent(agent_id)
    if not catalog_agent:
        return {'ok': False, 'code': UNKNOWN_AGENT, 'requestedAgent': agent_id, 'permittedAgents': permitted_agents}

    if agent_id not in permitted_agents:
        return {'ok': False, 'code': AGENT_NOT_AVAILABLE, 'requestedAgent': agent_id, 'permittedAgents': permitted_agents}

    return {'ok': True, 'agent': catalog_agent}


def _validate_user(username: str) -> dict[str, Any]:
    """REQ-02. A refusal carries the requested username and no list of
    users: the rejection comment is readable by every agent, so it names the
    group instead (REQ-13)."""
    user = get_user_model().objects.filter(username=username).first()
    if user is None:
        return {'ok': False, 'code': UNKNOWN_USER, 'requestedUser': username}
    if not user.is_active:
        return {'ok': False, 'code': USER_INACTIVE, 'requestedUser': username}
    if not user.groups.filter(name=ASSIGNABLE_USERS_GROUP).exists():
        return {'ok': False, 'code': USER_NOT_ASSIGNABLE, 'requestedUser': username}
    return {'ok': True, 'user': user}


def validate_assignment(project_name: str, agent_id: Optional[str] = None, *,
                        username: Optional[str] = None) -> dict[str, Any]:
    """Validate one proposed assignment: an agent, a user, or both.

    - With `username`, the user is checked (REQ-02); with `agent_id` as well,
      the agent is checked first.
    - With no `username`, the agent is checked even when `agent_id` is None,
      so an absent agent is UNKNOWN_AGENT, as it always was.

    Returns {'ok': True, 'agent'?: ..., 'user'?: ...}, or the first refusal:
    {'ok': False, 'code', 'requestedAgent', 'permittedAgents'} for an agent,
    {'ok': False, 'code', 'requestedUser'} for a user."""
    result: dict[str, Any] = {'ok': True}
    if agent_id is not None or username is None:
        agent_result = _validate_agent(project_name, agent_id)
        if not agent_result['ok']:
            return agent_result
        result['agent'] = agent_result['agent']
    if username is not None:
        user_result = _validate_user(username)
        if not user_result['ok']:
            return user_result
        result['user'] = user_result['user']
    return result


def validate_decomposition(project_name: str, subtasks: list[dict]) -> dict[str, Any]:
    """Validate an entire proposed decomposition atomically: every
    subtask's `agent` must be valid, or the whole batch is rejected
    together. Each rejected entry carries its own reason `code`, which
    chooses its "Reason:" sentence in the rejection comment (REQ-13)."""
    project = registry.get_project(project_name)
    permitted_agents = registry.get_installed_project_agents(project_name) if project else []

    rejected = []
    for subtask in subtasks or []:
        result = validate_assignment(project_name, subtask.get('agent'))
        if not result['ok']:
            rejected.append({
                'subtaskId': subtask.get('id'),
                'displayName': subtask.get('displayName'),
                'requestedAgent': subtask.get('agent'),
                'code': result['code'],
            })

    if rejected:
        return {'ok': False, 'errorCode': 'INVALID_AGENT_ASSIGNMENT', 'rejected': rejected, 'permittedAgents': permitted_agents}
    return {'ok': True}
