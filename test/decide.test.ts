import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideFromMetrics, newEngineState, noteResize, step, type MetricPoint } from '../src/decide.ts';
import { resolvePolicy } from '../src/policy.ts';
import { fake, loadTrace, replay, series } from './helpers.ts';

// --- recorded traces: real kernel data, see scripts/record-traces.sh ---------------------------

test('oom-ramp: asks to grow well before the kernel kills the process', () => {
  const r = replay(loadTrace('oom-ramp'));
  const grow = r.first('grow');
  const kill = r.first('oom_kill');
  assert.ok(kill, 'the trace contains a real OOM kill');
  assert.ok(grow, 'the engine asked to grow');
  assert.equal(grow.action?.kind === 'grow' && grow.action.reason, 'low_memory');
  assert.equal(grow.action?.kind === 'grow' && grow.action.urgent, true);
  assert.ok(kill.sec - grow.sec >= 8, 'at least 8 s of warning, got ' + (kill.sec - grow.sec).toFixed(1));
  // One problem, one request: the engine stays quiet while it waits for the answer.
  assert.equal(r.events.filter((e) => e.kind === 'grow' && e.sec < kill.sec).length, 1);
});

test('oom-ramp: memory PSI never gets near its threshold before the kill', () => {
  // This is why the engine watches how fast memory goes and not PSI alone: with fast swap the
  // stall time stays tiny until the moment the kernel gives up.
  const samples = loadTrace('oom-ramp');
  const killAt = samples.findIndex((s) => s.oomKills > 0);
  const peak = Math.max(...samples.slice(0, killAt).map((s) => s.mem.some10));
  assert.ok(peak < 5, 'peak memory PSI some avg10 before the kill was ' + peak);
});

test('oom-ramp with freezing on: pauses the group seconds before the kill, after asking to grow', () => {
  const r = replay(loadTrace('oom-ramp'), { freeze: { enabled: true } });
  const grow = r.first('grow');
  const freeze = r.first('freeze');
  const kill = r.first('oom_kill');
  assert.ok(grow && freeze && kill);
  assert.ok(freeze.sec >= grow.sec, 'never pauses before it has asked for the bigger machine');
  assert.ok(kill.sec - freeze.sec >= 3, 'the pause comes at least 3 s before the kill, got ' + (kill.sec - freeze.sec).toFixed(1));
});

test('freezing is off by default and never happens in a dry run', () => {
  assert.equal(replay(loadTrace('oom-ramp')).count('freeze'), 0);
  assert.equal(replay(loadTrace('oom-ramp'), { dryRun: true, freeze: { enabled: true } }).count('freeze'), 0);
});

test('oom-fast-noswap: 150 MB/s with no swap still gets a request out before the kill', () => {
  const r = replay(loadTrace('oom-fast-noswap'));
  const grow = r.first('grow');
  const kill = r.first('oom_kill');
  assert.ok(grow && kill);
  assert.ok(kill.sec - grow.sec >= 1, 'got ' + (kill.sec - grow.sec).toFixed(1) + ' s');
});

test('an OOM kill alone is enough: with the early warnings turned down, the kill triggers the grow', () => {
  const r = replay(loadTrace('oom-ramp'), { grow: { horizonSec: 0, sustainSec: 3600 } });
  const kill = r.first('oom_kill');
  const grow = r.first('grow');
  assert.ok(kill && grow);
  assert.equal(grow.action?.kind === 'grow' && grow.action.reason, 'oom_kill');
  assert.ok(grow.sec >= kill.sec && grow.sec - kill.sec < 1, 'the request goes out with the sample that shows the kill');
});

test('grow.onOomKill false: a kill is not a reason to grow', () => {
  const r = replay(loadTrace('oom-ramp'), { grow: { onOomKill: false, horizonSec: 0, sustainSec: 3600 } });
  assert.equal(r.count('grow'), 0);
});

test('sawtooth-60: build-like bursts to 60% of memory trigger nothing', () => {
  const r = replay(loadTrace('sawtooth-60'), { freeze: { enabled: true } });
  assert.deepEqual(r.events, []);
});

test('plateau-93: a fast climb with no swap asks to grow even though it would have stopped at 87%', () => {
  // The engine cannot know that the climb is about to stop. This is the cost of acting early,
  // and it is written down here so nobody is surprised by it.
  const r = replay(loadTrace('plateau-93'));
  assert.equal(r.count('oom_kill'), 0);
  assert.equal(r.count('grow'), 1);
  assert.equal(r.count('shrink'), 0);
});

