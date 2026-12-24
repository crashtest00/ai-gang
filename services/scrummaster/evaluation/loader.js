'use strict';

// `load`: writes the evaluation set's corpus into a deployment through Core, the
// way a person would, and records the id the deployment assigned to each key of
// the set (Semantic Retrieval REQ-12, builder watch-list "through Core").
//
//   documents          Core's admin upload form (artifacts/admin.py: an upload is
//                      the admin's add view and nothing else), then
//                      POST /artifacts/<id>/metadata with the manifest's type
//                      and, for a Feature Specification, the id of the set's
//                      one PRD (Core refuses one without it)
//   work items         POST /admin/work-items (the external API's create), each
//                      with its specification link, then its comments
//                      (POST /admin/work-items/<id>/comments) and delivery
//                      artifacts (the admin's WorkItemArtifact add form)
//   assertions         entered, promoted and rejected through Core's relay
//                      (POST /assertions, /assertions/<id>/promote, .../reject),
//                      logged in to Core's admin as a person with the CSRF token;
//                      never directly to Memory (Assertions REQ-14)
//
// Memory is read, never written: the semantic query interface resolves each
// identity (`FEATURE-X#REQ-04`) an assertion is about to its entity.
//
// The `platform` document is not loadable through Core: V6 indexes the platform
// corpus from the deployment's own Source checkout (index/platform.py). The
// loader lists it in the map and leaves it to the driver's platform path.
//
// After the documents and records, and again after the promotions and
// rejections, the loader waits the freshness bound before it returns, so that no
// retrieval runs on a layer that has not followed (builder watch-list I-21).

const crypto = require('crypto');
const { Session, callJson, HttpError, trimUrl } = require('./http');
const { verifySet, setDigest } = require('./digests');
const { readSet } = require('./evalset');

// Ontology Profile REQ-07's recorded bound (60 s) is the longest of the layer's
// bounds; Record Graph REQ-09's is 5 s and V6's index follows within 60 s.
const DEFAULT_FRESHNESS_SECONDS = 60;
const DEFAULT_SETTLE_SECONDS = 600;
const POLL_SECONDS = 10;

// The set's work items are created as stories with status `proposed`: only a
// story has the story detail that carries acceptance criteria (the text the
// dispatch question is built from), and only a `proposed` story may be created
// without the five other story fields, which would add text the set does not
// hold.
const WORK_ITEM_TYPE = 'story';
const WORK_ITEM_STATUS = 'proposed';

const PRD_TYPE = 'Major-version PRD';
const FEATURE_TYPE = 'Feature Specification';

const sleepReal = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));

// Python's urllib.parse.quote(value, safe=":/@._-~"), which is how Memory names a
// delivery artifact's entity (semantics/records/names.py `_node`).
function pyQuote(value) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_.\-~:/@]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const DELIVERY_IRI = {
  pull_request: 'urn:vertair:pull-request:', commit: 'urn:vertair:commit:',
  ci_build: 'urn:vertair:ci-build:', deployment: 'urn:vertair:deployment:',
};

function normalizeReference(reference) {
  return String(reference).trim().replace(/\/+$/, '').toLowerCase();
}

class Loader {
  constructor(opts) {
    this.core = trimUrl(opts.coreUrl);
    this.semantics = opts.semanticsUrl ? trimUrl(opts.semanticsUrl) : null;
    this.user = opts.user;
    this.password = opts.password;
    this.project = opts.project;
    this.freshnessSeconds = opts.freshnessSeconds ?? DEFAULT_FRESHNESS_SECONDS;
    this.settleSeconds = opts.settleSeconds ?? DEFAULT_SETTLE_SECONDS;
    this.sleep = opts.sleep || sleepReal;
    this.log = opts.log || (() => {});
    this.session = new Session();
    this.timeoutMs = opts.timeoutMs;
  }

  csrf() {
    return this.session.cookie('csrftoken') || '';
  }

