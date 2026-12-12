import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent, type AgentConfig, type AgentStatus } from '../src/node/agent.ts';
import { FileStore, readJson, writeJsonAtomic } from '../src/node/file-store.ts';
import { freezeGroup, parseProcStat, pickGroup, thawGroup, type ProcInfo } from '../src/node/freeze.ts';
import { listHooks, runHooks } from '../src/node/hooks.ts';
import { acceptJob, drainSpool, listJobs, newSubmission, submitDone, submitJob, writeSpool } from '../src/node/jobs.ts';
import { bootId, hookAbort, hookCheckpoint, hookResume, readFrozen, readLastOp, readPending, writeFrozen } from '../src/node/ops.ts';
import { resolvePaths, type Paths } from '../src/node/paths.ts';
import { DEFAULT_PROTECT, resolvePolicy } from '../src/policy.ts';
import { verifyBody, type ControllerReply, type ResizeRequest } from '../src/protocol.ts';
import type { Sample } from '../src/signals.ts';
import { fake, loadTrace } from './helpers.ts';

function sandbox(): Paths {
  const root = mkdtempSync(join(tmpdir(), 'theseus-agent-'));
  const paths = resolvePaths(root);
  for (const d of ['checkpoint.d', 'resume.d', 'abort.d']) mkdirSync(join(paths.hooksDir, d), { recursive: true });
  mkdirSync(paths.stateDir, { recursive: true });
  mkdirSync(paths.runDir, { recursive: true });
  return paths;
}

function script(paths: Paths, event: string, name: string, body: string, mode = 0o755): string {
  const file = join(paths.hooksDir, event + '.d', name);
  writeFileSync(file, '#!/bin/sh\n' + body + '\n');
  chmodSync(file, mode);
  return file;
}

const quiet = (): void => undefined;
const OP = { opId: 'op_1', direction: 'grow' as const, from: 'small', to: 'default', reason: 'low_memory', urgent: true };

/** Feeds an agent a list of samples, one per tick, and answers its requests like a controller would. */
function harness(samples: Sample[], config: AgentConfig, answer: (req: ResizeRequest) => ControllerReply | null, extra: { size?: 'small' | 'default' | null } = {}) {
  const paths = sandbox();
  const sent: { req: ResizeRequest; headers: Headers; body: string }[] = [];
  const logs: string[] = [];
  let i = 0;
  let now = samples[0]?.t ?? 0;
  const fetchStub = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    const req = JSON.parse(body) as ResizeRequest;
    sent.push({ req, headers: new Headers(init?.headers), body });
    const reply = answer(req);
    if (!reply) throw new Error('connect ECONNREFUSED');
    return new Response(JSON.stringify(reply), { status: reply.ok ? 200 : 409 });
  }) as typeof fetch;
  const agent = new Agent({
    paths,
    config,
    log: (line) => logs.push(line),
    now: () => now,
    fetch: fetchStub,
    size: extra.size === undefined ? 'small' : extra.size,
    sampler: {
      read: () => {
        const s = samples[Math.min(i, samples.length - 1)] as Sample;
        i += 1;
        now = s.t;
        return s;
      },
    },
  });
  const run = async (): Promise<void> => {
    await agent.boot();
    for (let n = 0; n < samples.length; n++) await agent.tick();
  };
  const status = (): AgentStatus | null => readJson<AgentStatus>(join(paths.runDir, 'status.json'));
  return { agent, paths, sent, logs, run, status };
}

// --- hooks ------------------------------------------------------------------------------------

