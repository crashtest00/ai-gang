'use strict';

// The lifecycle read a PM Agent dispatch makes (PM Agents REQ-21, REQ-22,
// REQ-25): memory-api's lifecycle view, `GET /lifecycle` (Lifecycle Profile
// REQ-07), read fresh for each dispatch that needs it and never kept beyond
// it (Lifecycle Profile REQ-08). Nothing here caches, and nothing writes a
// step entry to a file or a setting: the caller puts the entry in the one
// dispatch message and drops it.
//
// A step item's `type` is its step's IRI (Definition Work Tracking §6 item 6,
// V8 decision 18), and every step item is found by a prefix match on the step
// namespace — so a task's step is found by walking up its parents to the first
// item whose type is in that namespace, before any view is read.

const axios = require('axios');

const STEP_NAMESPACE = 'urn:vertair:ontology:';

// Same address dispatchContext.js reads (MEMORY_API_URL): an empty value is
// "no address", so the view does not answer.
const DEFAULT_MEMORY_API_URL = 'http://memory:9200';
const TIMEOUT_MS = 10000;

class LifecycleUnavailable extends Error {}

function isStepType(type) {
  return typeof type === 'string' && type.startsWith(STEP_NAMESPACE) && type.length > STEP_NAMESPACE.length;
}

function memoryBaseUrl() {
  const raw = process.env.MEMORY_API_URL;
  const value = raw === undefined ? DEFAULT_MEMORY_API_URL : raw.trim();
  return value.replace(/\/+$/, '');
}

// The view's steps, in order. Raises LifecycleUnavailable, naming why, when
// the view does not answer or answers with something that is not a step list:
// the caller then dispatches nothing and says so on the task (REQ-22).
async function readSteps({ client = axios } = {}) {
  const base = memoryBaseUrl();
  if (!base) throw new LifecycleUnavailable('MEMORY_API_URL is empty, so the lifecycle view has no address');
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LifecycleUnavailable(`GET /lifecycle gave no answer within ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
  });
  let response;
  try {
    const call = Promise.resolve(client.get(`${base}/lifecycle`, { timeout: TIMEOUT_MS, signal: controller.signal }));
    call.catch(() => {}); // a call that loses the race must not become an unhandled rejection
    response = await Promise.race([call, deadline]);
  } catch (err) {
    if (err instanceof LifecycleUnavailable) throw err;
    const detail = err.response ? `HTTP ${err.response.status}` : (err.code || err.message);
    throw new LifecycleUnavailable(`GET /lifecycle failed: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
  const steps = response && response.data && response.data.steps;
  const wellFormed = Array.isArray(steps) && steps.every(step =>
    step && typeof step === 'object' && isStepType(step.iri) && Number.isInteger(step.order));
  if (!wellFormed) throw new LifecycleUnavailable('GET /lifecycle answered with no well-formed step list');
  return steps;
}

// What a task on one step needs (REQ-22): the step's produced type, required
// sections and model, with the step's own IRI, order and label.
function stepEntry(step) {
  return {
    iri: step.iri,
    order: step.order,
    label: step.label === undefined ? null : step.label,
    produces: Array.isArray(step.produces) ? step.produces : [],
    requiredSections: Array.isArray(step.requiredSections) ? step.requiredSections : [],
    model: step.model || null,
  };
}

// What an `Open version` or `Open feature` task needs (REQ-22, REQ-25): each
// step's IRI, order, label, storiesPer and produced type.
function stepListEntry(step) {
  return {
    iri: step.iri,
    order: step.order,
    label: step.label === undefined ? null : step.label,
    storiesPer: step.storiesPer === undefined ? null : step.storiesPer,
    produces: Array.isArray(step.produces) ? step.produces : [],
  };
}

module.exports = { LifecycleUnavailable, isStepType, readSteps, stepEntry, stepListEntry };
