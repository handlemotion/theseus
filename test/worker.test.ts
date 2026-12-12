import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker, { type Env } from '../worker/index.ts';
import { deriveSecret, signBody } from '../src/protocol.ts';
import { FakeBoat } from './fake-boat.ts';

/** The three methods of a KV namespace that the store uses. */
function fakeKv(): Env['THESEUS_KV'] & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k) ?? null, put: async (k, v) => void map.set(k, v), delete: async (k) => void map.delete(k) };
}

test('the Worker: a signed request starts a resize, and the cron finishes what the request left', async () => {
  const boat = await new FakeBoat().start();
  const realFetch = globalThis.fetch;
  // The Worker's boat client talks to https://boat.dev; send that to the fake.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => realFetch(String(input).replace('https://boat.dev/api/v1', boat.url), init)) as typeof fetch;
  try {
    boat.add('bx_worker01', 'small');
    const kv = fakeKv();
    const env: Env = { BOAT_API_KEY: boat.apiKey, THESEUS_SECRET: 'worker-secret', THESEUS_KV: kv };
    const body = JSON.stringify({ v: 1, id: 'req_w1', sandboxId: 'bx_worker01', direction: 'grow', reason: 'oom_kill', urgent: true, at: Date.now() });
    // The request context ends at once here, as if the 30 seconds had run out: nothing in the background completes.
    const res = await worker.fetch(new Request('https://theseus.example.workers.dev/request', { method: 'POST', body, headers: await signBody(await deriveSecret('worker-secret', 'bx_worker01'), body) }), env, { waitUntil: () => undefined });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { action: string }).action, 'resizing');
    assert.ok([...kv.map.keys()].some((k) => k.startsWith('theseus:sandbox:')), 'the resize is in KV');
    // The cron tick carries it to the end.
    const background: Promise<unknown>[] = [];
    for (let i = 0; i < 3 && boat.sandboxes.get('bx_worker01')?.type !== 'default'; i++) {
      worker.scheduled(null, env, { waitUntil: (p) => void background.push(p) });
      await Promise.all(background);
    }
    assert.equal(boat.sandboxes.get('bx_worker01')?.type, 'default');
    assert.equal(boat.sandboxes.get('bx_worker01')?.state, 'ready');
    assert.ok(![...kv.map.values()].join('').includes(boat.apiKey));
    const bad = await worker.fetch(new Request('https://theseus.example.workers.dev/request', { method: 'POST', body, headers: await signBody('wrong', body) }), env, { waitUntil: () => undefined });
    assert.equal(bad.status, 401);
  } finally {
    globalThis.fetch = realFetch;
    await boat.close();
  }
});
