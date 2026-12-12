import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newEngineState, step, type Action, type EngineContext, type EngineState } from '../src/decide.ts';
import { resolvePolicy, type PolicyInput } from '../src/policy.ts';
import { parseTrace, ZERO_PSI, type Sample } from '../src/signals.ts';

export function loadTrace(name: string): Sample[] {
  return parseTrace(readFileSync(join(import.meta.dirname, 'traces', name + '.jsonl'), 'utf8'));
}

export interface ReplayEvent {
  /** Seconds since the first sample. */
  sec: number;
  kind: 'grow' | 'shrink' | 'freeze' | 'oom_kill';
  action?: Action;
  notes?: string[];
}

export interface Replay {
  events: ReplayEvent[];
  state: EngineState;
  notes: string[];
  first(kind: ReplayEvent['kind']): ReplayEvent | undefined;
  count(kind: ReplayEvent['kind']): number;
}

/** Run a trace through the engine the way the agent would, and list what it would have done. */
export function replay(samples: Sample[], policy: PolicyInput = {}, ctx: Partial<EngineContext> = {}, state: EngineState = newEngineState()): Replay {
  const p = resolvePolicy(policy);
  const context: EngineContext = { current: null, canGrow: true, smaller: null, shrinkInhibited: false, ...ctx };
  const first = samples[0];
  if (!first) throw new Error('empty trace');
  const events: ReplayEvent[] = [];
  const notes = new Set<string>();
  let prevOom = first.oomKills;
  let frozen = false;
  for (const s of samples) {
    const d = step(state, s, p, context);
    const sec = (s.t - first.t) / 1000;
    if (s.oomKills > prevOom) events.push({ sec, kind: 'oom_kill' });
    prevOom = s.oomKills;
    if (d.freeze && !frozen) events.push({ sec, kind: 'freeze' });
    frozen = d.freeze;
    if (d.action.kind !== 'none') events.push({ sec, kind: d.action.kind, action: d.action, notes: d.view.notes });
    for (const n of d.view.notes) notes.add(n);
  }
  return {
    events,
    state,
    notes: [...notes],
    first: (kind) => events.find((e) => e.kind === kind),
    count: (kind) => events.filter((e) => e.kind === kind).length,
  };
}

const GB = 1024 * 1024;

/**
 * Builds a made-up sample for the tests that need hours of data (hysteresis, cooldown). The
 * tests that check reactions to real pressure use the recorded traces in test/traces instead.
 */
export function fake(tSec: number, over: { totalGB?: number; usedGB?: number; swapUsedGB?: number; memSome10?: number; memSome60?: number; memFull10?: number; cpuBusyPct?: number; cpuSome60?: number; oomKills?: number; vcpus?: number } = {}): Sample {
  const totalGB = over.totalGB ?? 7.75;
  const swapTotalKb = 2 * GB;
  return {
    t: 1_800_000_000_000 + tSec * 1000,
    memTotalKb: Math.round(totalGB * GB),
    memAvailableKb: Math.round((totalGB - (over.usedGB ?? 1)) * GB),
    swapTotalKb,
    swapFreeKb: swapTotalKb - Math.round((over.swapUsedGB ?? 0) * GB),
    mem: { ...ZERO_PSI, some10: over.memSome10 ?? 0, some60: over.memSome60 ?? 0, full10: over.memFull10 ?? 0 },
    cpu: { ...ZERO_PSI, some60: over.cpuSome60 ?? 0 },
    oomKills: over.oomKills ?? 0,
    cpuBusyPct: over.cpuBusyPct ?? 2,
    vcpus: over.vcpus ?? 4,
  };
}

/** A run of made-up samples, one every `everySec`. */
export function series(fromSec: number, toSec: number, over: Parameters<typeof fake>[1] = {}, everySec = 2): Sample[] {
  const out: Sample[] = [];
  for (let t = fromSec; t < toSec; t += everySec) out.push(fake(t, over));
  return out;
}