test('hooks run in name order with the resize in their environment; non-executables are skipped', async () => {
  const paths = sandbox();
  const out = join(paths.stateDir, 'order.txt');
  script(paths, 'checkpoint', '20-second', 'echo "second $THESEUS_DIRECTION $THESEUS_FROM $THESEUS_TO $THESEUS_EVENT" >> ' + out);
  script(paths, 'checkpoint', '10-first', 'echo "first $THESEUS_REASON $THESEUS_URGENT $THESEUS_OP_ID" >> ' + out);
  script(paths, 'checkpoint', '30-not-executable', 'echo never >> ' + out, 0o644);
  script(paths, 'checkpoint', '40-off.disabled', 'echo never >> ' + out);
  script(paths, 'checkpoint', 'README', 'echo never >> ' + out);
  assert.deepEqual(listHooks(join(paths.hooksDir, 'checkpoint.d')), ['10-first', '20-second']);
  const r = await hookCheckpoint(paths, resolvePolicy(), OP, quiet);
  assert.deepEqual({ ran: r.ran, failed: r.failed, veto: r.veto }, { ran: 2, failed: 0, veto: false });
  assert.equal(readFileSync(out, 'utf8'), 'first low_memory 1 op_1\nsecond grow small default checkpoint\n');
  assert.equal(readPending(paths)?.opId, 'op_1', 'the resize is written to disk before the stop');
});

test('a hook that fails is counted, one that exits 75 is a veto, one that hangs is killed', async () => {
  const paths = sandbox();
  script(paths, 'checkpoint', '10-fails', 'exit 3');
  script(paths, 'checkpoint', '20-veto', 'exit 75');
  script(paths, 'checkpoint', '30-hangs', 'sleep 30');
  const logs: string[] = [];
  const t0 = Date.now();
  const r = await runHooks(paths.hooksDir, 'checkpoint', {}, { hookSec: 0.3, totalSec: 5, log: (l) => logs.push(l) });
  assert.equal(r.ran, 3);
  assert.equal(r.veto, true);
  assert.equal(r.failed, 2, 'the failure and the timeout; a veto is not a failure');
  assert.equal(r.runs[2]?.timedOut, true);
  assert.ok(Date.now() - t0 < 4000, 'the hanging hook did not hold things up');
  // Exit 75 only means "veto" for checkpoint hooks.
  script(paths, 'resume', '10-odd', 'exit 75');
  const resume = await runHooks(paths.hooksDir, 'resume', {}, { hookSec: 5, totalSec: 5 });
  assert.deepEqual({ veto: resume.veto, failed: resume.failed }, { veto: false, failed: 1 });
});

