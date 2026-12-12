import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { createBoatClient } from '../src/boat.ts';
import { Controller } from '../src/controller.ts';
import { createHandler } from '../src/handler.ts';
import { deriveSecret, isResizeRequest, signBody, verifyBoatWebhook, verifyBody, type ResizeRequest } from '../src/protocol.ts';
import { FakeBoat } from './fake-boat.ts';

const ID = 'bx_test0002';
const SECRET = 'a-shared-secret-for-tests';
let boat: FakeBoat;
let controller: Controller;

beforeEach(async () => {
  boat = await new FakeBoat().start();
  boat.add(ID, 'small');
  controller = new Controller({
    boat: createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
  });
});

afterEach(async () => {
  await boat.close();
});

function ask(over: Partial<ResizeRequest> = {}): ResizeRequest {
  return { v: 1, id: 'req_' + Math.random().toString(16).slice(2), sandboxId: ID, direction: 'grow', reason: 'low_memory', urgent: true, at: Date.now(), ...over };
}

async function post(handler: (r: Request) => Promise<Response>, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await handler(new Request('https://controller.test' + path, { method: 'POST', body, headers }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test('a signed request from an agent is carried out', async () => {
  const handler = createHandler({ controller, secret: SECRET });
  const body = JSON.stringify(ask());
  const r = await post(handler, '/request', body, await signBody(SECRET, body));
  assert.equal(r.status, 200);
  assert.equal(r.json['action'], 'resizing');
  assert.equal(r.json['to'], 'default');
  // With no waitUntil the handler finishes the resize before it answers.
  assert.equal(boat.sandboxes.get(ID)?.type, 'default');
});

test('with waitUntil the answer comes at once and the resize carries on behind it', async () => {
  const pending: Promise<unknown>[] = [];
  const handler = createHandler({ controller, secret: SECRET, waitUntil: (p) => void pending.push(p) });
  const body = JSON.stringify(ask());
  const r = await post(handler, '/request', body, await signBody(SECRET, body));
  assert.equal(r.json['action'], 'resizing');
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(boat.sandboxes.get(ID)?.type, 'default');
});

test('unsigned, badly signed, stale and tampered requests are refused and change nothing', async () => {
  const handler = createHandler({ controller, secret: SECRET });
  const body = JSON.stringify(ask());
  assert.equal((await post(handler, '/request', body, {})).status, 401);
  assert.equal((await post(handler, '/request', body, await signBody('another secret', body))).status, 401);
  assert.equal((await post(handler, '/request', body, await signBody(SECRET, body, Date.now() - 10 * 60_000))).status, 401);
  const tampered = body.replace('"grow"', '"shrink"');
  assert.equal((await post(handler, '/request', tampered, await signBody(SECRET, body))).status, 401);
  assert.equal((await post(handler, '/request', '{not json', await signBody(SECRET, '{not json'))).status, 400);
  const notARequest = JSON.stringify({ hello: 1 });
  assert.equal((await post(handler, '/request', notARequest, await signBody(SECRET, notARequest))).status, 400);
  assert.deepEqual(boat.writes(), []);
});

test('an agent cannot force its way past the cooldown', async () => {
  const handler = createHandler({ controller, secret: SECRET });
  await controller.grow(ID);
  const body = JSON.stringify(ask({ direction: 'shrink', reason: 'idle', urgent: false, force: true }));
  const r = await post(handler, '/request', body, await signBody(SECRET, body));
  assert.equal(r.status, 409);
  assert.equal(r.json['reason'], 'cooldown');
});

test('one secret per sandbox: an unknown sandbox gets the same answer as a bad signature', async () => {
  const handler = createHandler({ controller, secret: (id) => (id === ID ? SECRET : null) });
  const good = JSON.stringify(ask());
  assert.equal((await post(handler, '/request', good, await signBody(SECRET, good))).status, 200);
  const other = JSON.stringify(ask({ sandboxId: 'bx_other001' }));
  const r = await post(handler, '/request', other, await signBody(SECRET, other));
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { ok: false, error: 'unauthorized' });
});

test('with a master secret each sandbox has its own secret and cannot ask for another sandbox', async () => {
  boat.add('bx_other001', 'small');
  const handler = createHandler({ controller, masterSecret: 'master-secret' });
  const mine = await deriveSecret('master-secret', ID);
  assert.notEqual(mine, await deriveSecret('master-secret', 'bx_other001'));
  // Signed with this sandbox's secret, but asking for the other one: refused.
  const forOther = JSON.stringify(ask({ sandboxId: 'bx_other001' }));
  assert.equal((await post(handler, '/request', forOther, await signBody(mine, forOther))).status, 401);
  // The master secret itself is not a sandbox secret either.
  const forMe = JSON.stringify(ask());
  assert.equal((await post(handler, '/request', forMe, await signBody('master-secret', forMe))).status, 401);
  assert.deepEqual(boat.writes(), []);
  assert.equal((await post(handler, '/request', forMe, await signBody(mine, forMe))).status, 200);
  assert.equal(boat.sandboxes.get(ID)?.type, 'default');
  assert.equal(boat.sandboxes.get('bx_other001')?.type, 'small');
  assert.throws(() => createHandler({ controller }), /masterSecret or secret/);
});

test('/advance moves resizes in progress and needs the signature', async () => {
  const handler = createHandler({ controller, secret: SECRET });
  await controller.request({ sandboxId: ID, direction: 'grow', force: true });
  assert.equal((await post(handler, '/advance', '{}', {})).status, 401);
  const r = await post(handler, '/advance', '{}', await signBody(SECRET, '{}'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json['active'], [{ sandboxId: ID, phase: 'stop' }]);
});

test('a boat webhook is checked the way boat documents it, and moves the resize on', async () => {
  const hookSecret = 'whsec_from_boat';
  const handler = createHandler({ controller, secret: SECRET, boatWebhookSecret: hookSecret });
  await controller.request({ sandboxId: ID, direction: 'grow', force: true });
  const body = JSON.stringify({ id: 'evt_1', type: 'sandbox.archived', createdAt: new Date().toISOString(), data: { sandbox: { id: ID }, state: 'archived' } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  // Computed here with node:crypto exactly as in boat's docs: HMAC_SHA256(secret, delivery + "." + timestamp + "." + body).
  const signature = 'v1=' + createHmac('sha256', hookSecret).update('evt_1.' + timestamp + '.' + body).digest('hex');
  const headers = { 'x-ascii-delivery': 'evt_1', 'x-ascii-timestamp': timestamp, 'x-ascii-signature': signature, 'x-ascii-event': 'sandbox.archived' };
  assert.equal((await post(handler, '/boat', body, { ...headers, 'x-ascii-signature': 'v1=' + '0'.repeat(64) })).status, 401);
  assert.equal((await post(handler, '/boat', body, headers)).status, 200);
  assert.equal(boat.sandboxes.get(ID)?.type, 'default');
  assert.deepEqual(await verifyBoatWebhook(hookSecret, body, new Headers(headers)), { ok: true });
  // Without a webhook secret the route does not exist.
  assert.equal((await post(createHandler({ controller, secret: SECRET }), '/boat', body, headers)).status, 404);
});

test('health, unknown routes, wrong methods and oversized bodies', async () => {
  const handler = createHandler({ controller, secret: SECRET, maxBodyBytes: 100 });
  const health = await handler(new Request('https://controller.test/health'));
  assert.deepEqual(await health.json(), { ok: true, service: 'theseus' });
  assert.equal((await handler(new Request('https://controller.test/request'))).status, 405);
  assert.equal((await post(handler, '/nope', '{}', {})).status, 404);
  assert.equal((await post(handler, '/request', 'x'.repeat(200), {})).status, 413);
});

test('signBody and verifyBody agree, and the signature is the documented HMAC', async () => {
  const body = '{"a":1}';
  const now = 1_800_000_000_000;
  const headers = await signBody(SECRET, body, now);
  assert.equal(headers['x-theseus-timestamp'], '1800000000');
  assert.equal(headers['x-theseus-signature'], 'v1=' + createHmac('sha256', SECRET).update('1800000000.' + body).digest('hex'));
  assert.deepEqual(await verifyBody(SECRET, body, new Headers(headers), now), { ok: true });
  assert.equal((await verifyBody(SECRET, body + ' ', new Headers(headers), now)).ok, false);
  assert.equal((await verifyBody(SECRET, body, new Headers(headers), now + 301_000)).ok, false);
});

test('isResizeRequest accepts what the agent sends and rejects the rest', () => {
  assert.equal(isResizeRequest(ask()), true);
  assert.equal(isResizeRequest({ ...ask(), direction: 'sideways' }), false);
  assert.equal(isResizeRequest({ ...ask(), v: 2 }), false);
  assert.equal(isResizeRequest({ ...ask(), id: 'x'.repeat(200) }), false);
  assert.equal(isResizeRequest(null), false);
});
