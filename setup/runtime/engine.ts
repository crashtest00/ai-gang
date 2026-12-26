// The project's own container engine (Pull Request Verification REQ-08), in
// which a verifier builds and runs the project's image. It is a second
// container beside the project's (Docker Templates/docker-compose.template),
// reached over TLS with the project's client certificate.
//
// Only a verifier granted `run-shell` gets its address. There is no fallback:
// a turn whose engine is missing or does not answer runs with no address, and
// the verifier reports what needs one as `unverifiable`. No session is ever
// pointed at another engine: what the runtime inherited of one is removed
// from every session's environment.
//
// What a turn starts in the engine carries the turn's own label, and is
// removed when the turn ends, however it ends. What a runtime that is gone
// left there is removed at start-up, once no verifier's turn is live.
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { Launch } from './launch.ts';
import { asVerifier, VERIFIER_USER } from './verifier-user.ts';

const ADDRESS = 'engine:2376';
// Where the project's compose file mounts the certificate, read by every
// session of the container: what keeps it from the engine's own containers is
// that nothing mounts it there.
const CERTIFICATES = '/engine-certs/client';
const LABEL = 'dev.vertair.session';
const API = '/v1.47';

// How a session names the engine to the client, and what may name another.
const ENGINE_VARIABLES = [
  'DOCKER_HOST', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_CONTEXT', 'DOCKER_CONFIG',
  'VERTAIR_ENGINE_ADDRESS', 'VERTAIR_ENGINE_CERTS', 'VERTAIR_ENGINE_LABEL',
];

const ANSWER_MS = 5 * 1000;
const REMOVE_MS = 30 * 1000;
const PRUNE_MS = 5 * 60 * 1000;
// A container that is still being removed holds its network and volumes.
const PASSES = 3;

// The engine's disk, as Docker Templates/engine/engine-disk.sh makes it, and
// the share of it in use at which the images kept for the next build go.
const DISK_BYTES = 6442450944;
const NEARLY_FULL = 0.8;

const RETRY_MS = 10 * 1000;
const RETRIES = 30;

const address = () => process.env.VERTAIR_ENGINE_ADDRESS || ADDRESS;
const certificates = () => process.env.VERTAIR_ENGINE_CERTS || CERTIFICATES;

// ---------------------------------------------------------------------------
// The engine's API
// ---------------------------------------------------------------------------

function request(method: string, target: string, timeoutMs: number): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const [host, port] = address().split(':');
    const pem = (name: string) => fs.readFileSync(path.join(certificates(), name));
    const req = https.request({
      host, port, method, path: `${API}${target}`, agent: false,
      ca: pem('ca.pem'), cert: pem('cert.pem'), key: pem('key.pem'),
      signal: AbortSignal.timeout(timeoutMs),
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let body: any = text;
        try { body = JSON.parse(text); } catch { /* `OK`, or nothing */ }
        resolve({ status: res.statusCode!, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function ask(method: string, target: string, timeoutMs = ANSWER_MS): Promise<any> {
  const { status, body } = await request(method, target, timeoutMs);
  if (status >= 300) throw new Error(`the engine answered ${method} ${target.split('?')[0]} with ${status}: ${body?.message ?? body}`);
  return body;
}

// Why no session can use the engine now, or null.
async function whyNot(): Promise<string | null> {
  if (!fs.existsSync(certificates())) return `there is no engine certificate at ${certificates()}`;
  try {
    await ask('GET', '/_ping');
  } catch (err: any) {
    return `the engine at ${address()} does not answer: ${err.message}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// A turn's engine
// ---------------------------------------------------------------------------

export interface Engine {
  // What a session needs to use it.
  env: Record<string, string>;
  // Removes what the turn started in it. Never throws.
  clear(): Promise<void>;
}

// A session's environment with no engine in it.
export function withoutEngine(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of ENGINE_VARIABLES) delete out[name];
  return out;
}

// Opens the engine for a verifier's turn, whose dispatch directory gives the
// turn's label its value. Returns why there is none when it cannot be used,
// which does not fail the turn.
export async function openEngine(launch: Launch, dispatchDir: string): Promise<Engine | string> {
  if (!launch.tools.includes('run-shell')) return 'it was not granted run-shell';
  let reason = await whyNot();
  if (!reason) {
    const key = path.join(certificates(), 'key.pem');
    await asVerifier(['test', '-r', key]).catch(() => { reason = `the user ${VERIFIER_USER} cannot read ${key}`; });
  }
  if (reason) return reason;
  const label = `${LABEL}=${path.basename(dispatchDir)}`;
  return {
    env: {
      DOCKER_HOST: `tcp://${address()}`,
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH: certificates(),
      VERTAIR_ENGINE_LABEL: label,
    },
    clear: () => clearLabel(label),
  };
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

interface Held { containers: string[]; networks: string[]; volumes: string[] }

const count = (held: Held) => held.containers.length + held.networks.length + held.volumes.length;
const filters = (value: object) => `filters=${encodeURIComponent(JSON.stringify(value))}`;

// What the engine holds: of one label, or all of it.
async function held(label?: string): Promise<Held> {
  const only = label ? { label: [label] } : {};
  const [containers, networks, volumes] = await Promise.all([
    ask('GET', `/containers/json?all=1&${filters(only)}`),
    ask('GET', `/networks?${filters({ ...only, type: ['custom'] })}`),
    ask('GET', `/volumes?${filters(only)}`),
  ]);
  return {
    containers: containers.map((c: any) => c.Id),
    networks: networks.map((n: any) => n.Id),
    volumes: (volumes.Volumes ?? []).map((v: any) => v.Name),
  };
}

// Removes each of these, and returns what could not be removed. One that is
// gone already, with its container say, is no error.
async function remove(what: Held): Promise<string[]> {
  const errors: string[] = [];
  const each = (names: string[], target: (name: string) => string) => Promise.all(names.map(async name => {
    try {
      const { status, body } = await request('DELETE', target(encodeURIComponent(name)), REMOVE_MS);
      if (status >= 300 && status !== 404) errors.push(`${name.slice(0, 12)}: ${body?.message ?? status}`);
    } catch (err: any) {
      errors.push(`${name.slice(0, 12)}: ${err.message}`);
    }
  }));
  await each(what.containers, id => `/containers/${id}?force=1&v=1`);
  await each(what.networks, id => `/networks/${id}`);
  await each(what.volumes, name => `/volumes/${name}?force=1`);
  return errors;
}

async function clearLabel(label: string): Promise<void> {
  try {
    let errors: string[] = [];
    for (let pass = 0; pass < PASSES; pass += 1) {
      const left = await held(label);
      if (!count(left)) return;
      errors = await remove(left);
    }
    if (count(await held(label))) console.error(`[runtime] The engine still holds what the turn ${label} started: ${errors.join('; ') || 'more of it appeared'}`);
  } catch (err: any) {
    console.error(`[runtime] What the turn ${label} started in the engine could not be removed: ${err.message}. The next start-up removes it`);
  }
}

// Whether a verifier's turn is live, of this runtime or another: each has a
// dispatch directory that records its user, and the start-up sweep has removed
// those of runtimes that are gone. A record that cannot be read may be one.
function verifierLive(): boolean {
  const root = path.join(os.tmpdir(), 'vertair-dispatch');
  let names: string[];
  try { names = fs.readdirSync(root); } catch (err: any) { return err.code !== 'ENOENT'; }
  return names.some(name => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, name, 'turn.json'), 'utf8')).user === VERIFIER_USER;
    } catch {
      return fs.existsSync(path.join(root, name));
    }
  });
}