test('plateau-93 with the early warning turned down: 87% in use is left alone', () => {
  const r = replay(loadTrace('plateau-93'), { grow: { horizonSec: 0 } });
  assert.equal(r.count('grow'), 0);
});

test('a container that hits its own memory limit does not grow the machine', () => {
  // The same seconds as oom-ramp, seen from the machine: 70% of RAM free while a 1 GB cgroup dies.
  const r = replay(loadTrace('oom-ramp.machine'), { maxSize: 'large' }, { current: 'default', canGrow: true });
  assert.equal(r.count('oom_kill'), 1, 'the machine-wide counter saw the kill');
  assert.equal(r.count('grow'), 0);
  assert.ok(r.notes.some((n) => n.includes('container hit its own limit')), r.notes.join(' | '));
});

// --- recorded on a real boat sandbox (small, 2 vCPU / 4 GB) on 2026-12-12 ---------------------
// A process in user.slice takes 40 MB more every second. boat limits that slice to 3399 MB with
// no swap, so the kernel kills the process there while the machine still has 15% of its RAM.

test('boat-small-ramp, machine numbers only: nothing looks wrong until the kill', () => {
  const r = replay(loadTrace('boat-small-ramp.machine'), { maxSize: 'default' }, { current: 'small', canGrow: true });
  const kill = r.first('oom_kill');
  const grow = r.first('grow');
  assert.ok(kill, 'the kernel killed the process');
  assert.ok(grow && grow.sec >= (kill?.sec ?? 0), 'the first request came with the kill, at ' + grow?.sec + ' s');
  assert.equal(grow?.action?.kind === 'grow' && grow.action.reason, 'oom_kill');
});

test('boat-small-ramp with the user.slice limit counted: the request goes out before the kill', () => {
  const samples = loadTrace('boat-small-ramp');
  assert.ok(samples.every((s) => s.limit?.cgroup === 'user.slice' && s.swapTotalKb === 0));
  const r = replay(samples, { maxSize: 'default' }, { current: 'small', canGrow: true });
  const grow = r.first('grow');
  assert.ok(grow?.action?.kind === 'grow' && grow.action.reason === 'low_memory' && grow.action.urgent, JSON.stringify(grow));
  // The controller acted on that request: the sandbox was stopped and moved before anything died.
  assert.equal(r.count('oom_kill'), 0);
  const last = samples.at(-1) as (typeof samples)[number];
  assert.ok(last.memAvailableKb > 0, 'memory was not gone yet when the recording stopped with the machine');
});

test('idle-machine: an idle default-size sandbox is left alone until it has been idle long enough', () => {
  const samples = loadTrace('idle-machine');
  assert.deepEqual(replay(samples, {}, { current: 'default', smaller: 'small' }).events, []);
  const r = replay(samples, { shrink: { afterIdleMin: 1 } }, { current: 'default', smaller: 'small' });
  const shrink = r.first('shrink');
  assert.ok(shrink && shrink.sec >= 60 && shrink.sec < 63, 'shrinks right after one idle minute');
});

test('idle-machine: a hold, a running job or the minimum size all block the shrink', () => {
  const samples = loadTrace('idle-machine');
  const policy = { shrink: { afterIdleMin: 1 } };
  assert.equal(replay(samples, policy, { current: 'default', smaller: 'small', shrinkInhibited: true }).count('shrink'), 0);
  assert.equal(replay(samples, policy, { current: 'small', smaller: null }).count('shrink'), 0);
});

test('idle-machine: no shrink inside the cooldown after a resize', () => {
  const samples = loadTrace('idle-machine');
  const state = newEngineState();
  noteResize(state, (samples[0]?.t ?? 0) - 30_000, 'grow');
  const r = replay(samples, { shrink: { afterIdleMin: 1 }, cooldownSec: 300 }, { current: 'default', smaller: 'small' }, state);
  assert.equal(r.count('shrink'), 0);
  assert.ok(r.notes.some((n) => n.includes('cooldown')));
});

// --- made-up samples: hours of data to check hysteresis and timing ----------------------------