  async login() {
    await this.session.request('GET', `${this.core}/django-admin/login/?next=/django-admin/`);
    const form = new URLSearchParams({
      username: this.user, password: this.password, csrfmiddlewaretoken: this.csrf(), next: '/django-admin/',
    });
    const reply = await this.session.request('POST', `${this.core}/django-admin/login/`, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${this.core}/django-admin/login/` },
      body: form.toString(),
    });
    if (!this.session.cookie('sessionid') || ![301, 302].includes(reply.status)) {
      throw new Error(`Core's admin did not log ${this.user} in (HTTP ${reply.status}); the password is read from the environment and never printed`);
    }
  }

  // A write that carries the session and its CSRF token, as an admin POST does.
  async admin(path, { body, form, headers = {} }) {
    return this.session.request('POST', `${this.core}${path}`, {
      headers: { 'X-CSRFToken': this.csrf(), Referer: `${this.core}/`, ...headers },
      body: form || body, timeoutMs: this.timeoutMs,
    });
  }

  async artifactIds() {
    const ids = new Set();
    let cursor = null;
    for (;;) {
      const page = await callJson(this.session, 'GET', `${this.core}/artifacts?limit=1000${cursor ? `&cursor=${cursor}` : ''}`);
      for (const a of page.artifacts) ids.add(a.id);
      if (!page.hasMore) return ids;
      cursor = page.nextCursor;
    }
  }

  async uploadDocument(doc, governingPrd) {
    const before = await this.artifactIds();
    const form = new FormData();
    form.append('csrfmiddlewaretoken', this.csrf());
    form.append('original_filename', doc.original_filename);
    form.append('file', new Blob([doc.text], { type: 'text/markdown' }), doc.original_filename);
    form.append('_save', 'Save');
    const reply = await this.admin('/django-admin/artifacts/artifact/add/', { form });
    if (reply.status !== 302) throw new Error(`Core's admin refused the upload of ${doc.key} (HTTP ${reply.status})`);
    const added = [...await this.artifactIds()].filter(id => !before.has(id));
    if (added.length !== 1) throw new Error(`the upload of ${doc.key} added ${added.length} artifacts, expected one`);
    if (doc.document_type) {
      const typed = await this.admin(`/artifacts/${added[0]}/metadata`, {
        body: JSON.stringify({ type: doc.document_type, governingPrd }), headers: { 'Content-Type': 'application/json' },
      });
      if (typed.status !== 200) throw new Error(`Core refused type "${doc.document_type}" for ${doc.key}: HTTP ${typed.status} ${typed.text.slice(0, 200)}`);
    }
    return added[0];
  }

  async createWorkItem(record, specificationId) {
    const id = crypto.randomUUID();
    const body = {
      id, project: this.project, type: WORK_ITEM_TYPE, displayName: record.display_name, description: record.description,
      status: WORK_ITEM_STATUS, priority: record.priority,
      storyDetail: { acceptanceCriteria: record.acceptance_criteria },
      specificationLink: { artifactId: specificationId, requirementId: record.specification.requirement },
    };
    await callJson(this.session, 'POST', `${this.core}/admin/work-items`, {
      body, headers: { 'X-Actor': this.user }, timeoutMs: this.timeoutMs,
    });
    return id;
  }

  async addComment(workItemId, comment) {
    await callJson(this.session, 'POST', `${this.core}/admin/work-items/${workItemId}/comments`, {
      body: { body: comment.body }, headers: { 'X-Actor': comment.author }, timeoutMs: this.timeoutMs,
    });
  }

