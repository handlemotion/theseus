import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { inspect } from 'node:util';
import { BoatError, createBoatClient, redact } from '../src/boat.ts';
import { Controller, ResizeRefused, type ControllerEvent, type ControllerOptions } from '../src/controller.ts';
import { FileStore } from '../src/node/file-store.ts';
import { MemoryStore } from '../src/store.ts';
import { FakeBoat, type FakeSandbox } from './fake-boat.ts';

const ID = 'bx_test0001';
let boat: FakeBoat;
let events: ControllerEvent[];
let calls: string[];

beforeEach(async () => {
  boat = await new FakeBoat().start();
  boat.add(ID, 'small');
  events = [];
  calls = [];
});

afterEach(async () => {
  await boat.close();
});

/** A controller wired to the fake. Waits are cut to a few milliseconds so a resize takes well under a second. */
function controller(over: Partial<ControllerOptions> = {}): Controller {
  return new Controller({
    boat: createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url }),
    store: new MemoryStore(),
    onEvent: (e) => events.push(e),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
    hooks: {
      beforeStop: (ctx) => void calls.push('beforeStop ' + ctx.from + '->' + ctx.to),
      afterResume: (ctx) => void calls.push('afterResume ' + ctx.to + ' resized=' + ctx.resized + (ctx.sameMachine ? ' same machine' : '')),
      onAbort: (ctx) => void calls.push('onAbort ' + ctx.why),
    },
    ...over,
  });
}

const box = (): FakeSandbox => boat.sandboxes.get(ID) as FakeSandbox;
const state = (): string => boat.sandboxes.get(ID)?.state ?? 'missing';
const size = (): string => boat.sandboxes.get(ID)?.type ?? 'missing';
const stops = (): number => boat.writes().filter((w) => w.endsWith('/stop')).length;
const resumes = (): { type?: string }[] => boat.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/resume')).map((r) => (r.body ?? {}) as { type?: string });

async function settled(): Promise<void> {
  // Let the fake finish its timed state change before reading it directly.
  await new Promise((resolve) => setTimeout(resolve, 60));
  await createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url }).getSandbox(ID);
}

test('grow: checkpoint, stop, resume on the next size, hooks around it', async () => {
  const c = controller();
  const { reply, op } = await c.grow(ID);
  assert.equal(reply.action, 'resizing');
  assert.equal(op?.outcome, 'resized');
  assert.equal(op?.from, 'small');
  assert.equal(op?.to, 'default');
  assert.equal(size(), 'default');
  assert.equal(state(), 'ready');
  assert.deepEqual(boat.writes(), ['POST /sandboxes/' + ID + '/stop', 'POST /sandboxes/' + ID + '/resume']);
  assert.deepEqual(resumes(), [{ type: 'default' }]);
  assert.deepEqual(calls, ['beforeStop small->default', 'afterResume default resized=true']);
  assert.equal(boat.startsUsed, 1, 'one resize is one boat start');
  assert.ok((op?.timings.totalMs ?? 0) > 0 && op?.timings.stopMs !== undefined && op?.timings.resumeMs !== undefined);
  const status = await c.status(ID);
  assert.equal(status.sandbox.type, 'default');
  assert.equal(status.resizesLast24h, 1);
  assert.equal(status.op, null);
  assert.deepEqual(status.rungs, ['small', 'default']);
});

test('the hook scripts in the sandbox are run before the stop and after the resume', async () => {
  const c = controller();
  await c.grow(ID);
  const inBox = boat.commands.map((cmd) => ({ what: /theseus hook (\w+)/.exec(cmd.command)?.[1], user: cmd.user, op: JSON.parse(cmd.stdin ?? '{}') as { from: string; to: string } }));
  assert.deepEqual(inBox.map((x) => x.what), ['checkpoint', 'resume']);
  assert.ok(inBox.every((x) => x.user === 'root' && x.op.from === 'small' && x.op.to === 'default'));
  const order = boat.requests.filter((r) => r.method === 'POST').map((r) => r.path.split('/').pop());
  assert.deepEqual(order, ['commands', 'stop', 'resume', 'commands'], 'checkpoint comes before the stop, resume hooks after the resume');
});

