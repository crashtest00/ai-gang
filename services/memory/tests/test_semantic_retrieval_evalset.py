"""Semantic Retrieval REQ-04 on REQ-13's set: the declared values are live
over the frozen evaluation set (``fixtures/semantic_evalset/``), loaded into
the suite's deployment (tests/test_semantic_retrieval_support.py) as its
corpus says: typed and untyped documents, the platform document in the
platform corpus, work items linked to requirements with their comments and
delivery artifacts, and assertions entered, promoted and rejected through
memory-semantics' relayed routes.

AC-09's comparison itself is the evaluation harness's, over a live
deployment (REQ-13; ScrumMaster's ``evaluation/``). The measures here are the
same two, computed from the route's results, the prompt one estimated from
the 6,000-character bound without ScrumMaster's renderer. They are printed
for the record of the declared values (``retrieval.selection``), and checked
as the declared values were chosen: each strictly higher with the layer on,
abstention no lower, and the degraded selection not passing condition 1.
"""

import json
import time
from pathlib import Path

import pytest

from retrieval import ranking, selection
from semantics.records.names import delivery_node, normalize_reference, work_item_node
from tests.index_support import commit_all
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, checkout, core, deployment, layer, meta_core, redis_client)

pytestmark = pytest.mark.django_db(transaction=True)

SET = Path(__file__).resolve().parent / 'fixtures' / 'semantic_evalset'
SECTION_BOUND_CHARS = 6000
QUERY_FIELD_CHARS, QUERY_MAX_CHARS = 400, 1200


def _clip(text, limit):
    return ' '.join(str(text or '').split())[:limit]


class Loaded:
    """The set as one deployment holds it: each key to the id it was given."""

    def __init__(self, layer, checkout):
        self.manifest = json.loads((SET / 'manifest.json').read_text())
        self.records = json.loads((SET / 'records.json').read_text())
        self.items = json.loads((SET / 'items.json').read_text())['items']
        self.documents, self.work_items, self.comments, self.deliveries = {}, {}, {}, {}
        self.work_item_of_comment = {}
        for doc in self.manifest['documents']:
            text = (SET / doc['file']).read_text()
            if doc['scope'] == 'platform':
                (checkout / 'docs' / doc['original_filename']).write_text(text)
                commit_all(checkout)
                continue
            self.documents[doc['key']] = layer.document(doc['original_filename'], text=text,
                                                        doc_type=doc.get('document_type'))
        for wi in self.records['work_items']:
            spec = wi.get('specification')
            created = layer.fake.work_item(wi['display_name'], wi.get('description') or '',
                                           spec_artifact=self.documents[spec['document']] if spec else None)
            created.update(type=wi['type'].lower(), status=wi['status'].lower().replace(' ', '_'),
                           priority=str(wi['priority']),
                           storyDetail={'behavior': None, 'acceptance_criteria': wi.get('acceptance_criteria')})
            if spec:
                created['specification_link']['requirement_id'] = spec['requirement']
            layer.fake.put('work_items', created)
            self.work_items[wi['key']] = created['id']
        for c in self.records['comments']:
            self.comments[c['key']] = layer.comment(self.work_items[c['work_item']], c['body'])
            self.work_item_of_comment[c['key']] = self.work_items[c['work_item']]
        for d in self.records['delivery_artifacts']:
            self.deliveries[d['key']] = (layer.delivery(self.work_items[d['work_item']], d['artifact_type'],
                                                        d['reference']), d)
        layer.settle()
        for a in self.records['assertions']:
            about = [self._entity(layer, e) for e in a['about']]
            entered = layer.enter(a['claim'], about, [self._evidence(e) for e in a['evidence']])
            assert entered.status == 201, (a['key'], entered.body)
            if a['state'] == 'promoted':
                assert layer.promote(entered.json['id']).status == 200
            elif a['state'] == 'rejected':
                assert layer.reject(entered.json['id'], a.get('reason') or 'rejected').status == 200
        layer.settle()

    def _entity(self, layer, about) -> str:
        if 'identity' in about:
            rows = layer.rows(f'SELECT ?n WHERE {{ ?n aig:identity {json.dumps(about["identity"], ensure_ascii=False)} }}')
            assert len(rows) == 1, about
            return rows[0]['n']
        key = about['record']
        if key in self.work_items:
            return work_item_node(self.work_items[key]).value
        _, d = self.deliveries[key]
        return delivery_node(d['artifact_type'], normalize_reference(d['reference'])).value

    def _evidence(self, evidence) -> dict:
        if 'document' in evidence:
            first, last = evidence['lines']
            return {'artifactId': self.documents[evidence['document']], 'lineStart': first, 'lineEnd': last}
        key = evidence['record']
        return {'owner': 'core', 'recordClass': 'work_item', 'recordId': self.work_item_of_comment[key],
                'recordField': f"comments[{self.comments[key]}].{evidence['field']}"}

    # --- the measures --------------------------------------------------------------------------

    def covers(self, passage, location) -> bool:
        ref = passage['reference']
        if 'document' in location:
            first, last = location['lines']
            return (ref.get('artifactId') == self.documents.get(location['document'])
                    and ref.get('lineStart', 0) <= last and ref.get('lineEnd', 0) >= first)
        key, field = location['record'], location.get('field')
        named = [step for entry in ref.get('fields') or [] for step in entry['path'] if isinstance(step, str)]
        if key in self.comments:
            return ref.get('commentId') == self.comments[key] and (field is None or field in named)
        if key in self.work_items:
            return (passage['class'] == 'work_item' and ref.get('workItemId') == self.work_items[key]
                    and (field is None or field in named))
        if key in self.deliveries:
            return ref.get('deliveryArtifactId') == self.deliveries[key][0]
        return False

    def share(self, passages, item) -> float:
        locations = item['relevant']
        return sum(any(self.covers(p, loc) for p in passages) for loc in locations) / len(locations)

    def query(self, item) -> str:
        """ScrumMaster's ``buildQuery`` for a work item (dispatchContext.js)."""
        wi = next(w for w in self.records['work_items'] if w['key'] == item['work_item'])
        spec = wi.get('specification')
        parts = [_clip(wi['display_name'], QUERY_FIELD_CHARS), _clip(wi.get('description'), QUERY_FIELD_CHARS),
                 _clip(wi.get('acceptance_criteria'), QUERY_FIELD_CHARS)]
        if spec:
            parts.append(f"specification {self.documents[spec['document']]} {spec['requirement']}")
        return '\n'.join(p for p in parts if p)[:QUERY_MAX_CHARS]

    def measure(self, client) -> dict:
        """Retrieval recall@10 over the answerable questions, the prompt
        recall estimated over the work items, abstention, and where each work
        item's own units fall (BF-039): their mean rank in the result and how
        many are placed in the estimated prompt."""
        recall, prompt, abstained, scores, own_ranks, own_placed, seconds = [], [], [], [], [], 0, []
        for item in self.items:
            started = time.monotonic()
            if item['kind'] == 'question':
                body = answered(client, item['text'], limit=10)
                scores.append([(p['unitId'], p['score']) for p in body['passages']])
                if item['relevant']:
                    recall.append(self.share(body['passages'], item))
                else:
                    abstained.append(not body['passages'])
            else:
                body = answered(client, self.query(item), workItemId=self.work_items[item['work_item']], limit=20)
            seconds.append(time.monotonic() - started)
            if item['kind'] == 'question':
                continue
            scores.append([(p['unitId'], p['score']) for p in body['passages']])
            placed, used = [], 600          # the section's own lines
            for passage in body['passages']:
                size = 320 + len(passage['text']) + (200 if any(s != 'text' for s in passage.get(
                    'selectedBy', ['text'])) else 0)
                if used + size <= SECTION_BOUND_CHARS:
                    placed.append(passage)
                    used += size
            prompt.append(self.share(placed, item))
            own = self.work_items[item['work_item']]
            mine = [p for p in body['passages'] if p['class'] == 'work_item' and p['reference']['workItemId'] == own]
            own_ranks += [p['rank'] for p in mine]
            own_placed += sum(1 for p in mine if p in placed)
        seconds.sort()
        return {'retrieval recall@10': sum(recall) / len(recall), 'prompt recall (estimated)': sum(prompt) / len(prompt),
                'latency p95 (s)': seconds[max(0, int(round(0.95 * len(seconds))) - 1)],
                'abstention': sum(abstained) / len(abstained),
                'own units: mean rank': sum(own_ranks) / len(own_ranks) if own_ranks else 0,
                'own units: returned': len(own_ranks), 'own units: placed': own_placed, 'scores': scores}


