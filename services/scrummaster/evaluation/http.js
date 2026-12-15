'use strict';

// The harness's own HTTP calls (Node's built-in fetch; no new dependency).
// A Session keeps cookies by hand, because Core's admin login is a session
// cookie plus a CSRF token and nothing here may follow a redirect blindly.

const DEFAULT_TIMEOUT_MS = 60000;

class HttpError extends Error {
  constructor(method, url, status, body) {
    super(`${method} ${url} answered ${status}: ${String(body).slice(0, 400)}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

class Session {
  constructor() {
    this.cookies = new Map();
  }

  cookie(name) {
    return this.cookies.get(name);
  }

  remember(response) {
    for (const line of response.headers.getSetCookie ? response.headers.getSetCookie() : []) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      this.cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }

  // Returns { status, headers, text, json }. Never follows a redirect and never
  // throws on a non-2xx status; callers decide what a status means.
  async request(method, url, { headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const sent = { ...headers };
    if (this.cookies.size > 0) sent.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const response = await fetch(url, {
      method, headers: sent, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    this.remember(response);
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = undefined;
    }
    return { status: response.status, headers: response.headers, text, json };
  }
}

// A JSON call that must succeed (2xx), or throws HttpError.
async function callJson(session, method, url, { body, headers = {}, timeoutMs } = {}) {
  const sent = { Accept: 'application/json', ...headers };
  if (body !== undefined) sent['Content-Type'] = 'application/json';
  const reply = await session.request(method, url, {
    headers: sent, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs,
  });
  if (reply.status < 200 || reply.status >= 300) throw new HttpError(method, url, reply.status, reply.text);
  return reply.json;
}

function trimUrl(url) {
  return String(url).replace(/\/+$/, '');
}

module.exports = { Session, HttpError, callJson, trimUrl };