/** Make the saved checkpoint look as if another machine took it, which is what a resize onto a new size leaves behind. */
function onNewMachine(paths: Paths): void {
  const file = join(paths.stateDir, 'pending-op.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), bootId: 'the-machine-before' }));
}

test('resume hooks run exactly once, whether the agent or the controller gets there first', async () => {
  const paths = sandbox();
  const out = join(paths.stateDir, 'resumed.txt');
  script(paths, 'resume', '10-carry-on', 'echo "$THESEUS_RESIZED $THESEUS_SIZE $THESEUS_TO" >> ' + out);
  await hookCheckpoint(paths, resolvePolicy(), OP, quiet);
  onNewMachine(paths);
  const [a, b] = await Promise.all([
    hookResume(paths, resolvePolicy(), { size: 'default' }, quiet, 'boot'),
    hookResume(paths, resolvePolicy(), { resized: true }, quiet, 'controller'),
  ]);
  assert.deepEqual([a.handled, b.handled].sort(), [false, true]);
  assert.equal(readFileSync(out, 'utf8'), '1 default default\n');
  assert.equal(readPending(paths), null);
  assert.equal(readLastOp(paths)?.opId, 'op_1');
  const again = await hookResume(paths, resolvePolicy(), null, quiet, 'controller');
  assert.equal(again.handled, false);
});

test('resume hooks are told when the sandbox came back on its old size', async () => {
  const paths = sandbox();
  const out = join(paths.stateDir, 'resumed.txt');
  script(paths, 'resume', '10-carry-on', 'echo "$THESEUS_RESIZED $THESEUS_SIZE" >> ' + out);
  await hookCheckpoint(paths, resolvePolicy(), OP, quiet);
  onNewMachine(paths);
  await hookResume(paths, resolvePolicy(), { resized: false, size: 'small' }, quiet, 'controller');
  assert.equal(readFileSync(out, 'utf8'), '0 small\n');
  assert.equal(readLastOp(paths)?.resized, false);
});

test('boat hands the same machine back: the checkpoint is undone and nothing is started again', async () => {
  // Real boat does this when the new size is refused and the sandbox is resumed on its old one:
  // the processes were never ended, so running resume.d would start a second copy of the work.
  const paths = sandbox();
  const resumed = join(paths.stateDir, 'resumed.txt');
  const undone = join(paths.stateDir, 'undone.txt');
  script(paths, 'resume', '10-carry-on', 'echo resumed >> ' + resumed);
  script(paths, 'abort', '10-undo', 'echo undone >> ' + undone);
  await hookCheckpoint(paths, resolvePolicy(), OP, quiet);
  const r = await hookResume(paths, resolvePolicy(), { resized: false, size: 'small' }, quiet, 'controller');
  assert.equal(r.handled, true);
  assert.equal(existsSync(resumed), false, 'resume.d did not run');
  assert.equal(readFileSync(undone, 'utf8'), 'undone\n');
  assert.equal(readPending(paths), null);
  assert.equal(readLastOp(paths)?.resized, false);
  assert.equal(readLastOp(paths)?.sameMachine, true);
});

test('abort removes the pending resize and runs abort.d', async () => {
  const paths = sandbox();
  const out = join(paths.stateDir, 'aborted.txt');
  script(paths, 'abort', '10-undo', 'echo undone >> ' + out);
  await hookCheckpoint(paths, resolvePolicy(), OP, quiet);
  const r = await hookAbort(paths, resolvePolicy(), quiet);
  assert.equal(r.ran, 1);
  assert.equal(readPending(paths), null);
  assert.equal(readFileSync(out, 'utf8'), 'undone\n');
});

// --- freezing ---------------------------------------------------------------------------------

const P = (pid: number, pgid: number, comm: string, rssMB: number, ppid = 1): ProcInfo => ({ pid, ppid, pgid, comm, state: 'S', rssKb: rssMB * 1024 });
// The shape of a real agent sandbox: boat's services, a desktop, a coding agent, and a test run.
const TABLE: ProcInfo[] = [
  P(1, 1, 'systemd', 12, 0),
  P(2, 0, 'kthreadd', 0, 0),
  P(40, 0, 'kswapd0', 0, 2),
  P(900, 900, 'sshd', 8),
  P(5680, 5678, 'ascii-agents-se', 108),
  P(1281, 1281, 'dockerd', 88),
  P(9406, 9406, 'claude', 300),
  P(9418, 9406, 'MainThread', 120, 9406),
  P(7000, 7000, 'npm test', 60, 9406),
  P(7001, 7000, 'node', 900, 7000),
  P(7002, 7000, 'node', 850, 7000),
  P(8000, 8000, 'chrome', 400),
  P(4242, 4242, 'theseus', 50),
];
const pick = (over: Partial<Parameters<typeof pickGroup>[1]> = {}) => pickGroup(TABLE, { protect: DEFAULT_PROTECT, selfPid: 4242, usedKb: 3000 * 1024, minSharePct: 25, ...over });

test('pickGroup takes the group that holds the most memory', () => {
  const g = pick();
  assert.equal(g?.pgid, 7000);
  assert.equal(g?.rssKb, (60 + 900 + 850) * 1024);
  assert.deepEqual(g?.pids, [7000, 7001, 7002]);
});

test('pickGroup never touches init, kernel threads, boat, ssh, docker or itself', () => {
  const g = pickGroup(TABLE.filter((p) => p.pgid !== 7000 && p.pgid !== 8000 && p.pgid !== 9406), { protect: DEFAULT_PROTECT, selfPid: 4242, usedKb: 100, minSharePct: 1 });
  assert.equal(g, null);
});

test('a protected name anywhere in a group protects the whole group', () => {
  // The coding agent is the second heaviest group. With it on the list, the test run is still picked...
  assert.equal(pick({ protect: [...DEFAULT_PROTECT, 'claude'] })?.pgid, 7000);
  // ...and if the test run shared the agent's group, nothing in that group would be paused.
  const shared = TABLE.map((p) => (p.pgid === 7000 ? { ...p, pgid: 9406 } : p));
  const g = pickGroup(shared, { protect: [...DEFAULT_PROTECT, 'claude'], selfPid: 4242, usedKb: 3000 * 1024, minSharePct: 10 });
  assert.equal(g?.pgid, 8000);
});

test('the protect list also matches the command line, because every Node program is named "MainThread"', () => {
  const table: ProcInfo[] = [
    { ...P(100, 100, 'MainThread', 500), argv: ['node', 'dorks-bridge'] },
    { ...P(200, 200, 'MainThread', 400), argv: ['node', 'vitest'] },
  ];
  const opts = { selfPid: 1, usedKb: 1000 * 1024, minSharePct: 10 };
  assert.equal(pickGroup(table, { ...opts, protect: DEFAULT_PROTECT })?.pgid, 100);
  assert.equal(pickGroup(table, { ...opts, protect: [...DEFAULT_PROTECT, 'dorks-bridge'] })?.pgid, 200);
});

test('pickGroup gives up when the heaviest group is not worth pausing, and honours a pid filter', () => {
  assert.equal(pick({ usedKb: 16_000 * 1024 }), null, '1.8 GB of 16 GB is under the 25% share');
  assert.equal(pick({ only: new Set([8000]), minSharePct: 1 })?.pgid, 8000);
});

test('parseProcStat copes with spaces and brackets in the process name', () => {
  const line = '7001 (node (test) x) S 7000 7000 7000 0 -1 4194304 100 0 0 0 5 5 0 0 20 0 11 0 12345 1000000 230400 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0';
  assert.deepEqual(parseProcStat(line), { pid: 7001, ppid: 7000, pgid: 7000, comm: 'node (test) x', state: 'S', rssKb: 230400 * 4 });
  assert.equal(parseProcStat('garbage'), null);
});

test('freezeGroup really stops a process group and thawGroup lets it run again', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const pid = child.pid as number;
  const stateOf = (): string => parseProcStat(readFileSync('/proc/' + pid + '/stat', 'utf8'))?.state ?? '?';
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(parseProcStat(readFileSync('/proc/' + pid + '/stat', 'utf8'))?.pgid, pid, 'the child leads its own group');
    assert.equal(freezeGroup(pid), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(stateOf(), 'T', 'stopped');
    assert.equal(thawGroup(pid), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(stateOf(), 'S', 'sleeping again');
  } finally {
    child.kill('SIGKILL');
  }
  assert.equal(freezeGroup(999_999_999), false);
  // With a pid list only those processes are signalled, not the whole group.
  const a = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const b = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const st = (p: number): string => parseProcStat(readFileSync('/proc/' + p + '/stat', 'utf8'))?.state ?? '?';
    assert.equal(freezeGroup(a.pid as number, [b.pid as number]), true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([st(a.pid as number), st(b.pid as number)], ['S', 'T']);
    thawGroup(a.pid as number, [b.pid as number]);
  } finally {
    a.kill('SIGKILL');
    b.kill('SIGKILL');
  }
});

// --- the agent --------------------------------------------------------------------------------

test('agent on the oom-ramp trace: one signed request goes out before the kill, and the status file shows it', async () => {
  const samples = loadTrace('oom-ramp');
  const killAt = samples.find((s) => s.oomKills > 0)?.t ?? 0;
  const h = harness(samples, { sandboxId: 'bx_agent001', notify: { url: 'https://controller.test/request', secret: 's3cret' } }, (req) => ({ ok: true, action: 'resizing', sandboxId: req.sandboxId, from: 'small', to: 'default' }));
  await h.run();
  assert.equal(h.sent.length, 1, 'after "resizing" the agent waits to be stopped');
  const first = h.sent[0];
  assert.ok(first);
  assert.equal(first.req.direction, 'grow');
  assert.equal(first.req.urgent, true);
  assert.equal(first.req.sandboxId, 'bx_agent001');
  assert.ok(killAt - first.req.at >= 8000, 'sent ' + (killAt - first.req.at) + ' ms before the kill');
  assert.deepEqual(await verifyBody('s3cret', first.body, first.headers, first.req.at), { ok: true });
  const status = h.status();
  assert.equal(status?.request?.id, first.req.id, 'a controller that polls can read the same request');
  assert.equal(status?.lastReply?.action, 'resizing');
  assert.equal(status?.sandboxId, 'bx_agent001');
});

test('agent: when the controller cannot be reached the request stays in the status file and is sent again', async () => {
  const samples = loadTrace('oom-ramp');
  const h = harness(samples, { sandboxId: 'bx_agent001', notify: { url: 'https://controller.test/request' } }, () => null);
  await h.run();
  assert.ok(h.sent.length >= 1);
  assert.ok(h.logs.some((l) => l.includes('could not reach the controller')));
  assert.equal(h.status()?.request?.direction, 'grow');
});

test('agent: told that the bigger size is not in the plan, it stops asking', async () => {
  const pressure = Array.from({ length: 400 }, (_, i) => fake(i * 2, { totalGB: 3.87, usedGB: 3.6, swapUsedGB: 1, vcpus: 2 }));
  // The agent's policy allows large; only the controller knows that the plan does not include it.
  const h = harness(pressure, { sandboxId: 'bx_agent001', policy: { maxSize: 'large' }, notify: { url: 'https://controller.test/request' } }, (req) => ({ ok: false, action: 'refused', sandboxId: req.sandboxId, reason: 'size_unavailable', message: 'large is not available: needs the $100/month plan or higher', retryAfterSec: 600 }), { size: 'default' });
  await h.run();
  // 800 seconds of pressure: one request, then one more after the 600 s it was told to wait.
  assert.equal(h.sent.length, 1 + 1);
  assert.ok(h.logs.some((l) => l.includes('the controller said no: size_unavailable')));
});

test('agent in dry-run: it logs what it would ask and sends nothing', async () => {
  const h = harness(loadTrace('oom-ramp'), { sandboxId: 'bx_agent001', policy: { dryRun: true }, notify: { url: 'https://controller.test/request' } }, () => null);
  await h.run();
  assert.equal(h.sent.length, 0);
  assert.ok(h.logs.some((l) => l.startsWith('dry run: would ask to grow')));
  assert.equal(h.status()?.dryRun, true);
});

test('agent on an idle default machine: asks to shrink once the idle time has passed', async () => {
  const h = harness(loadTrace('idle-machine'), { sandboxId: 'bx_agent001', policy: { shrink: { afterIdleMin: 1 } }, notify: { url: 'https://controller.test/request' } }, (req) => ({ ok: true, action: 'resizing', sandboxId: req.sandboxId }), { size: 'default' });
  await h.run();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]?.req.direction, 'shrink');
  assert.equal(h.sent[0]?.req.urgent, false);
});

