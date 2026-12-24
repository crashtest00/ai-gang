// The Chat panel's calls (Chat Panel REQ-01, REQ-02): only Core's chat routes under /api/chat/. The browser never
// reaches the agent session itself; Core relays it.
import { call, getJson, postJson } from './../platform/api';

/** One live session in GET /api/chat/sessions. */
export interface ChatSession {
  sessionId: string;
  repo: string;
  startedAt: string;
}

/** One event of a session's stream: the entry's fields as the chat process wrote them, which Core relays verbatim. */
export interface ChatEvent {
  type: string;
  text?: string;
  name?: string;
  input?: string;
  message?: string;
  reason?: string;
}

const base = (id: string) => `/api/chat/sessions/${encodeURIComponent(id)}`;

/** The person's live sessions, oldest first. */
export async function listSessions(): Promise<ChatSession[]> {
  return (await getJson<{ sessions: ChatSession[] }>('/api/chat/sessions')).sessions;
}

/** Starts a session. `repo` is left out when the library has one repository. The answer can take up to 30 seconds. */
export async function startSession(repo: string | null): Promise<{ sessionId: string; repo: string }> {
  return postJson('/api/chat/sessions', repo === null ? {} : { repo });
}

export async function sendMessage(id: string, text: string): Promise<void> {
  await postJson(`${base(id)}/messages`, { text });
}

/** Ends the current turn; the session still takes a prompt. */
export async function interruptSession(id: string): Promise<void> {
  await call(`${base(id)}/interrupt`, { method: 'POST' });
}

/** Stops the session, which removes it from the list. */
export async function endSession(id: string): Promise<void> {
  await call(base(id), { method: 'DELETE' });
}

/** The server-sent events stream. The browser's own reconnect sends `Last-Event-ID`, so no event repeats. */
export function eventsUrl(id: string): string {
  return `${base(id)}/events`;
}
