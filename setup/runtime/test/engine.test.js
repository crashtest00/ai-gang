// The project's container engine for verifiers (Pull Request Verification
// REQ-08), through the runtime's real path: setup/runtime/main.ts runs as its
// own process against the test Redis, a fake of Core and a fake of the engine,
// an HTTPS server that asks for a client certificate as the real one does and
// holds containers, networks and volumes by label. A real engine is exercised
// on a machine of its own, not here: this suite starts none.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startFakeCore } from './fake-core.js';
import {
  addEntry, cleanupRedis, dispatchPrompt, newProject, redisClient, removeScratch, SETUP_DIR, startRuntime, statuses, taskEnvelope, tempDir, waitFor,
} from './support.js';
import { cancelHome, makeCheckout } from './cancel.test.js';

let core;
let redis;
let certs;
const projects = [];
const runtimes = [];
const engines = [];

// A certificate authority with a server's and a client's certificate, laid
// out as the engine writes them. `other` is an authority of its own.
function makeCertificates() {
  const dir = tempDir('runtime-engine-certs-');
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  for (const side of ['client', 'server']) fs.mkdirSync(path.join(dir, side));
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test ca', '-keyout', 'ca.key', '-out', 'ca.pem');
  for (const side of ['client', 'server']) {
    fs.writeFileSync(path.join(dir, `${side}.ext`), side === 'server' ? 'subjectAltName=DNS:localhost\n' : 'extendedKeyUsage=clientAuth\n');
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${side}`, '-keyout', `${side}/key.pem`, '-out', `${side}.csr`);
    openssl('x509', '-req', '-in', `${side}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', `${side}.ext`, '-out', `${side}/cert.pem`);
    fs.copyFileSync(path.join(dir, 'ca.pem'), path.join(dir, side, 'ca.pem'));
  }
  return dir;
}

// The engine's API, as far as the runtime uses it. `items` are what it holds:
// { kind, id, label }. `requests` are the calls that changed or could change it.
async function startEngine({ items = [], images = 0, answers = true } = {}) {
  const engine = { items: [...items], requests: [], images, answers, refuseOnce: new Set() };
  const pem = name => fs.readFileSync(path.join(certs, 'server', name));
  const server = https.createServer({ ca: pem('ca.pem'), cert: pem('cert.pem'), key: pem('key.pem'), requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const url = new URL(req.url, 'https://engine');
    const target = url.pathname.replace(/^\/v1\.\d+/, '');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    if (!engine.answers) return send(503, { message: 'the stand-in does not answer' });
    if (target === '/_ping') return res.end('OK');
    const wanted = JSON.parse(url.searchParams.get('filters') || '{}');
    const of = kind => engine.items.filter(i => i.kind === kind && (wanted.label ?? []).every(l => i.label === l));
    if (req.method === 'GET') {
      if (target === '/containers/json') {
        // Without all=1 the real one leaves the stopped containers out.
        return send(200, of('containers').filter(i => url.searchParams.get('all') === '1' || !i.stopped).map(i => ({ Id: i.id })));
      }
      if (target === '/networks') {
        const builtIn = wanted.type?.includes('custom') ? [] : [{ Id: 'bridge' }];
        return send(200, [...builtIn, ...of('networks').map(i => ({ Id: i.id }))]);
      }
      if (target === '/volumes') return send(200, { Volumes: of('volumes').length ? of('volumes').map(i => ({ Name: i.id })) : null });
      if (target === '/system/df') return send(200, { LayersSize: engine.images, BuildCache: null });
    }
    engine.requests.push(`${req.method} ${target}${url.search}`);
    if (req.method === 'DELETE') {
      const [, kind, id] = target.split('/');
      const item = engine.items.find(i => i.kind === kind && i.id === id);
      if (!item) return send(404, { message: 'no such item' });
      if (engine.refuseOnce.delete(id)) return send(409, { message: 'in use' });
      if (kind === 'containers' && url.searchParams.get('force') !== '1') return send(409, { message: 'running' });
      engine.items = engine.items.filter(i => i !== item);
      return send(204);
    }
    if (req.method === 'POST' && ['/images/prune', '/build/prune'].includes(target)) return send(200, {});
    return send(404, { message: `the stand-in has no ${req.method} ${target}` });
  });
  await new Promise(resolve => server.listen(0, 'localhost', resolve));
  engine.address = `localhost:${server.address().port}`;
  engine.ids = () => engine.items.map(i => i.id).sort();
  engine.hold = (label, prefix) => {
    for (const kind of ['containers', 'networks', 'volumes']) engine.items.push({ kind, id: `${prefix}-${kind}`, label });
    engine.items.push({ kind: 'containers', id: `${prefix}-stopped`, label, stopped: true });
  };
  engine.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  engines.push(engine);
  return engine;
}