test('agent: a hold file blocks the shrink', async () => {
  const h = harness(loadTrace('idle-machine'), { policy: { shrink: { afterIdleMin: 1 } }, notify: { url: 'https://controller.test/request' } }, () => null, { size: 'default' });
  mkdirSync(join(h.paths.runDir, 'hold'), { recursive: true });
  writeJsonAtomic(join(h.paths.runDir, 'hold', 'manual'), { until: (loadTrace('idle-machine').at(-1)?.t ?? 0) + 3_600_000 });
  await h.run();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.status()?.holds, ['manual']);
});

test('agent: a manual request from inside the sandbox is passed on, and the answer is recorded', async () => {
  const h = harness([fake(0), fake(2), fake(4)], { sandboxId: 'bx_agent001', notify: { url: 'https://controller.test/request' } }, (req) => ({ ok: true, action: 'resizing', sandboxId: req.sandboxId, from: 'small', to: 'default' }));
  await h.agent.boot();
  writeSpool(h.paths, 'ask_1.json', { direction: 'grow', want: 'default', reason: 'manual' });
  await h.agent.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]?.req.reason, 'manual');
  assert.equal(h.sent[0]?.req.want, 'default');
  assert.equal(h.status()?.lastReply?.action, 'resizing');
  assert.equal(existsSync(join(h.paths.stateDir, 'spool', 'ask_1.json')), false);
});

