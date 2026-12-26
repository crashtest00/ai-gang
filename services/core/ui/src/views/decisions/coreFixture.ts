import { MENU } from './mockDecisions';

/**
 * One answered decision, key for key and in the order in which Core sends it: `library_work_items` and
 * `serialize_comment`, and what the two reads add to them (`library/work_items.py`, `library/decisions.py`). The mocks
 * hold only the fields that the UI uses; this holds them all.
 */
const ID = '6f1d2c3b-4a59-4e68-8f70-1b2c3d4e5f60';
const SHARED = {
  id: ID,
  external_key: null,
  type: 'task',
  display_name: 'Decision 1: Which database?',
  description: `Question key: ${ID}\n${MENU}`,
  status: 'ready',
  assignee_agent_id: null,
  assignee_user: 'alice',
  priority: 0,
  writes_files: null,
  writes_services: null,
  parent_id: null,
  project: 'alpha',
  created_at: '2026-12-20T09:00:00.123456+00:00',
  updated_at: '2026-12-21T09:30:00.654321+00:00',
  feature: null,
  prd: { id: '0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d', name: 'Decisions in the UI' },
};
const COMMENTS = [
  {
    id: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
    work_item_id: ID,
    author: 'alice',
    body: '2. It fits the budget.',
    reference_file: null,
    reference_function: null,
    source_message_id: null,
    relayed_by: 'manager',
    created_at: '2026-12-21T09:30:00.654321+00:00',
  },
];

/** `GET /api/decisions/<id>`, and one row of `GET /api/decisions`. */
export const CORE_DECISION = {
  ...SHARED,
  decisionNumber: 1,
  comments: COMMENTS,
  outcome: 'answer-taken' as const,
  answer: { body: COMMENTS[0].body, author: 'alice', createdAt: COMMENTS[0].created_at, relayedBy: 'manager' },
  recordTask: { id: 'd4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70', status: 'ready', statusSince: '2026-12-21T09:30:00.654321+00:00' },
  record: null,
  rePresentedBy: null,
};

/** `GET /api/work-items/<id>` for the same decision. */
export const CORE_WORK_ITEM = { ...SHARED, comments: COMMENTS, decision: 'open' as const, commentable: false };

/** The same read for a story: no decision, and a description that was never written. */
export const CORE_STORY = {
  ...SHARED,
  id: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d',
  external_key: 'ALPHA-7',
  type: 'story',
  display_name: 'Orders survive a restart',
  description: null,
  assignee_user: null,
  assignee_agent_id: 'coder',
  comments: [{ ...COMMENTS[0], id: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b', work_item_id: '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d', author: 'bob', body: 'Seen on the test host.', relayed_by: null }],
  decision: null,
  commentable: true,
};
