import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { MockApi } from '../testing/mockApi';
import type { ChatEvent } from './api';

/**
 * A stand-in for Core's chat routes, exactly as the routes' contract states them (status codes, bodies, the CSRF
 * header on POST and DELETE, the event stream's ids and `Last-Event-ID`), and for the browser's EventSource, which
 * jsdom lacks. It stands in for Core and the chat process alone; the panel and its calls run for real.
 */

interface Session {
  sessionId: string;
  repo: string;
  startedAt: string;
  events: { id: string; fields: ChatEvent }[];
}

/** A browser EventSource: replays the session's events, resumes after `Last-Event-ID` when the connection drops. */
export class FakeEventSource {
  static readonly instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  /** 0 connecting, 1 open, 2 closed. */
  readyState = 0;
  lastEventId = '';
  /** The `Last-Event-ID` each (re)connection sent: null for the first connection. */
  readonly connections: (string | null)[] = [];
  constructor(
    public url: string,
    private chat: MockChat,
  ) {
    FakeEventSource.instances.push(this);
    this.connect();
  }
  private sessionId() {
    return decodeURIComponent(/sessions\/([^/]+)\/events/.exec(this.url)![1]);
  }
  /**
   * One connection: the server answers 404 for a session that is gone, or a scripted refusal (a 503 when Redis is
   * down, a 400), else replays what follows `Last-Event-ID`. A browser closes the stream on any answer but a stream.
   */
  connect() {
    this.connections.push(this.lastEventId === '' ? null : this.lastEventId);
    const session = this.chat.sessions.get(this.sessionId());
    const refused = this.chat.takeStreamRefusal();
    queueMicrotask(() => {
      if (this.readyState === 2) return;
      if (session === undefined || refused) {
        this.readyState = 2;
        this.onerror?.();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
      const after = this.connections[this.connections.length - 1];
      for (const e of session.events) if (after === null || Number(e.id) > Number(after)) this.deliver(e);
    });
  }
  deliver(e: { id: string; fields: ChatEvent }) {
    if (this.readyState !== 1) return;
    this.lastEventId = e.id;
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(e.fields), lastEventId: e.id }));
  }
  /** The connection drops; the browser will reconnect with `Last-Event-ID`. */
  drop() {
    this.readyState = 0;
    this.onerror?.();
  }
  close() {
    this.readyState = 2;
  }
}

export interface MockChatOptions {
  /** The library's repository names, for the start's `repo` rules. */
  repos?: string[];
  /** How many live sessions a person may have before a start answers 409. */
  limit?: number;
}