test('agent: an answer that arrives through "theseus ack" (pull mode) is read on the next tick', async () => {
  const h = harness(Array.from({ length: 40 }, (_, i) => fake(i * 2, { totalGB: 3.87, usedGB: 3.6, swapUsedGB: 1, vcpus: 2 })), { sandboxId: 'bx_agent001' }, () => null);
  await h.agent.boot();
  for (let i = 0; i < 8; i++) await h.agent.tick();
  assert.equal(h.status()?.request?.direction, 'grow', 'with no URL the request waits in the status file');
  writeJsonAtomic(join(h.paths.runDir, 'ack.json'), { ok: false, action: 'refused', sandboxId: 'bx_agent001', reason: 'daily_budget', retryAfterSec: 900 });
  await h.agent.tick();
  assert.equal(h.status()?.request, null);
  assert.equal(h.status()?.lastReply?.reason, 'daily_budget');
});

test('agent boot on a new machine: resume hooks run and the cooldown starts from the resume', async () => {
  const h = harness([fake(0)], {}, () => null, { size: 'default' });
  const out = join(h.paths.stateDir, 'resumed.txt');
  script(h.paths, 'resume', '10-carry-on', 'echo "$THESEUS_RESIZED $THESEUS_DIRECTION" >> ' + out);
  // A resize was checkpointed on another machine: the boot id on disk is not this machine's.
  writeJsonAtomic(join(h.paths.stateDir, 'pending-op.json'), { ...OP, bootId: 'the-old-machine', checkpointAt: Date.now() - 30_000, frozen: [] });
  await h.agent.boot();
  assert.equal(readFileSync(out, 'utf8'), '1 grow\n');
  assert.equal(readPending(h.paths), null);
  assert.equal(h.agent.engine.lastResize?.direction, 'grow');
  assert.ok(h.logs.some((l) => l.includes('new machine after a grow')));
});