  async addDeliveryArtifact(workItemId, artifact) {
    const form = new URLSearchParams({
      csrfmiddlewaretoken: this.csrf(), work_item: workItemId, artifact_type: artifact.artifact_type,
      reference: artifact.reference, _save: 'Save',
    });
    const reply = await this.admin('/django-admin/workitems/workitemartifact/add/', {
      form: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    if (reply.status !== 302) throw new Error(`Core's admin refused delivery artifact ${artifact.key} (HTTP ${reply.status})`);
  }

  async fullRead(workItemId) {
    return callJson(this.session, 'GET', `${this.core}/work-items/${workItemId}?full=true`, { headers: { 'X-Actor': this.user } });
  }

  // The entity an identity names, from the semantic query interface. Empty until
  // the layer has derived the document.
  async entityFor(identity) {
    const query = `PREFIX aig: <urn:vertair:ontology:>\nSELECT DISTINCT ?node WHERE { ?node aig:identity ${JSON.stringify(identity)} }`;
    const reply = await this.session.request('POST', `${this.semantics}/sparql`, {
      headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' }, body: query,
      timeoutMs: this.timeoutMs,
    });
    if (reply.status !== 200) throw new HttpError('POST', `${this.semantics}/sparql`, reply.status, reply.text);
    const nodes = reply.json.results.bindings.map(b => b.node.value);
    if (nodes.length > 1) throw new Error(`identity ${identity} names ${nodes.length} entities: ${nodes.join(', ')}`);
    return nodes[0] || null;
  }

  async relay(path, body) {
    return this.admin(path, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  }
}

// Retries a relayed call whose refusal says the layer has not followed yet
// (an entity it does not hold, evidence whose extraction is not current, or a
// source that could not be read) until the settle bound.
const NOT_YET = new Set(['unknown-entity', 'evidence-unresolved', 'source-unavailable']);

async function untilSettled(loader, what, attempt) {
  const deadline = loader.settleSeconds;
  let waited = 0;
  for (;;) {
    const reply = await attempt();
    if (reply.status >= 200 && reply.status < 300) return reply;
    const code = reply.json && reply.json.error;
    if (!NOT_YET.has(code) || waited >= deadline) {
      throw new Error(`${what}: HTTP ${reply.status} ${String(reply.text).slice(0, 300)}${NOT_YET.has(code) ? ` (still not followed after ${waited} s)` : ''}`);
    }
    await loader.sleep(POLL_SECONDS);
    waited += POLL_SECONDS;
  }
}

function recordEntity(ids, set, key, full) {
  const record = set.recordsByKey.get(key);
  if (record.collection === 'work_items') return `urn:vertair:work-item:${ids.records[key]}`;
  if (record.collection === 'comments') return `urn:vertair:comment:${ids.records[key]}`;
  const row = full.artifacts.find(a => a.id === ids.records[key]);
  return `${DELIVERY_IRI[record.artifact_type]}${pyQuote(row.reference)}`;
}

// The field path Memory's record evidence reads (assertions/evidence.py).
function recordEvidence(ids, set, ref) {
  const record = set.recordsByKey.get(ref.record);
  if (record.collection === 'work_items') {
    const field = ref.field === 'acceptance_criteria' ? 'storyDetail.acceptance_criteria' : ref.field;
    return { owner: 'core', recordClass: 'work_item', recordId: ids.records[ref.record], recordField: field };
  }
  const workItemId = ids.records[record.work_item];
  const collection = record.collection === 'comments' ? 'comments' : 'artifacts';
  return {
    owner: 'core', recordClass: 'work_item', recordId: workItemId,
    recordField: `${collection}[${ids.records[ref.record]}].${ref.field}`,
  };
}

// The PRD that governs the set's Feature Specifications: its only one. Null when
// the set holds no Feature Specification, which is when none is needed.
function governingPrd(documents) {
  const loaded = documents.filter(d => d.scope !== 'platform');
  if (!loaded.some(d => d.document_type === FEATURE_TYPE)) return null;
  const prds = loaded.filter(d => d.document_type === PRD_TYPE);
  if (prds.length !== 1) {
    throw new Error(`the set holds Feature Specifications and ${prds.length} documents of type "${PRD_TYPE}", expected exactly one: it governs them`);
  }
  return prds[0];
}

async function loadSet(opts) {
  const digests = verifySet(opts.setDir); // a changed set is never loaded
  const set = readSet(opts.setDir);
  const prd = governingPrd(set.documents);
  const loader = new Loader(opts);
  const log = loader.log;
  const ids = { documents: {}, records: {}, assertions: {}, platformDocuments: [] };

  await loader.login();
  // The PRD goes first: each Feature Specification is typed with its record's id.
  for (const doc of prd ? [prd, ...set.documents.filter(d => d !== prd)] : set.documents) {
    if (doc.scope === 'platform') {
      ids.platformDocuments.push(doc.key);
      continue;
    }
    ids.documents[doc.key] = await loader.uploadDocument(doc, doc.document_type === FEATURE_TYPE ? ids.documents[prd.key] : undefined);
    log(`document ${doc.key} -> ${ids.documents[doc.key]}`);
  }

  for (const record of set.records.work_items) {
    const specificationId = ids.documents[record.specification.document];
    ids.records[record.key] = await loader.createWorkItem(record, specificationId);
    log(`work item ${record.key} -> ${ids.records[record.key]}`);
  }
  const fulls = {};
  for (const record of set.records.work_items) {
    const workItemId = ids.records[record.key];
    for (const comment of set.records.comments.filter(c => c.work_item === record.key)) await loader.addComment(workItemId, comment);
    for (const artifact of set.records.delivery_artifacts.filter(a => a.work_item === record.key)) {
      await loader.addDeliveryArtifact(workItemId, artifact);
    }
    const full = await loader.fullRead(workItemId);
    fulls[record.key] = full;
    for (const comment of set.records.comments.filter(c => c.work_item === record.key)) {
      const row = full.comments.find(c => c.body === comment.body);
      if (!row) throw new Error(`Core's read of ${record.key} holds no comment ${comment.key}`);
      ids.records[comment.key] = row.id;
    }
    for (const artifact of set.records.delivery_artifacts.filter(a => a.work_item === record.key)) {
      const row = full.artifacts.find(a => a.artifact_type === artifact.artifact_type
        && normalizeReference(a.reference) === normalizeReference(artifact.reference));
      if (!row) throw new Error(`Core's read of ${record.key} holds no delivery artifact ${artifact.key}`);
      ids.records[artifact.key] = row.id;
    }
  }
  log(`waiting ${loader.freshnessSeconds} s for the layer and the index to follow`);
  await loader.sleep(loader.freshnessSeconds);

  const about = async entry => {
    if (entry.record !== undefined) {
      const record = set.recordsByKey.get(entry.record);
      return recordEntity(ids, set, entry.record, fulls[record.collection === 'work_items' ? record.key : record.work_item]);
    }
    let found = null;
    await untilSettled(loader, `identity ${entry.identity}`, async () => {
      found = await loader.entityFor(entry.identity);
      return found ? { status: 200 } : { status: 404, json: { error: 'unknown-entity' }, text: 'no entity yet' };
    });
    return found;
  };

  for (const assertion of set.assertions) {
    const body = {
      text: assertion.claim,
      about: await Promise.all(assertion.about.map(about)),
      evidence: assertion.evidence.map(e => (e.document !== undefined
        ? { artifactId: ids.documents[e.document], lineStart: e.lines[0], lineEnd: e.lines[1] }
        : recordEvidence(ids, set, e))),
    };
    const entered = await untilSettled(loader, `entering ${assertion.key}`, () => loader.relay('/assertions', body));
    const assertionId = entered.json.id;
    ids.assertions[assertion.key] = assertionId;
    if (assertion.state === 'promoted') {
      await untilSettled(loader, `promoting ${assertion.key}`, () => loader.relay(`/assertions/${assertionId}/promote`, {}));
    } else if (assertion.state === 'rejected') {
      await untilSettled(loader, `rejecting ${assertion.key}`, () => loader.relay(`/assertions/${assertionId}/reject`, { reason: assertion.reason }));
    }
    log(`assertion ${assertion.key} (${assertion.state}) -> ${assertionId}`);
  }
  log(`waiting ${loader.freshnessSeconds} s for the promotions and rejections to be queryable`);
  await loader.sleep(loader.freshnessSeconds);

  return { format: 'semantic-evaluation-map/1', set: { digest: setDigest(digests) }, ...ids };
}

module.exports = { loadSet };