export type MockChat = ReturnType<typeof mockChat>;

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function mockChat(api: MockApi, options: MockChatOptions = {}) {
  const repos = options.repos ?? ['library'];
  const limit = options.limit ?? 2;
  const sessions = new Map<string, Session>();
  let seq = 0;
  /** Scripted answers for the next call to a route, for refusals. */
  const refuse: Record<string, { status: number; body: unknown }> = {};
  const chat = {
    sessions,
    /** Every chat call, as `METHOD path`. */
    calls: [] as string[],
    /** The text of each message the panel sent. */
    messages: [] as string[],
    interrupts: 0,
    /** Answers the named route once with a refusal: `start`, `list`, `message`, `interrupt`, `end`, `events`. */
    refuseNext(route: 'start' | 'list' | 'message' | 'interrupt' | 'end' | 'events', status: number, body: unknown) {
      refuse[route] = { status, body };
    },
    /** Whether the next stream connection is refused (`refuseNext('events', …)`); the browser sees no status. */
    takeStreamRefusal(): boolean {
      return take('events') !== undefined;
    },
    /** Adds a live session, as one that survived a reload. */
    seed(repo = repos[0]): Session {
      const s: Session = { sessionId: UUID(++seq), repo, startedAt: '2026-12-23T09:00:00Z', events: [] };
      sessions.set(s.sessionId, s);
      return s;
    },
    /** The chat process writes one event; every open stream of the session receives it. */
    emit(sessionId: string, fields: ChatEvent) {
      const s = sessions.get(sessionId)!;
      const e = { id: `${s.events.length + 1}`, fields };
      s.events.push(e);
      act(() => {
        for (const es of FakeEventSource.instances) if (es.url.includes(sessionId)) es.deliver(e);
      });
    },
    /** The session ends on the chat process's side (idle, crash): Core's streams close and later calls answer 404. */
    vanish(sessionId: string) {
      sessions.delete(sessionId);
      act(() => {
        for (const es of FakeEventSource.instances) if (es.url.includes(sessionId)) es.drop();
      });
    },
    /** The browser reconnects every dropped stream. */
    reconnect() {
      act(() => {
        for (const es of FakeEventSource.instances) if (es.readyState === 0) es.connect();
      });
    },
    /** The next start waits until the returned function is called, as a start does while the chat process comes up. */
    holdStart(): () => void {
      let release!: () => void;
      held = new Promise<void>((r) => (release = r));
      return release;
    },
    streams(sessionId?: string) {
      return FakeEventSource.instances.filter((es) => sessionId === undefined || es.url.includes(sessionId));
    },
  };

  let held: Promise<void> | null = null;
  const take = (route: keyof typeof refuse) => {
    const r = refuse[route];
    delete refuse[route];
    return r;
  };
  const csrfOk = (h: Headers) => h.get('X-CSRFToken') === 'tok';
  const mine = (id: string) => sessions.get(id);

  api.on(async (req) => {
    if (!req.path.startsWith('/api/chat/')) return undefined;
    chat.calls.push(`${req.method} ${req.path}`);
    if (req.method !== 'GET' && !csrfOk(req.headers)) return { status: 403, body: { error: 'CSRF token missing or incorrect.' } };
    const body = (): Record<string, unknown> => (typeof req.body === 'string' && req.body !== '' ? (JSON.parse(req.body) as Record<string, unknown>) : {});

    if (req.path === '/api/chat/sessions' && req.method === 'GET') {
      const r = take('list');
      if (r) return r;
      return { status: 200, body: { sessions: [...sessions.values()].map(({ sessionId, repo, startedAt }) => ({ sessionId, repo, startedAt })) } };
    }
    if (req.path === '/api/chat/sessions' && req.method === 'POST') {
      if (held !== null) {
        const wait = held;
        held = null;
        await wait;
      }
      const r = take('start');
      if (r) return r;
      const b = body();
      if (Object.keys(b).some((k) => k !== 'repo')) return { status: 400, body: { error: 'unknown key' } };
      const repo = b.repo as string | undefined;
      if (repo === undefined && repos.length !== 1) return { status: 400, body: { error: 'repo is required: the library has several repositories' } };
      if (repo !== undefined && !repos.includes(repo)) return { status: 404, body: { error: 'no such repository' } };
      if (sessions.size >= limit) return { status: 409, body: { error: `You already have ${limit} chat sessions; end one first.` } };
      const s = chat.seed(repo ?? repos[0]);
      return { status: 201, body: { sessionId: s.sessionId, repo: s.repo } };
    }
    const m = /^\/api\/chat\/sessions\/([^/]+)(\/messages|\/interrupt|\/events)?$/.exec(req.path);
    if (m === null) return { status: 404, body: { error: 'not found' } };
    const [, id, tail] = m;
    if (req.method === 'POST' && tail === '/messages') {
      const r = take('message');
      if (r) return r;
      const b = body();
      if (Object.keys(b).some((k) => k !== 'text') || typeof b.text !== 'string' || b.text === '') return { status: 400, body: { error: 'text must be a non-empty string' } };
      if (!mine(id)) return { status: 404, body: { error: 'no such session' } };
      chat.messages.push(b.text);
      return { status: 202, body: { sessionId: id, result: 'sent' } };
    }
    if (req.method === 'POST' && tail === '/interrupt') {
      const r = take('interrupt');
      if (r) return r;
      if (!mine(id)) return { status: 404, body: { error: 'no such session' } };
      chat.interrupts += 1;
      return { status: 202, body: { sessionId: id, result: 'sent' } };
    }
    if (req.method === 'DELETE' && tail === undefined) {
      const r = take('end');
      if (r) return r;
      if (!mine(id)) return { status: 404, body: { error: 'no such session' } };
      sessions.delete(id);
      return { status: 200, body: { sessionId: id, result: 'stopped' } };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  vi.stubGlobal('EventSource', function (url: string) {
    return new FakeEventSource(url, chat);
  });
  FakeEventSource.instances.length = 0;
  return chat;
}