def test_req04_on_req13s_set_changing_a_declared_value_changes_the_scores(client, layer, checkout, settings,
                                                                          monkeypatch):
    loaded = Loaded(layer, checkout)
    declared = loaded.measure(client)
    settings.MEMORY_SEMANTIC_SELECTION = 'off'
    v6 = loaded.measure(client)
    settings.MEMORY_SEMANTIC_SELECTION = 'degraded'
    degraded = loaded.measure(client)
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    for name, measured in (('layer on', declared), ('layer off', v6), ('degraded', degraded)):
        print(f'REQ-13 set, {name}', {k: round(v, 3) for k, v in measured.items() if k != 'scores'})
    assert declared['scores'] != v6['scores']
    for measure in ('retrieval recall@10', 'prompt recall (estimated)'):
        assert declared[measure] > v6[measure], measure
    assert declared['abstention'] >= v6['abstention']
    assert not (degraded['retrieval recall@10'] > v6['retrieval recall@10']
                and degraded['prompt recall (estimated)'] > v6['prompt recall (estimated)'])
    # The four declared values: the fusion's constant, the ordering within the
    # relation ranking (its relations' order), K and the cap.
    for module, name, value in ((ranking, 'RRF_K', 10),
                                (selection, 'RELATIONS', tuple(reversed(selection.RELATIONS))),
                                (selection, 'SEED_COUNT', selection.SEED_COUNT + 2),
                                (ranking, 'RELATED_CAP', ranking.RELATED_CAP // 2)):
        monkeypatch.setattr(module, name, value)
        changed = loaded.measure(client)
        monkeypatch.undo()
        print(f'REQ-13 set, {name} {value}', {k: round(v, 3) for k, v in changed.items() if k != 'scores'})
        assert changed['scores'] != declared['scores'], name