test('shrink goes one size down', async () => {
  box().type = 'default';
  const { op } = await controller().shrink(ID);
  assert.equal(op?.outcome, 'resized');
  assert.equal(size(), 'small');
  assert.deepEqual(resumes(), [{ type: 'small' }]);
});

test('large is skipped cleanly when the plan does not include it: nothing is stopped', async () => {
  boat.available = ['small', 'default'];
  box().type = 'default';
  const c = controller({ policy: { maxSize: 'large' } });
  const { reply, op } = await c.grow(ID);
  assert.equal(reply.ok, false);
  assert.equal(reply.reason, 'size_unavailable');
  assert.match(reply.message ?? '', /\$100\/month plan/);
  assert.equal(op, null);
  assert.deepEqual(boat.writes(), [], 'no stop and no resume were sent');
  assert.equal(state(), 'ready');
  // With the bigger plan the same request goes through.
  boat.available = ['small', 'default', 'large'];
  assert.equal((await c.grow(ID)).op?.to, 'large');
});

test('at the maximum size a grow is refused without touching the sandbox', async () => {
  box().type = 'default';
  const { reply } = await controller().grow(ID);
  assert.equal(reply.reason, 'at_max');
  assert.deepEqual(boat.writes(), []);
});

test('boat refuses the new size at resume time: the sandbox comes back on its old size', async () => {
  // The key cannot read /limits, so the plan check is blind and the refusal only shows at the resume.
  boat.limitsForbidden = true;
  boat.available = ['small', 'default'];
  box().type = 'default';
  const c = controller({ policy: { maxSize: 'large' } });
  const { op } = await c.grow(ID);
  assert.equal(op?.outcome, 'fell_back');
  assert.match(op?.error ?? '', /machine_class_plan_required/);
  await settled();
  assert.equal(state(), 'ready', 'the sandbox is running, not left stopped');
  assert.equal(size(), 'default');
  assert.deepEqual(resumes(), [{ type: 'large' }, {}], 'second resume keeps the old size');
  // Real boat hands the old machine back here (measured 2026-12-12): the processes are still running.
  assert.deepEqual(calls.at(-1), 'afterResume large resized=false same machine');
  assert.equal(op?.sameMachine, true);
  assert.ok(events.some((e) => e.type === 'fell_back'));
  const status = await c.status(ID);
  assert.equal(status.history.at(-1)?.ok, false);
  assert.equal(status.resizesLast24h, 1, 'the failed attempt counts against the budget');
});

test('a fall-back onto a new machine is reported as one: the work there has to be started again', async () => {
  boat.limitsForbidden = true;
  boat.available = ['small', 'default'];
  boat.warmResume = false;
  box().type = 'default';
  const { op } = await controller({ policy: { maxSize: 'large' } }).grow(ID);
  assert.equal(op?.outcome, 'fell_back');
  assert.equal(op?.sameMachine, undefined);
  assert.deepEqual(calls.at(-1), 'afterResume large resized=false');
});

test('an organization wallet is sent with every call', async () => {
  const seen: (string | null)[] = [];
  const client = createBoatClient({
    apiKey: boat.apiKey,
    baseUrl: boat.url,
    org: 'acme',
    fetch: (url, init) => {
      seen.push(new Headers(init?.headers).get('x-boat-org'));
      return fetch(url, init);
    },
  });
  await client.getSandbox(ID);
  await client.limits();
  assert.deepEqual(seen, ['acme', 'acme']);
});

test('shrink onto a disk that is too small falls back to the old size', async () => {
  boat.available = ['small', 'default', 'large'];
  boat.add('bx_bigdisk1', 'large', { dataGB: 80 });
  const c = controller({ policy: { maxSize: 'large' } });
  const { op } = await c.shrink('bx_bigdisk1');
  assert.equal(op?.outcome, 'fell_back');
  assert.match(op?.error ?? '', /type_too_small/);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await c.status('bx_bigdisk1')).sandbox.type, 'large');
  assert.equal((await c.status('bx_bigdisk1')).sandbox.state, 'ready');
});

