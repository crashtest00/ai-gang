"""
`manage.py evaluate_story_checks` - Story Gate REQ-11.

Evaluates every open story of every project where Core records status, starts
each story check that is due, and prints one result for each story. An upgrade
runs it once, after every service runs the new version and the Quality Engineer
is enabled in each project. A person runs it after supplying missing acceptance
criteria or enabling the agent. It changes no status and is safe to repeat.
"""

from __future__ import annotations

from django.core.management.base import BaseCommand

from workitems import story_gate


class Command(BaseCommand):
    help = 'Start the story check of every open story whose check is due, and print a result for each story.'

    def handle(self, *args, **options):
        stories = story_gate.open_stories()
        for story in stories:
            result = story_gate.evaluate(story.id)
            self.stdout.write(f'{story.project}  {story.display_name} ({story.id}): {result}')
        self.stdout.write(f'{len(stories)} open stories evaluated.')
