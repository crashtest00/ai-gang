"""Completes a delivered story in a test whose subject is what follows.
Only the acceptance write can do that (story-acceptance.md REQ-06)."""

from __future__ import annotations

from workitems import acceptance, store
from workitems.models import AcceptanceEntry, WorkItem


def accept(story_id, *, person='a-person'):
    """A person moves the story to review, unless it is there, and accepts
    every criterion of what the read would show."""
    if store.get_work_item(story_id).status != 'in-review':
        store.transition_status(story_id, 'in-review', actor=person)
    story = WorkItem.objects.get(id=story_id)
    check, deployment = acceptance.current_check(story), acceptance.newest_deployment(story)
    acceptance.accept_story(
        story_id, person=person, review_id=str(acceptance.newest_status_row(story_id).id),
        check_id=str(check.id) if check else None,
        verdict_at=acceptance.timestamp(check.verdict_at) if check else None,
        deployment_id=str(deployment.id) if deployment else None,
        entries=acceptance.validate_entries([
            {'criterion': criterion, 'decision': AcceptanceEntry.ACCEPTED}
            for criterion in acceptance.story_criteria(story)]))