test('a start limit at resume time is waited out, then the resize completes', async () => {
  boat.faults.push({ method: 'POST', path: /\/resume$/, status: 429, body: { code: 'rate_limited', message: 'A start limit is full', retryAfterSeconds: 1, window: 'minute' }, headers: { 'retry-after': '1' }, times: 2 });
  const { op } = await controller().grow(ID);
  assert.equal(op?.outcome, 'resized');
  assert.equal(resumes().length, 3);
  assert.ok(op?.notes.some((n) => n.includes('rate_limited')));
  assert.equal(size(), 'default');
});

test('a 503 with no machine free is retried too', async () => {
  boat.faults.push({ method: 'POST', path: /\/resume$/, status: 503, body: { code: 'no_ready_machine', message: 'No machine is ready', retryAfterSeconds: 1 } });
  const { op } = await controller().grow(ID);
  assert.equal(op?.outcome, 'resized');
});

test('boat cannot stop the sandbox: the resize is cancelled and the sandbox keeps running', async () => {
  boat.stopFails = true;
  const c = controller();
  const { op } = await c.grow(ID);
  assert.equal(op?.outcome, 'aborted');
  assert.match(op?.error ?? '', /could not stop/);
  assert.equal(state(), 'running');
  assert.equal(size(), 'small');
  assert.equal(resumes().length, 0);
  assert.ok(calls.some((x) => x.startsWith('onAbort')));
  assert.equal((await c.status(ID)).resizesLast24h, 0, 'no start was used, so the budget is untouched');
  assert.ok(boat.commands.some((cmd) => cmd.command.includes('hook abort')), 'the sandbox is told to undo its checkpoint');
});

test('a stop that never finishes is cancelled with a plain resume, not abandoned', async () => {
  boat.stopMs = 60_000;
  let now = Date.now();
  const c = controller({ now: () => now, policy: { timeouts: { stopSec: 30 } } });
  const reply = await c.request({ sandboxId: ID, direction: 'grow', force: true });
  assert.equal(reply.action, 'resizing');
  await c.advance(ID); // checkpoint
  await c.advance(ID); // stop
  assert.equal((await c.advance(ID)).op?.phase, 'wait_stopped');
  now += 31_000;
  const op = await c.settle(ID);
  assert.equal(op?.outcome, 'fell_back');
  assert.deepEqual(resumes(), [{}], 'a resume with no type takes the same machine back');
  assert.equal(state(), 'ready');
  assert.equal(boat.startsUsed, 0);
  assert.equal((await c.status(ID)).resizesLast24h, 0);
});

test('a controller that dies with the sandbox stopped: the next one finishes the resize', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'theseus-store-'));
  const first = controller({ store: new FileStore(dir) });
  assert.equal((await first.request({ sandboxId: ID, direction: 'grow', force: true })).action, 'resizing');
  await first.advance(ID); // checkpoint
  await first.advance(ID); // stop requested
  await new Promise((resolve) => setTimeout(resolve, 60));
  const { op } = await first.advance(ID);
  assert.equal(op?.phase, 'resume', 'the first controller got as far as "stopped"');
  assert.equal(state(), 'archived');
  // The first controller is gone. A new process with the same store picks the work up.
  const second = controller({ store: new FileStore(dir) });
  const done = await second.advanceAll().then(() => second.settle(ID));
  assert.equal(done?.outcome, 'resized');
  assert.equal(size(), 'default');
  assert.equal(state(), 'ready');
  assert.equal(stops(), 1, 'the stop was not sent twice');
});

