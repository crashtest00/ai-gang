import { vi } from 'vitest';
import { ApiError, GateError, call, getJson, loginHref, onGate, postJson, setCsrfToken, type Gate } from './api';

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

test('a call outside /api/ is refused before any request', async () => {
  const fetchMock = answer(200, {});
  await expect(call('/django-admin/')).rejects.toThrow('only the library API');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('every call sends the session cookie; only a state-changing call carries the CSRF token', async () => {
  const fetchMock = answer(200, {});
  setCsrfToken('tok-1');
  await getJson('/api/documents');
  await postJson('/api/merge', { repo: 'library' });
  const [getInit, postInit] = fetchMock.mock.calls.map((c) => (c as unknown as [string, RequestInit])[1]);
  expect(getInit.credentials).toBe('same-origin');
  expect(new Headers(getInit.headers).has('X-CSRFToken')).toBe(false);
  expect(postInit.credentials).toBe('same-origin');
  expect(new Headers(postInit.headers).get('X-CSRFToken')).toBe('tok-1');
});

test('401 is the login gate, with next set to /', async () => {
  answer(401, { error: 'log in', login: '/accounts/login/' });
  const seen: Gate[] = [];
  const off = onGate((g) => seen.push(g));
  const error = await getJson('/api/me').catch((e: unknown) => e);
  off();
  expect(error).toBeInstanceOf(GateError);
  expect((error as GateError).gate).toEqual({ kind: 'login', href: '/accounts/login/?next=%2F' });
  expect(seen).toEqual([{ kind: 'login', href: '/accounts/login/?next=%2F' }]);
  expect(loginHref('/accounts/login/?x=1')).toBe('/accounts/login/?x=1&next=%2F');
});

test('403 with enrol is the enrolment gate', async () => {
  answer(403, { error: 'enrol first', enrol: '/accounts/enrol/' });
  const error = (await getJson('/api/documents').catch((e: unknown) => e)) as GateError;
  expect(error.gate).toEqual({ kind: 'enrol', href: '/accounts/enrol/' });
});

test("any other 403 is the session's refusal, carrying Core's error", async () => {
  answer(403, { error: 'You do not have permission to use the library.' });
  const error = (await getJson('/api/documents').catch((e: unknown) => e)) as GateError;
  expect(error.gate).toEqual({ kind: 'forbidden', error: 'You do not have permission to use the library.' });
});

test("a coded 403 of one call is that call's refusal, not a gate", async () => {
  answer(403, { error: 'status-not-settable', message: 'Audited is set only by the auditor.' });
  const seen: Gate[] = [];
  const off = onGate((g) => seen.push(g));
  const error = await postJson('/api/documents/x/status', { status: 'Audited' }).catch((e: unknown) => e);
  off();
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).message).toBe('Audited is set only by the auditor.');
  expect(seen).toEqual([]);
});

test('a refusal without a message shows its error', async () => {
  answer(400, { error: 'unknown repository' });
  const error = (await postJson('/api/merge', { repo: 'nope' }).catch((e: unknown) => e)) as ApiError;
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toBe(400);
  expect(error.message).toBe('unknown repository');
});

test('a status the caller lets through comes back as the response', async () => {
  answer(409, { error: 'conflict' });
  const response = await call('/api/merge', { method: 'POST' }, [409]);
  expect(response.status).toBe(409);
});

test("the assertion relay's three writes are the one exception to the library API, and only as POST", async () => {
  const fetchMock = answer(200, {});
  setCsrfToken('tok-2');
  await postJson('/assertions', { text: 'x' });
  await postJson('/assertions/12/promote', {});
  await postJson('/assertions/12/reject', { reason: 'r' });
  expect(fetchMock.mock.calls.map((c) => (c as unknown as [string])[0])).toEqual(['/assertions', '/assertions/12/promote', '/assertions/12/reject']);
  for (const c of fetchMock.mock.calls) expect(new Headers((c as unknown as [string, RequestInit])[1].headers).get('X-CSRFToken')).toBe('tok-2');
  fetchMock.mockClear();
  for (const [method, path] of [
    ['GET', '/assertions'],
    ['GET', '/assertions/12/promote'],
    ['POST', '/proposals'],
    ['POST', '/assertions/12'],
    ['POST', '/assertions/x/promote'],
    ['POST', '/assertions/12/promote/more'],
  ]) {
    await expect(call(path, { method })).rejects.toThrow('only the library API');
  }
  expect(fetchMock).not.toHaveBeenCalled();
});