test('agent boot on the same machine: a pending resize is left for the controller, paused groups are released', async () => {
  const h = harness([fake(0)], {}, () => null);
  script(h.paths, 'resume', '10-carry-on', 'touch ' + join(h.paths.stateDir, 'ran'));
  await hookCheckpoint(h.paths, resolvePolicy(), OP, quiet);
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const pid = child.pid as number;
  try {
    freezeGroup(pid);
    writeFrozen(h.paths, [{ pgid: pid, rssKb: 1, pids: [pid], comms: ['sleep'], at: Date.now(), cmdline: ['sleep', '30'], cwd: '/' }]);
    await h.agent.boot();
    assert.equal(existsSync(join(h.paths.stateDir, 'ran')), false, 'no resume hooks: the machine did not change');
    assert.equal(readPending(h.paths)?.opId, 'op_1');
    assert.deepEqual(readFrozen(h.paths), []);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(parseProcStat(readFileSync('/proc/' + pid + '/stat', 'utf8'))?.state, 'S', 'the paused process runs again');
  } finally {
    child.kill('SIGKILL');
  }
});

// --- jobs and the file store ------------------------------------------------------------------

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('a queued job runs once the machine is big enough, and its output is kept', async () => {
  const h = harness([fake(0), fake(2), fake(4)], {}, () => null, { size: 'default' });
  await h.agent.boot();
  const { id, logFile } = submitJob(h.paths, newSubmission({ argv: ['sh', '-c', 'echo built with $THESEUS_JOB_ATTEMPT; exit 4'], cwd: h.paths.stateDir, minMemoryGB: 8, shrinkAfter: false }));
  await h.agent.tick(); // picks the job up from the spool
  await h.agent.tick(); // starts it
  await until(() => listJobs(h.paths)[0]?.state === 'failed');
  const done = listJobs(h.paths)[0];
  assert.equal(done?.id, id);
  assert.equal(done?.exitCode, 4);
  assert.equal(done?.attempts, 1);
  assert.equal(done?.uid, process.getuid?.());
  assert.equal(readFileSync(logFile, 'utf8'), 'built with 1\n');
  assert.deepEqual(readdirSync(join(h.paths.stateDir, 'spool')), [], 'the spool is emptied');
});