test('dry run: the plan is reported and nothing is sent to boat', async () => {
  const c = controller({ policy: { dryRun: true } });
  const { reply, op } = await c.grow(ID);
  assert.equal(reply.action, 'dry_run');
  assert.equal(reply.from, 'small');
  assert.equal(reply.to, 'default');
  assert.equal(op, null);
  assert.deepEqual(boat.writes(), []);
  assert.equal(boat.commands.length, 0, 'not even the hooks run');
  assert.ok(events.some((e) => e.type === 'dry_run' && e.message.includes('would grow')));
});

test('the daily budget stops the third resize', async () => {
  const c = controller({ policy: { maxResizesPerDay: 2, cooldownSec: 0 } });
  assert.equal((await c.grow(ID)).op?.outcome, 'resized');
  assert.equal((await c.shrink(ID)).op?.outcome, 'resized');
  const third = await c.grow(ID);
  assert.equal(third.reply.reason, 'daily_budget');
  assert.equal(stops(), 2);
});

test('cooldown: what the agent asks right after a resize is refused, what a person asks is not', async () => {
  const c = controller();
  await c.grow(ID);
  const auto = await c.request({ sandboxId: ID, direction: 'shrink', reason: 'idle' });
  assert.equal(auto.reason, 'cooldown');
  assert.ok((auto.retryAfterSec ?? 0) > 200);
  assert.equal((await c.shrink(ID)).op?.outcome, 'resized');
});

test('start limits: too few starts left means no resize, and nothing is stopped', async () => {
  boat.starts = { minute: 12, hour: 60, day: 4 };
  const { reply } = await controller().grow(ID);
  assert.equal(reply.reason, 'start_limit');
  assert.deepEqual(boat.writes(), []);
});

test('a paid extra start is refused by default', async () => {
  boat.nextStartDollars = 0.03;
  assert.equal((await controller().grow(ID)).reply.reason, 'start_costs_money');
  assert.equal((await controller({ policy: { payForStarts: true } }).grow(ID)).op?.outcome, 'resized');
});

test('a veto from the host app cancels a normal resize and is overruled for an urgent one', async () => {
  const hooks = { beforeStop: () => ({ veto: true, reason: 'a deploy is running' }), onAbort: () => void calls.push('onAbort') };
  const c = controller({ hooks });
  const { op } = await c.grow(ID);
  assert.equal(op?.outcome, 'aborted');
  assert.match(op?.error ?? '', /a deploy is running/);
  assert.deepEqual(boat.writes(), []);
  assert.deepEqual(calls, ['onAbort']);
  const urgent = await c.grow(ID, { urgent: true, reason: 'oom_kill' });
  assert.equal(urgent.op?.outcome, 'resized');
  assert.ok(urgent.op?.notes.some((n) => n.includes('ignored a veto')));
});

test('a veto from a checkpoint script in the sandbox cancels the resize', async () => {
  boat.onExec = (_id, req) => ({ exitCode: 0, stdout: req.command.includes('hook checkpoint') ? '{"theseus":"hook","ran":1,"failed":0,"veto":true}\n' : '{"theseus":"hook","ran":0,"failed":0}\n', stderr: '', timedOut: false });
  const { op } = await controller().grow(ID);
  assert.equal(op?.outcome, 'aborted');
  assert.equal(stops(), 0);
});

test('a sandbox that does not answer commands is still grown', async () => {
  boat.faults.push({ method: 'POST', path: /\/commands$/, status: 504, body: { code: 'sandbox_unresponsive', message: 'The sandbox did not answer' }, times: 5 });
  const { op } = await controller().grow(ID, { urgent: true });
  assert.equal(op?.outcome, 'resized');
  assert.ok(op?.notes.some((n) => n.includes('could not run checkpoint hooks')));
});

test('canShrink lets the host app say "not now"', async () => {
  box().type = 'default';
  let busy = true;
  const c = controller({ hooks: { canShrink: () => !busy } });
  assert.equal((await c.shrink(ID)).reply.reason, 'hold');
  busy = false;
  assert.equal((await c.shrink(ID)).op?.outcome, 'resized');
});