before(async () => {
  certs = makeCertificates();
  core = await startFakeCore();
  redis = await redisClient();
});

after(async () => {
  for (const runtime of runtimes) await runtime.kill();
  for (const engine of engines) await engine.close();
  for (const project of projects) await cleanupRedis(redis, project);
  await redis.quit();
  await core.close();
  removeScratch();
});

const WRITER = ['read-file', 'edit-file', 'run-shell'];
const VERIFIER = ['read-file', 'run-shell'];

function setup(prefix) {
  const project = newProject(prefix);
  projects.push(project);
  return { project, token: core.addProject(project), home: cancelHome(), repo: makeCheckout() };
}

async function start(ctx, engine, { env, ...options } = {}) {
  const runtime = await startRuntime({
    home: ctx.home, project: ctx.project, token: ctx.token, core, ...options,
    env: {
      VERTAIR_CHECKOUT_DIR: ctx.repo.checkout, VERTAIR_TREES_DIR: ctx.repo.trees,
      VERTAIR_ENGINE_ADDRESS: engine?.address ?? 'localhost:1', VERTAIR_ENGINE_CERTS: path.join(certs, 'client'), ...env,
    },
  });
  runtimes.push(runtime);
  return runtime;
}

const ENGINE_ENV = 'DO sh env | grep -E "^(DOCKER_|VERTAIR_ENGINE_)" | sort';