test('pressure must last: a spike shorter than sustainSec does nothing', () => {
  const spike = [...series(0, 60), ...series(60, 66, { usedGB: 7.3, swapUsedGB: 1 }), ...series(66, 200)];
  // horizonSec 0 switches the rate check off, so this tests the "must last" rule by itself.
  const only = { grow: { horizonSec: 0 } };
  assert.equal(replay(spike, only, { current: 'default' }).count('grow'), 0);
  const lasting = [...series(0, 60), ...series(60, 80, { usedGB: 7.3, swapUsedGB: 1 }), ...series(80, 200)];
  const r = replay(lasting, only, { current: 'default' });
  const grow = r.first('grow');
  assert.ok(grow && grow.sec >= 70 && grow.sec <= 72, 'grows after 10 s of low memory, at ' + grow?.sec);
});

test('low memory without swap use is not yet a reason; with swap in use it is', () => {
  const noSwap = series(0, 120, { usedGB: 7.2, swapUsedGB: 0 });
  assert.equal(replay(noSwap, {}, { current: 'default' }).count('grow'), 0);
  const swapping = series(0, 120, { usedGB: 7.2, swapUsedGB: 0.6 });
  assert.equal(replay(swapping, {}, { current: 'default' }).first('grow')?.action?.kind, 'grow');
});

test('sustained memory PSI grows the machine when RAM is tight, and not when RAM is free', () => {
  const tight = series(0, 60, { usedGB: 6, memSome10: 40, memSome60: 30 });
  const r = replay(tight, {}, { current: 'default' });
  const first = r.first('grow')?.action;
  assert.equal(first?.kind === 'grow' && first.reason, 'memory_pressure');
  const free = series(0, 60, { usedGB: 2, memSome10: 40, memSome60: 30 });
  assert.equal(replay(free, {}, { current: 'default' }).count('grow'), 0);
});

test('at the maximum size the engine says so and asks for nothing', () => {
  const r = replay(series(0, 120, { usedGB: 7.3, swapUsedGB: 1 }), {}, { current: 'default', canGrow: false });
  assert.equal(r.count('grow'), 0);
  assert.ok(r.notes.some((n) => n.includes('no bigger size')));
});

test('CPU pressure alone does not grow by default, and does when switched on', () => {
  const busy = series(0, 600, { cpuSome60: 90, cpuBusyPct: 100 });
  assert.equal(replay(busy, {}, { current: 'small' }).count('grow'), 0);
  const r = replay(busy, { grow: { cpu: { enabled: true } } }, { current: 'small' });
  const grow = r.first('grow');
  assert.equal(grow?.action?.kind === 'grow' && grow.action.reason, 'cpu_pressure');
  assert.ok(grow && grow.sec >= 180, 'only after three minutes');
});

test('no flapping: grow, then stay big until the work has been quiet for the whole idle window', () => {
  const policy = { shrink: { afterIdleMin: 15 }, cooldownSec: 300 };
  const state = newEngineState();
  // A small box under pressure asks to grow.
  const before = replay(series(0, 30, { totalGB: 3.87, usedGB: 3.6, swapUsedGB: 1, vcpus: 2 }), policy, { current: 'small' }, state);
  assert.equal(before.count('grow'), 1);
  // The controller resizes it. On the default box the same work uses 3.6 GB: too much for small (60% of 3.9 GB).
  noteResize(state, fake(30).t, 'grow');
  const working = replay(series(90, 3600, { usedGB: 3.6 }), policy, { current: 'default', smaller: 'small' }, state);
  assert.deepEqual(working.events, [], 'an hour of work at 3.6 GB: no shrink, no second grow');
  // The work ends; memory drops to 1.5 GB. Shrink comes 15 minutes later, not sooner.
  const after = replay(series(3600, 5400, { usedGB: 1.5 }), policy, { current: 'default', smaller: 'small' }, state);
  const shrink = after.first('shrink');
  assert.ok(shrink, 'shrinks once idle');
  // Seconds are counted from the first sample of this stretch, which is when the work ended.
  assert.ok(shrink.sec >= 15 * 60 - 2 && shrink.sec <= 15 * 60 + 4, 'after 15 idle minutes, got ' + shrink.sec + ' s');
});

test('no flapping: memory that hovers around the shrink limit never shrinks', () => {
  const samples = [];
  for (let t = 0; t < 7200; t += 2) samples.push(fake(t, { usedGB: Math.floor(t / 300) % 2 === 0 ? 2.0 : 2.6 }));
  // 60% of small is about 2.3 GB: five minutes under, five minutes over, for two hours.
  assert.equal(replay(samples, {}, { current: 'default', smaller: 'small' }).count('shrink'), 0);
});