test('the same request delivered twice is run once', async () => {
  const c = controller();
  const req = { v: 1 as const, id: 'req_abc', sandboxId: ID, direction: 'grow' as const, reason: 'oom_kill', urgent: true, at: Date.now() };
  assert.equal((await c.request(req)).action, 'resizing');
  // Again while the first is in progress: the same resize, not a second one.
  const again = await c.request(req);
  assert.equal(again.action, 'resizing');
  await c.settle(ID);
  const late = await c.request(req);
  assert.equal(late.action, 'refused');
  assert.equal(stops(), 1);
});

test('a stopped sandbox can be moved to another size with no stop at all', async () => {
  box().state = 'archived';
  const { op } = await controller().grow(ID);
  assert.equal(op?.outcome, 'resized');
  assert.equal(stops(), 0);
  assert.equal(boat.commands.length, 0, 'no hooks: there was nothing running to checkpoint');
  assert.equal(size(), 'default');
});

test('a sandbox that is starting or broken is left alone', async () => {
  box().state = 'error';
  assert.equal((await controller().grow(ID)).reply.reason, 'not_running');
});

test('boat refuses every resume: the sandbox is reported as stranded, loudly', async () => {
  boat.faults.push({ method: 'POST', path: /\/resume$/, status: 402, body: { code: 'billing_required', message: 'The wallet is empty' }, times: 99 });
  const { op } = await controller().grow(ID);
  assert.equal(op?.outcome, 'stranded');
  assert.equal(op?.stranded, true);
  assert.equal(state(), 'archived');
  assert.deepEqual(resumes(), [{ type: 'default' }, {}], 'it tried the new size, then the old one');
  assert.ok(events.some((e) => e.type === 'stranded' && e.message.includes('billing_required')));
});

test('run: grows for the command, streams its output, and goes back to the starting size', async () => {
  boat.detachedScript = [
    { status: 'running', running: true, exitCode: null, stdout: 'compiling\n', stderr: '', stdoutNextOffset: 10, stderrNextOffset: 0 },
    { status: 'exited', running: false, exitCode: 3, stdout: 'done\n', stderr: 'one warning\n', stdoutNextOffset: 15, stderrNextOffset: 12 },
  ];
  const output: string[] = [];
  const c = controller();
  const result = await c.run(ID, { command: 'npm test', minMemoryGB: 8, pollMs: 5, onOutput: (stream, chunk) => output.push(stream + ':' + chunk.trim()) });
  assert.equal(result.exitCode, 3);
  assert.equal(result.grewTo, 'default');
  assert.equal(result.shrunkTo, 'small');
  assert.deepEqual(output, ['stdout:compiling', 'stdout:done', 'stderr:one warning']);
  const detached = boat.commands.find((cmd) => cmd.detached);
  assert.equal(detached?.command, 'npm test');
  assert.deepEqual(resumes(), [{ type: 'default' }, { type: 'small' }]);
  assert.equal(size(), 'small');
  assert.equal((await c.status(ID)).holdUntil, null, 'the hold is released');
});