test('a job that a resize cut short is started again on the new machine', async () => {
  const h = harness([fake(0), fake(2), fake(4)], {}, () => null, { size: 'default' });
  await h.agent.boot();
  // Registered as running in somebody's shell on the old machine: that machine's boot id, a pid that is gone.
  const { logFile } = submitJob(h.paths, newSubmission({ argv: ['sh', '-c', 'echo attempt $THESEUS_JOB_ATTEMPT'], cwd: h.paths.stateDir, running: { pid: 999_999_999, bootId: 'the-old-machine' } }));
  await h.agent.tick();
  assert.equal(listJobs(h.paths)[0]?.state, 'running');
  // The agent starts on the new machine.
  await h.agent.boot();
  assert.ok(h.logs.some((l) => l.includes('was cut short')));
  await h.agent.tick();
  await until(() => listJobs(h.paths)[0]?.state === 'done');
  assert.equal(listJobs(h.paths)[0]?.attempts, 2);
  assert.equal(readFileSync(logFile, 'utf8'), 'attempt 2\n');
});

test('a job that runs in the foreground blocks shrinking until its shell says it ended', async () => {
  const idle = loadTrace('idle-machine');
  const h = harness(idle, { policy: { shrink: { afterIdleMin: 0.5 } }, notify: { url: 'https://controller.test/request' } }, (req) => ({ ok: true, action: 'resizing', sandboxId: req.sandboxId }), { size: 'default' });
  await h.agent.boot();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const { id } = submitJob(h.paths, newSubmission({ argv: ['sleep', '30'], cwd: '/', running: { pid: child.pid as number, bootId: bootId() } }));
    for (let i = 0; i < 45; i++) await h.agent.tick();
    assert.equal(h.sent.length, 0, '45 idle seconds with a job running: no shrink');
    assert.equal(h.status()?.jobs[0]?.id, id);
    submitDone(h.paths, id, 0);
    for (let i = 0; i < 45; i++) await h.agent.tick();
    assert.equal(listJobs(h.paths)[0]?.state, 'done');
    assert.equal(h.sent[0]?.req.direction, 'shrink');
  } finally {
    child.kill('SIGKILL');
  }
});

test('a foreground job that starts and ends within one tick is recorded with its exit code', async () => {
  const h = harness([fake(0), fake(2), fake(4)], {}, () => null, { size: 'default' });
  await h.agent.boot();
  const { id } = submitJob(h.paths, newSubmission({ argv: ['false'], cwd: '/', running: { pid: 999_999_999, bootId: bootId() } }));
  submitDone(h.paths, id, 3);
  await h.agent.tick();
  const job = listJobs(h.paths).find((j) => j.id === id);
  assert.equal(job?.state, 'failed');
  assert.equal(job?.exitCode, 3);
  // And one whose shell died without a word is closed, not left running and not started again.
  const second = submitJob(h.paths, newSubmission({ argv: ['true'], cwd: '/', running: { pid: 999_999_998, bootId: bootId() } }));
  await h.agent.tick();
  await h.agent.tick();
  // Looked up by id: two jobs made in the same millisecond have no fixed order by time alone.
  const lost = listJobs(h.paths).find((j) => j.id === second.id);
  assert.deepEqual({ state: lost?.state, exitCode: lost?.exitCode, attempts: lost?.attempts }, { state: 'failed', exitCode: null, attempts: 1 });
});