test('no flapping: one short CPU burst does not reset the idle clock, a long one does', () => {
  const blip = [...series(0, 600), ...series(600, 604, { cpuBusyPct: 100 }), ...series(604, 1200)];
  const r1 = replay(blip, {}, { current: 'default', smaller: 'small' });
  assert.ok((r1.first('shrink')?.sec ?? 0) <= 902, 'still shrinks at 15 min: ' + r1.first('shrink')?.sec);
  const build = [...series(0, 600), ...series(600, 900, { cpuBusyPct: 100 }), ...series(900, 1500)];
  const r2 = replay(build, {}, { current: 'default', smaller: 'small' });
  assert.equal(r2.count('shrink'), 0, 'five minutes of full CPU means the box is in use');
});

test('after a shrink, ordinary pressure waits for the cooldown but an OOM kill does not', () => {
  const policy = resolvePolicy({ cooldownSec: 300 });
  const state = newEngineState();
  noteResize(state, fake(0).t, 'shrink');
  let grew = false;
  for (const s of series(10, 100, { totalGB: 3.87, usedGB: 3.6, swapUsedGB: 0.6 })) {
    if (step(state, s, policy, { current: 'small', canGrow: true, smaller: null, shrinkInhibited: false }).action.kind === 'grow') grew = true;
  }
  assert.equal(grew, false, 'low memory 10 to 100 s after a shrink is held back');
  const d = step(state, fake(102, { totalGB: 3.87, usedGB: 3.6, swapUsedGB: 0.6, oomKills: 1 }), policy, { current: 'small', canGrow: true, smaller: null, shrinkInhibited: false });
  assert.equal(d.action.kind === 'grow' && d.action.reason, 'oom_kill');
});

test('the engine state is plain data and survives a JSON round trip', () => {
  const samples = loadTrace('oom-ramp');
  const policy = resolvePolicy();
  let state = newEngineState();
  let grows = 0;
  for (const s of samples) {
    state = JSON.parse(JSON.stringify(state)) as typeof state;
    if (step(state, s, policy, { current: null, canGrow: true, smaller: null, shrinkInhibited: false }).action.kind === 'grow') grows += 1;
  }
  assert.equal(grows, replay(samples).count('grow'));
});

// --- boat metrics only (no agent in the sandbox) ----------------------------------------------

test('decideFromMetrics: two samples near the limit grow, a long quiet stretch shrinks', () => {
  const policy = resolvePolicy();
  const now = 1_800_000_000_000;
  const pts = (n: number, memPct: number, memUsedMB: number, cpuPct = 3): MetricPoint[] => Array.from({ length: n }, (_, i) => ({ ts: now - (n - 1 - i) * 30_000, cpuPct, memPct, memUsedMB, memTotalMB: 3900 }));
  const ctx = { current: 'small' as const, canGrow: true, smaller: null, shrinkInhibited: false };
  assert.equal(decideFromMetrics(pts(4, 95, 3700), policy, ctx, now).kind, 'grow');
  assert.equal(decideFromMetrics([...pts(3, 95, 3700).slice(0, 2), { ts: now, cpuPct: 3, memPct: 50, memUsedMB: 1900 }], policy, ctx, now).kind, 'none');
  assert.equal(decideFromMetrics(pts(4, 95, 3700), policy, { ...ctx, canGrow: false }, now).kind, 'none');
  const big = { current: 'default' as const, canGrow: false, smaller: 'small' as const, shrinkInhibited: false };
  assert.equal(decideFromMetrics(pts(31, 20, 1500), policy, big, now).kind, 'shrink');
  assert.equal(decideFromMetrics(pts(10, 20, 1500), policy, big, now).kind, 'none', 'five minutes of data is not fifteen');
  assert.equal(decideFromMetrics(pts(31, 20, 1500, 60), policy, big, now).kind, 'none', '60% of 4 vCPUs does not fit 2');
  assert.equal(decideFromMetrics(pts(31, 20, 1500), policy, { ...big, shrinkInhibited: true }, now).kind, 'none');
  assert.equal(decideFromMetrics([], policy, big, now).kind, 'none');
});
