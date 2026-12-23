// Every call the UI makes goes through here, to Core's library API under /api/ on the page's own origin
// (UI Core Views REQ-01). Core's session cookie authenticates each call; a state-changing call carries the
// session's CSRF token, which GET /api/me hands out.
//
// Ontology View REQ-07 widens the rule by exactly three paths outside /api/, each a POST to Core's assertion relay:
// POST /assertions, POST /assertions/<id>/promote and POST /assertions/<id>/reject. The relay's fourth path,
// POST /proposals, stays out.

/** Why the page shows no view: no session, no second factor yet, or a session Core refuses (REQ-02). */
export type Gate =
  | { kind: 'login'; href: string }
  | { kind: 'enrol'; href: string }
  | { kind: 'forbidden'; error: string };

/** A call Core answered with a gate: the page replaces every view with the gate's link or text. */
export class GateError extends Error {
  constructor(public gate: Gate) {
    super(gate.kind === 'forbidden' ? gate.error : `${gate.kind}: ${gate.href}`);
    this.name = 'GateError';
  }
}

/** Any other refusal: `message` is Core's own words (a coded refusal's `message`, else its `error`). */
export class ApiError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : `Core answered ${status}.`);
    this.name = 'ApiError';
  }
}

/** Where the page sends a person to log in: the path Core's 401 names, with `next` set to `/`. */
export function loginHref(login: string): string {
  return `${login}${login.includes('?') ? '&' : '?'}next=${encodeURIComponent('/')}`;
}

let csrfToken = '';
const gateListeners = new Set<(gate: Gate) => void>();

/** Remembers the session's CSRF token for state-changing calls. */
export function setCsrfToken(token: string): void {
  csrfToken = token;
}

/** Called with the gate whenever any call answers one; returns the unsubscribe. */
export function onGate(listener: (gate: Gate) => void): () => void {
  gateListeners.add(listener);
  return () => void gateListeners.delete(listener);
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The gate a refused answer carries, if any. A 401 names the login path. A 403 with `enrol` names the
 * enrolment path. Any other 403 is the session's own refusal, such as a missing permission, unless it is a
 * coded refusal of one call, which carries a `message` and is that call's to show.
 */
function gateOf(status: number, body: Record<string, unknown>): Gate | null {
  if (status === 401) return { kind: 'login', href: loginHref(typeof body.login === 'string' ? body.login : '/accounts/login/') };
  if (status !== 403) return null;
  if (typeof body.enrol === 'string') return { kind: 'enrol', href: body.enrol };
  if (typeof body.message === 'string') return null;
  return { kind: 'forbidden', error: typeof body.error === 'string' ? body.error : 'Core refused this session.' };
}

/** The assertion relay's paths the UI may call (Ontology View REQ-07), each by POST only. */
const ASSERTION_PATHS = [/^\/assertions$/, /^\/assertions\/\d+\/promote$/, /^\/assertions\/\d+\/reject$/];

/** Whether the call rule admits `method` on `path`: anything under /api/, or a POST to one of the three assertion paths. */
function admitted(method: string, path: string): boolean {
  if (path.startsWith('/api/')) return true;
  return method === 'POST' && ASSERTION_PATHS.some((p) => p.test(path));
}

/**
 * Makes one call. Resolves the response when it is 2xx, or when its status is in `pass` (the caller reads
 * that refusal itself). Rejects with GateError for a gate, and with ApiError for any other refusal.
 */
export async function call(path: string, init: RequestInit = {}, pass: number[] = []): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (!admitted(method, path)) throw new Error(`The UI calls only the library API and the assertion relay's three paths, not ${method} ${path}.`);
  const headers = new Headers(init.headers);
  if (method !== 'GET' && method !== 'HEAD' && csrfToken !== '') headers.set('X-CSRFToken', csrfToken);
  const response = await fetch(path, { ...init, method, headers, credentials: 'same-origin' });
  if (response.ok || pass.includes(response.status)) return response;
  const body = await bodyOf(response);
  const gate = gateOf(response.status, body);
  if (gate !== null) {
    for (const listener of gateListeners) listener(gate);
    throw new GateError(gate);
  }
  throw new ApiError(response.status, body);
}

export async function getJson<T>(path: string): Promise<T> {
  return (await (await call(path)).json()) as T;
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return (await response.json()) as T;
}
