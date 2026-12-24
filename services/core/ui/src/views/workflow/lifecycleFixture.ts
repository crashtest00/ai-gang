import type { LifecycleStep } from '../../platform/statuses';

/**
 * The body of memory-api's `GET /lifecycle` (relayed unchanged by `GET /api/semantics/lifecycle`), read by hand from
 * the built-in profile at Source `e497d36`: the lifecycle declarations in `services/memory/semantics/profile/ontology.ttl`
 * (lines 470-510 and the check nodes at 512-545), in the shape `services/memory/lifecycle/steps.py` `read()` returns:
 * one step per `aig:LifecycleStep` in ascending `order`, `storiesPer` and `work` as local names, and a step's `model` null
 * when it declares none. No service was run to capture it. The profile's one declared model value is replaced here by
 * an opaque placeholder, because `aig:model` is "an opaque model value" no service interprets.
 */
const ONT = 'urn:vertair:ontology:';
const check = (id: string, label: string, comment: string, script: string) => ({
  iri: `${ONT}${id}`,
  label,
  comment,
  invocation: `python3 strategy/tools/${script}`,
});

const VENDOR = check('checkVendorTerms', 'vendor-terms', 'A new or edited PRD, release brief or feature specification', 'check-vendor-terms.py');

export const LIFECYCLE_STEPS: LifecycleStep[] = [
  {
    iri: `${ONT}lifecycleStep1`,
    order: 1,
    label: 'Start from a prompt or roadmap item',
    storiesPer: 'Version',
    produces: [],
    requiredSections: [],
    work: [],
    checks: [],
    model: null,
  },
  {
    iri: `${ONT}lifecycleStep2`,
    order: 2,
    label: 'Draft the PRD',
    storiesPer: 'Version',
    produces: ['Major-version PRD'],
    requiredSections: [
      'Product Contract',
      'Problem',
      'Intended Users',
      'Goals',
      'Success Measures',
      'Non-Goals',
      'Compatibility and Product Boundaries',
      'Release-Wide Acceptance Criteria',
      'Risks',
    ],
    work: ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'],
    checks: [VENDOR],
    model: null,
  },
  {
    iri: `${ONT}lifecycleStep4`,
    order: 4,
    label: 'Draft feature docs',
    storiesPer: 'Document',
    produces: ['Feature Specification'],
    requiredSections: ['Objective', 'Scope', 'Requirements', 'Implementation Status'],
    work: ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'],
    checks: [check('checkSourceInventory', 'source-inventory', 'An edit to a `source-search` block, or a re-pin', 'source-inventory.py'), VENDOR],
    model: null,
  },
  {
    iri: `${ONT}lifecycleStep6`,
    order: 6,
    label: 'Run the Shovel Ready audit until it passes',
    storiesPer: 'Version',
    produces: [],
    requiredSections: [],
    work: ['AuditPassWork', 'ClaimCheckWork', 'MechanicalCheckWork', 'DraftWork', 'AdjudicateWork'],
    checks: [
      check('checkDecisionContract', 'decision-contract', "A decision's resolution text — what a value now means or where it comes from", 'check-decision-contract.py'),
      check('checkRemediationSweep', 'remediation-sweep', "A finding's fix", 'check-remediation-sweep.py'),
      check('checkSpecConsistency', 'spec-consistency', "run during a pass; its output feeds that pass's findings, not one edit", 'check-spec-consistency.py'),
    ],
    model: 'model-a',
  },
  {
    iri: `${ONT}lifecycleStep7`,
    order: 7,
    label: 'Draft the build brief',
    storiesPer: 'Version',
    produces: ['Build Brief'],
    requiredSections: [],
    work: ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'],
    checks: [check('checkBriefOwnership', 'brief-ownership', 'A new or rebuilt build brief', 'check-brief-ownership.py')],
    model: null,
  },
];