test('run: a sandbox that is already big enough is not resized', async () => {
  box().type = 'default';
  const result = await controller().run(ID, { command: 'true', minMemoryGB: 8, pollMs: 5 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.grewTo, null);
  assert.deepEqual(boat.writes(), []);
});

test('run: when the size it needs is not allowed, the command does not start', async () => {
  await assert.rejects(controller().run(ID, { command: 'npm test', minMemoryGB: 16, pollMs: 5 }), ResizeRefused);
  assert.equal(boat.commands.filter((cmd) => cmd.detached).length, 0);
});

test('poll: a request the agent left in its status file is carried out', async () => {
  const pending = { v: 1, id: 'req_from_agent', sandboxId: ID, direction: 'grow', reason: 'low_memory', urgent: true, at: Date.now() };
  boat.onExec = (_id, req) => ({ exitCode: 0, stdout: req.command.includes('status.json') ? JSON.stringify({ v: 1, request: pending }) : '{"theseus":"hook","ran":0,"failed":0}', stderr: '', timedOut: false });
  const c = controller();
  const { reply } = await c.poll(ID);
  assert.equal(reply?.action, 'resizing');
  await c.settle(ID);
  assert.equal(size(), 'default');
  // The status file still shows the same request after the resume; it is not run again.
  assert.equal((await c.poll(ID)).reply, null);
  assert.equal(stops(), 1);
});

test('poll: a refusal is passed back to the agent so it stops asking', async () => {
  box().type = 'default';
  const pending = { v: 1, id: 'req_at_max', sandboxId: ID, direction: 'grow', reason: 'low_memory', at: Date.now() };
  boat.onExec = (_id, req) => ({ exitCode: 0, stdout: req.command.includes('status.json') ? JSON.stringify({ v: 1, request: pending }) : '', stderr: '', timedOut: false });
  const { reply } = await controller().poll(ID);
  assert.equal(reply?.reason, 'at_max');
  const ack = boat.commands.find((cmd) => cmd.command.includes('theseus ack'));
  assert.equal((JSON.parse(ack?.stdin ?? '{}') as { reason?: string }).reason, 'at_max');
});

test('poll: a sandbox with no agent and nothing pending is a no-op', async () => {
  const r = await controller().poll(ID);
  assert.deepEqual(r, { agent: null, reply: null, op: null });
});

test('observe: with no agent, boat metrics near the limit ask for a grow', async () => {
  const now = Date.now();
  boat.metricsSeries = [0, 1, 2, 3].map((i) => ({ ts: now - (3 - i) * 30_000, cpuPct: 40, memPct: 96, memUsedMB: 3700, memTotalMB: 3900 }));
  const c = controller();
  const reply = await c.observe(ID);
  assert.equal(reply?.action, 'resizing');
  assert.equal(reply?.reason, 'low_memory');
  await c.settle(ID);
  assert.equal(size(), 'default');
  boat.metricsSeries = [];
  assert.equal(await c.observe(ID), null);
});

test('the API key never appears in events, stored state, errors or the client object', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'theseus-store-'));
  const client = createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url });
  const c = controller({ store: new FileStore(dir), boat: client });
  boat.faults.push({ method: 'POST', path: /\/resume$/, status: 500, body: { code: 'http_500', message: 'upstream said: Authorization: Bearer ' + boat.apiKey } });
  await c.grow(ID);
  const stored = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const seen = JSON.stringify(events) + stored + inspect(client, { depth: 5 }) + JSON.stringify(client) + inspect(c, { depth: 6 });
  assert.ok(stored.includes('http_500'), 'the error itself was recorded');
  assert.ok(!seen.includes(boat.apiKey), 'the key leaked');
  assert.ok(!seen.includes('SECRETKEY'));
  // A wrong key gives an error that names the problem and not the key.
  const bad = createBoatClient({ apiKey: 'boat_wrong_key_0123456789', baseUrl: boat.url });
  await assert.rejects(bad.getSandbox(ID), (err: unknown) => err instanceof BoatError && err.status === 401 && !err.message.includes('boat_wrong_key'));
  assert.equal(redact('token boat_abcdefghijklmnop and Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc ?_token=xyz123'), 'token boat_[redacted] and Bearer [redacted] ?_token=[redacted]');
  assert.throws(() => createBoatClient({ apiKey: '' }), /BOAT_API_KEY/);
});

test('the client refuses an id that is not a boat sandbox id', async () => {
  const client = createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url });
  await assert.rejects(client.getSandbox('../limits'), /not a boat sandbox id/);
  await assert.rejects(client.getSandbox('bx_nope0000'), (err: unknown) => err instanceof BoatError && err.status === 404);
});

test('hold and release', async () => {
  box().type = 'default';
  const c = controller();
  await c.hold(ID, Date.now() + 60_000);
  assert.equal((await c.request({ sandboxId: ID, direction: 'shrink', reason: 'idle' })).reason, 'hold');
  await c.release(ID);
  assert.equal((await c.request({ sandboxId: ID, direction: 'shrink', reason: 'idle' })).action, 'resizing');
});