test('a job that needs more memory than the machine has asks for a grow and waits', async () => {
  const h = harness([fake(0, { totalGB: 3.87 }), fake(2, { totalGB: 3.87 }), fake(4, { totalGB: 3.87 })], { sandboxId: 'bx_agent001', notify: { url: 'https://controller.test/request' } }, (req) => ({ ok: true, action: 'resizing', sandboxId: req.sandboxId }));
  await h.agent.boot();
  submitJob(h.paths, newSubmission({ argv: ['true'], cwd: h.paths.stateDir, minMemoryGB: 8 }));
  await h.agent.tick();
  await h.agent.tick();
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]?.req.reason, 'run');
  assert.equal(h.sent[0]?.req.want, 'default');
  const waiting = listJobs(h.paths)[0];
  assert.equal(waiting?.state, 'queued');
  assert.equal(waiting?.originalSize, 'small', 'it remembers where to go back to');
});

test('the spool: links, oversized files and nonsense are dropped, and a job id cannot be reused', async () => {
  const h = harness([fake(0), fake(2), fake(4)], {}, () => null, { size: 'default' });
  await h.agent.boot();
  const spool = join(h.paths.stateDir, 'spool');
  const secret = join(h.paths.stateDir, 'root-only.json');
  writeFileSync(secret, JSON.stringify({ direction: 'grow', reason: 'read through a link' }));
  symlinkSync(secret, join(spool, 'ask_link.json'));
  writeFileSync(join(spool, 'ask_big.json'), JSON.stringify({ direction: 'grow', pad: 'x'.repeat(70_000) }));
  writeFileSync(join(spool, 'ask_bad.json'), '{not json');
  writeFileSync(join(spool, 'job_bad.json'), JSON.stringify({ kind: 'job', id: '../../etc/cron.d/x', argv: ['true'], cwd: '/' }));
  // The link, the oversized file and the broken JSON never get as far as the agent.
  const entries = drainSpool(h.paths);
  assert.deepEqual(entries.map((e) => e.name), ['job_bad.json']);
  // The one that is readable JSON has an id that is not a job id, so it is not accepted.
  assert.equal(acceptJob(h.paths, entries[0] as (typeof entries)[0]), null);
  assert.deepEqual(readdirSync(spool), []);
  assert.deepEqual(readdirSync(join(h.paths.stateDir, 'jobs')), []);
  assert.equal(existsSync(secret), true, 'removing the link did not touch its target');
  const sub = newSubmission({ argv: ['true'], cwd: '/' });
  submitJob(h.paths, sub);
  await h.agent.tick();
  await h.agent.tick();
  await until(() => listJobs(h.paths)[0]?.state === 'done');
  writeSpool(h.paths, 'again.json', { ...sub, argv: ['sh', '-c', 'echo hijacked'] });
  await h.agent.tick();
  assert.deepEqual(listJobs(h.paths).map((j) => j.argv), [['true']]);
  // Someone else cannot mark a job as ended.
  const mine = newSubmission({ argv: ['sleep', '5'], cwd: '/', running: { pid: process.pid, bootId: bootId() } });
  assert.equal(acceptJob(h.paths, { name: 'x', uid: 1234, gid: 1234, value: mine })?.uid, 1234);
  submitDone(h.paths, mine.id, 0);
  await h.agent.tick();
  assert.equal(listJobs(h.paths).find((j) => j.id === mine.id)?.state, 'running');
});

test('FileStore keeps values across instances and deletes them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'theseus-fs-'));
  const a = new FileStore(dir);
  await a.put('sandbox:bx_1', '{"v":1}');
  assert.equal(await new FileStore(dir).get('sandbox:bx_1'), '{"v":1}');
  assert.equal(await a.get('missing'), null);
  await a.delete('sandbox:bx_1');
  assert.equal(await a.get('sandbox:bx_1'), null);
});