// Removes the images and the build cache when they nearly fill the engine's
// disk. They are kept otherwise, for the next build.
async function pruneImages(): Promise<void> {
  const { LayersSize: images = 0, BuildCache: cache } = await ask('GET', '/system/df?type=image&type=build-cache', REMOVE_MS);
  const used = images + (cache ?? []).reduce((sum: number, entry: any) => sum + (entry.Shared ? 0 : entry.Size), 0);
  if (used < DISK_BYTES * NEARLY_FULL || verifierLive()) return;
  await ask('POST', `/images/prune?${filters({ dangling: ['false'] })}`, PRUNE_MS);
  await ask('POST', '/build/prune?all=1', PRUNE_MS);
  console.log(`[runtime] Removed the engine's cached images: they took ${Math.round(used / 2 ** 20)} MB of its ${DISK_BYTES / 2 ** 20} MB disk`);
}

// One attempt at the start-up's removal. Returns why it has to be made again.
// What there is to remove is listed before the check for live turns, so what a
// turn that starts later makes is not in the list.
async function clearLeftovers(): Promise<string | null> {
  const left = await held();
  if (verifierLive()) return 'a verifier\'s turn is live';
  if (count(left)) {
    const errors = await remove(left);
    if (errors.length) return errors.join('; ');
    console.log(`[runtime] Removed what an earlier runtime left in the engine: ${left.containers.length} containers, ${left.networks.length} networks, ${left.volumes.length} volumes`);
  }
  await pruneImages();
  return null;
}

// Removes what an earlier runtime left in the engine, before the first consumer
// starts. An engine that does not answer yet, or a live verifier's turn, delays
// it, and then it is tried again beside the consumers.
export async function clearEngine(): Promise<void> {
  if (!fs.existsSync(certificates())) {
    console.error(`[runtime] This project has no container engine (there is no certificate at ${certificates()}): its verifiers report what needs one as unverifiable`);
    return;
  }
  const attempt = async (retriesLeft: number): Promise<void> => {
    const reason = await clearLeftovers().catch((err: any) => err.message);
    if (!reason) return;
    if (retriesLeft === RETRIES || !retriesLeft) {
      console.error(`[runtime] What an earlier runtime may have left in the engine is not removed${retriesLeft ? ' yet' : ''}: ${reason}`);
    }
    if (retriesLeft) setTimeout(() => attempt(retriesLeft - 1), RETRY_MS).unref();
  };
  await attempt(RETRIES);
}
