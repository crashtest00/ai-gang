import { screen, waitFor, within } from '@testing-library/react';
import type { Decision } from '../../platform/decisions';
import type { WorkItemDetail } from '../../platform/workItems';
import { mockApi, renderApp } from '../../testing/mockApi';
import { CORE_DECISION, CORE_STORY, CORE_WORK_ITEM } from './coreFixture';
import { comment, decision } from './mockDecisions';

/** The card and the modal from what Core really sends, and the mock against it. */

function setup(item: WorkItemDetail, rows: Decision[] = []) {
  const api = mockApi();
  api.on(({ path }) => {
    if (path === `/api/work-items/${item.id}`) return { status: 200, body: item };
    if (path.split('?')[0] === '/api/decisions') return { status: 200, body: rows };
    const row = rows.find((r) => path === `/api/decisions/${r.id}`);
    return row && { status: 200, body: row };
  });
  renderApp(`#/decisions?item=${item.id}`);
  return screen.findByRole('dialog', { name: item.display_name });
}

describe("what Core's serializers send", () => {
  it('renders as a decision card, and as a row of the list', async () => {
    const d = await setup(CORE_WORK_ITEM, [CORE_DECISION]);
    const outcome = await within(d).findByRole('region', { name: 'Outcome' });
    await waitFor(() => expect(outcome).toHaveTextContent('Answer taken: option 2. Waiting to be recorded'));
    for (const part of ['Option 2: Move to Postgres', 'Answered by alice', 'relayed by manager', 'Reason: It fits the budget.', 'Record task: ready']) expect(outcome).toHaveTextContent(part);
    const text = within(d).getByRole('region', { name: 'Description' });
    await waitFor(() => expect(text.querySelector('.cm-table')).not.toBeNull());
    expect(text).not.toHaveTextContent('Question key');
    expect(within(d).getByRole('region', { name: 'Earlier comments' }).querySelectorAll('[data-comment]')).toHaveLength(1);
    expect(d.querySelectorAll('[data-option]')).toHaveLength(0);
    expect(within(d).queryByRole('form', { name: 'Add a comment' })).toBeNull();
    expect(await screen.findByRole('link', { name: /Which database/, hidden: true })).toHaveTextContent('Answer taken: option 2. Waiting to be recorded');
  });

  it('renders as a plain work item in the modal', async () => {
    const d = await setup(CORE_STORY);
    expect(within(d).getByText('No description.')).toBeInTheDocument();
    expect(d.querySelector('[data-field="assignee"]')).toHaveTextContent('coder');
    expect(d.querySelector('[data-comment]')).toHaveTextContent('Seen on the test host.');
    expect(d.querySelector('[data-slot="decision-card"]')).toBeNull();
    expect(within(d).getByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
  });

  it('agrees with the mock on the keys of a comment, and on the type, status and description of a put decision', () => {
    expect(Object.keys(comment('c', 'bob', 'x'))).toEqual(Object.keys(CORE_WORK_ITEM.comments[0]));
    const mocked = decision('d');
    expect(Object.keys(CORE_DECISION)).toEqual(expect.arrayContaining(Object.keys(mocked)));
    expect({ type: mocked.type, status: mocked.status }).toEqual({ type: CORE_DECISION.type, status: CORE_DECISION.status });
    expect(mocked.description).toMatch(/^Question key: \S+\n### Decision 1/);
  });
});