async function turn(ctx, runtime, lines, { tools = VERIFIER, extra = [] } = {}) {
  const taskId = crypto.randomUUID();
  core.addThread(taskId, ctx.project);
  const envelope = taskEnvelope(ctx.project, taskId, dispatchPrompt([ENGINE_ENV, ...lines].join('\n'), { tools, extra }));
  await addEntry(redis, ctx.project, envelope);
  return {
    taskId,
    // The engine's variables of the session, as an object.
    variables: async () => {
      const ran = await waitFor(() => ctx.home.of('sh').find(s => s.threadId === taskId), 60000, 'the session', runtime.log);
      return Object.fromEntries(ran.out.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    },
    ended: async () => (await waitFor(async () =>
      (await statuses(redis, ctx.project, taskId)).find(s => s.correlationId === envelope.messageId), 60000, 'the turn', runtime.log)).payload,
  };
}
const release = (home, name) => fs.writeFileSync(path.join(home.dir, name), 'go\n');

// ---------------------------------------------------------------------------
// Who gets the address
// ---------------------------------------------------------------------------

// What a container's environment may name of another engine, the host's say.
const INHERITED = { DOCKER_HOST: 'unix:///var/run/docker.sock', DOCKER_CONTEXT: 'host', DOCKER_CONFIG: '/root/.docker', DOCKER_TLS: '1' };

test('REQ-08: a verifier with run-shell gets the engine\'s address, certificate and a label of its own, with or without a Pin; a writer, and a verifier without run-shell, get none, nor any that the runtime inherited', async () => {
  const ctx = setup('v12env');
  const engine = await startEngine();
  const runtime = await start(ctx, engine, { env: INHERITED });
  const labels = [];
  for (const extra of [[], [`Pin: ${ctx.repo.head}`]]) {
    const verifier = await turn(ctx, runtime, [], { extra });
    const { VERTAIR_ENGINE_LABEL: label, ...variables } = await verifier.variables();
    assert.deepEqual(variables, { DOCKER_HOST: `tcp://${engine.address}`, DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: path.join(certs, 'client') });
    assert.match(label, /^dev\.vertair\.session=[\w.-]+$/);
    labels.push(label);
    assert.equal((await verifier.ended()).status, 'completed', runtime.log());
  }
  assert.notEqual(labels[0], labels[1], 'each session has its own label');
  assert.match(runtime.log(), /as a verifier .*with the project's container engine/);

  for (const tools of [WRITER, ['read-file']]) {
    const other = await turn(ctx, runtime, [], { tools });
    assert.deepEqual(await other.variables(), {}, `tools ${tools}`);
    assert.equal((await other.ended()).status, 'completed', runtime.log());
  }
  assert.match(runtime.log(), /with no container engine: it was not granted run-shell/);
});

const UNUSABLE = [
  ['has no certificate', () => ({ VERTAIR_ENGINE_CERTS: '/nonexistent/client' }), /with no container engine: there is no engine certificate at \/nonexistent\/client/],
  ['does not answer', () => ({ VERTAIR_ENGINE_ADDRESS: 'localhost:1' }), /with no container engine: the engine at localhost:1 does not answer/],
  ['answers with an error', engine => { engine.answers = false; return {}; }, /with no container engine: the engine at \S+ does not answer: .*503/],
  ['has a certificate the verifier\'s user cannot read', (engine, ctx) => {
    const sudo = path.join(ctx.home.bin, 'sudo');
    fs.writeFileSync(sudo, fs.readFileSync(sudo, 'utf8').replace('exec "$@"', 'case "$*" in *"test -r "*/key.pem) exit 1;; esac\nexec "$@"'));
    return {};
  }, /with no container engine: the user verifier cannot read \S+key\.pem/],
];
for (const [what, make, says] of UNUSABLE) {
  test(`REQ-08: with an engine that ${what}, the verifier's turn runs with no address of any engine, and the runtime says why`, async () => {
    const ctx = setup('v12none');
    const engine = await startEngine();
    const env = make(engine, ctx);
    const runtime = await start(ctx, engine, { env: { ...INHERITED, ...env } });
    const verifier = await turn(ctx, runtime, []);
    assert.deepEqual(await verifier.variables(), {}, 'never the host\'s engine instead');
    assert.equal((await verifier.ended()).status, 'completed', runtime.log());
    assert.match(runtime.log(), says);
  });
}

// ---------------------------------------------------------------------------
// The end of a turn
// ---------------------------------------------------------------------------

test('REQ-08: a turn that completes, fails or is cancelled leaves no container, network or volume of its label, while those of another verifier\'s turn stay', async () => {
  const ctx = setup('v12end');
  const engine = await startEngine();
  const runtime = await start(ctx, engine);
  const other = await turn(ctx, runtime, ['DO wait other']);
  engine.hold((await other.variables()).VERTAIR_ENGINE_LABEL, 'other');
  const others = engine.ids();

  for (const [how, line, status] of [['done', 'DO wait done', 'completed'], ['failed', 'DO wait failed\nDO exit 3', 'failed'], ['cancelled', 'DO hang', null]]) {
    const ended = await turn(ctx, runtime, [line]);
    engine.hold((await ended.variables()).VERTAIR_ENGINE_LABEL, how);
    // A network is still in use while its container goes: tried again.
    engine.refuseOnce.add(`${how}-networks`);
    if (status) {
      release(ctx.home, how);
      assert.equal((await ended.ended()).status, status, runtime.log());
    } else {
      core.setStatus(ended.taskId, 'cancelled');
    }
    await waitFor(() => engine.items.every(i => !i.id.startsWith(how)), 30000, `what the ${how} turn started to go`, () => `${runtime.log()}\n${engine.ids()}`);
    assert.deepEqual(engine.ids(), others, `the other verifier's stay after the ${how} turn`);
  }
  release(ctx.home, 'other');
  await other.ended();
  await waitFor(() => !engine.items.length, 30000, 'the other turn\'s to go', runtime.log);
  assert.ok(engine.requests.every(r => !r.startsWith('POST')), 'the cached images are kept');
});

test('REQ-08: an engine that stops during a turn does not change the turn\'s result, and the runtime says what it could not remove', async () => {
  const ctx = setup('v12stop');
  const engine = await startEngine();
  const runtime = await start(ctx, engine);
  const verifier = await turn(ctx, runtime, ['DO wait go']);
  const label = (await verifier.variables()).VERTAIR_ENGINE_LABEL;
  engine.answers = false;
  release(ctx.home, 'go');
  assert.equal((await verifier.ended()).status, 'completed', runtime.log());
  assert.ok(runtime.log().includes(`What the turn ${label} started in the engine could not be removed`), runtime.log());
});

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------

test('REQ-08: a runtime that starts after one that was killed removes all it left in the engine before it consumes, and keeps the images', async () => {
  const ctx = setup('v12kill');
  const engine = await startEngine({ images: 4 * 2 ** 30 });
  const first = await start(ctx, engine);
  const verifier = await turn(ctx, first, ['DO hang']);
  engine.hold((await verifier.variables()).VERTAIR_ENGINE_LABEL, 'left');
  // One the verifier gave no label.
  engine.items.push({ kind: 'containers', id: 'unlabelled' });
  await first.kill();
  assert.equal(engine.items.length, 5);
  const second = await start(ctx, engine, { hostname: `${ctx.project}-second` });
  assert.deepEqual(engine.ids(), [], second.log());
  assert.ok(second.log().indexOf('Removed what an earlier runtime left in the engine: 3 containers, 1 networks, 1 volumes') < second.log().indexOf('Consuming'), second.log());
  assert.ok(engine.requests.every(r => !r.startsWith('POST')), 'below the limit the cached images are kept');
});

test('REQ-08: while a verifier\'s turn of another runtime is live, start-up removes nothing, and removes what is left once the turn has ended', async () => {
  const ctx = setup('v12live');
  const engine = await startEngine({ images: 6 * 2 ** 30 });
  engine.answers = false;
  const first = await start(ctx, engine);
  engine.answers = true;
  const verifier = await turn(ctx, first, ['DO wait go']);
  engine.hold((await verifier.variables()).VERTAIR_ENGINE_LABEL, 'live');
  engine.items.push({ kind: 'containers', id: 'left' });
  const second = await start(ctx, engine, { hostname: `${ctx.project}-second` });
  assert.match(second.log(), /is not removed yet: a verifier's turn is live/);
  assert.equal(engine.items.length, 5);
  assert.deepEqual(engine.requests, []);
  release(ctx.home, 'go');
  await verifier.ended();
  await waitFor(() => !engine.items.length, 30000, 'the leftover to go', () => `${second.log()}\n${engine.ids()}`);
});

test('REQ-08: with the engine\'s disk nearly full, start-up removes the cached images and the build cache', async () => {
  const ctx = setup('v12full');
  const engine = await startEngine({ images: 5 * 2 ** 30 });
  await start(ctx, engine);
  assert.deepEqual(engine.requests.map(r => r.split('?')[0]), ['POST /images/prune', 'POST /build/prune']);
  assert.match(decodeURIComponent(engine.requests[0]), /"dangling":\["false"\]/, 'those with a name too');
});

test('REQ-08: an engine that answers only after the runtime has started is cleared then', async () => {
  const ctx = setup('v12late');
  const engine = await startEngine({ items: [{ kind: 'containers', id: 'left' }] });
  engine.answers = false;
  const runtime = await start(ctx, engine);
  assert.match(runtime.log(), /is not removed yet: the engine answered/);
  engine.answers = true;
  await waitFor(() => !engine.items.length, 30000, 'the leftover to go', runtime.log);
});

test('REQ-08: the runtime and the engine\'s disk helper agree on the disk\'s size', () => {
  const helper = fs.readFileSync(path.join(SETUP_DIR, '..', 'Docker Templates', 'engine', 'engine-disk.sh'), 'utf8');
  const runtime = fs.readFileSync(path.join(SETUP_DIR, 'runtime', 'engine.ts'), 'utf8');
  assert.equal(/^const DISK_BYTES = (\d+);$/m.exec(runtime)[1], /^size=(\d+)$/m.exec(helper)[1]);
});
