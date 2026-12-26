import { ApiError, GateError } from './api';
import { searchFor, type SearchAnswer } from './search';

const ANSWER: SearchAnswer = {
  decisions: { total: 1, results: [{ id: 'd1', external_key: null, display_name: 'Where do backups go?', type: 'task', status: 'blocked', project: 'alpha', matched: 'name' }] },
  workItems: { error: 'The search of work items took longer than 5 seconds.' },
  documents: { total: 0, results: [] },
};

function stub(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

test('reads GET /api/search with the text in q, encoded, and no other parameter', async () => {
  const fetchMock = stub(200, ANSWER);
  expect(await searchFor('a&b c+d=é')).toEqual(ANSWER);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [path, init] = fetchMock.mock.calls[0];
  expect(String(path)).toBe(`/api/search?${new URLSearchParams({ q: 'a&b c+d=é' }).toString()}`);
  expect([...new URL(String(path), 'http://x').searchParams.keys()]).toEqual(['q']);
  expect(new URL(String(path), 'http://x').searchParams.get('q')).toBe('a&b c+d=é');
  expect(init?.method).toBe('GET');
});

test('passes the abort signal on to fetch', async () => {
  const fetchMock = stub(200, ANSWER);
  const controller = new AbortController();
  await searchFor('backup', controller.signal);
  expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
});

test("a 400 rejects with Core's reason", async () => {
  stub(400, { error: 'Search for at least 2 characters.' });
  const e = await searchFor('a').catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ApiError);
  expect((e as ApiError).status).toBe(400);
  expect((e as ApiError).message).toBe('Search for at least 2 characters.');
});

test('a 401 and a 403 reject with the gate', async () => {
  stub(401, { error: 'log in', login: '/accounts/login/' });
  expect(await searchFor('backup').catch((x: unknown) => x)).toBeInstanceOf(GateError);
  stub(403, { error: 'enrol', enrol: '/accounts/two-factor/setup/' });
  expect(await searchFor('backup').catch((x: unknown) => x)).toBeInstanceOf(GateError);
  stub(403, { error: 'This account may not use the library.' });
  expect(await searchFor('backup').catch((x: unknown) => x)).toBeInstanceOf(GateError);
});
