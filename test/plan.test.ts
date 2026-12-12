import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitsView, planResize, type HistoryEntry, type LimitsView, type PlanInput } from '../src/plan.ts';
import { PolicyError, resolvePolicy } from '../src/policy.ts';
import { ladder, nextDown, nextUp, smallestWithMemory, SIZES } from '../src/sizes.ts';

const NOW = 1_800_000_000_000;

// The example answer of GET /limits from the boat docs, for an account on the $100 plan.
const LIMITS_RAW = {
  ok: true,
  type: 'limits.info',
  canStart: true,
  starts: { unlimited: false, minute: { limit: 10, used: 3, remaining: 7 }, hour: { limit: 50, used: 12, remaining: 38 }, day: { limit: 150, used: 47, remaining: 103 } },
  nextStartDollars: 0,
  machineTypes: [
    { type: 'small', available: true, reason: null },
    { type: 'default', available: true, reason: null },
    { type: 'large', available: true, reason: null },
    { type: 'xlarge', available: false, reason: 'needs the $250/month plan or higher' },
  ],
};

function limits(over: Partial<LimitsView> = {}): LimitsView {
  return { ...limitsView(LIMITS_RAW), ...over };
}

const twentyDollarPlan = (): LimitsView =>
  limits({
    machineTypes: [
      { type: 'small', available: true, reason: null },
      { type: 'default', available: true, reason: null },
      { type: 'large', available: false, reason: 'needs the $100/month plan or higher' },
      { type: 'xlarge', available: false, reason: 'needs the $250/month plan or higher' },
    ],
  });

function plan(over: Partial<PlanInput> & { policy?: PlanInput['policy'] }): ReturnType<typeof planResize> {
  return planResize({ current: 'small', direction: 'grow', policy: resolvePolicy(), limits: limits(), history: [], now: NOW, ...over });
}

const entry = (minutesAgo: number, direction: 'grow' | 'shrink', ok = true): HistoryEntry => ({ at: NOW - minutesAgo * 60_000, from: 'small', to: 'default', direction, reason: 'test', ok });

test('limitsView reads the documented answer', () => {
  const v = limitsView(LIMITS_RAW);
  assert.deepEqual(v.startsRemaining, { minute: 7, hour: 38, day: 103 });
  assert.equal(v.canStart, true);
  assert.equal(v.nextStartDollars, 0);
  assert.equal(v.machineTypes?.find((t) => t.type === 'xlarge')?.available, false);
  // An account with no start limits, and an answer with fields missing.
  assert.equal(limitsView({ starts: { unlimited: true } }).startsRemaining, null);
  assert.deepEqual(limitsView({}), { canStart: true, startsRemaining: null, nextStartDollars: undefined, machineTypes: null });
});

test('the size ladder', () => {
  assert.deepEqual(ladder('small', 'xlarge'), [...SIZES]);
  assert.deepEqual(ladder('small', 'large', ['small', 'default']), ['small', 'default']);
  assert.equal(nextUp('small', ['small', 'large']), 'large');
  assert.equal(nextUp('large', ['small', 'large']), null);
  assert.equal(nextDown('large', ['small', 'default', 'large']), 'default');
  assert.equal(nextDown('small', ['small', 'default']), null);
  assert.equal(smallestWithMemory(6, SIZES), 'default');
  assert.equal(smallestWithMemory(64, SIZES), null);
});

test('grow goes one size up; the default maximum is "default"', () => {
  assert.deepEqual(plan({}), { ok: true, to: 'default', notes: [] });
  const atMax = plan({ current: 'default' });
  assert.equal(!atMax.ok && atMax.reason, 'at_max');
});

test('large is opt-in, and is skipped cleanly when the plan does not include it', () => {
  const policy = resolvePolicy({ maxSize: 'large' });
  assert.deepEqual(plan({ current: 'default', policy }), { ok: true, to: 'large', notes: [] });
  const blocked = plan({ current: 'default', policy, limits: twentyDollarPlan() });
  assert.equal(!blocked.ok && blocked.reason, 'size_unavailable');
  assert.match(!blocked.ok ? blocked.message : '', /\$100\/month plan/);
  // From small it still grows to default: only the unavailable rung is skipped.
  assert.deepEqual(plan({ current: 'small', policy, limits: twentyDollarPlan() }), { ok: true, to: 'default', notes: [] });
});

test('an explicit target: honoured within the limits, refused outside them', () => {
  const policy = resolvePolicy({ maxSize: 'large' });
  assert.deepEqual(plan({ want: 'large', policy }), { ok: true, to: 'large', notes: [] });
  const above = plan({ want: 'xlarge', policy });
  assert.equal(!above.ok && above.reason, 'above_max');
  const same = plan({ want: 'small', policy });
  assert.equal(!same.ok && same.reason, 'already');
  const unavailable = plan({ want: 'large', policy, limits: twentyDollarPlan() });
  assert.equal(!unavailable.ok && unavailable.reason, 'size_unavailable');
  const below = plan({ current: 'large', direction: 'shrink', want: 'small', policy: resolvePolicy({ minSize: 'default', maxSize: 'large' }) });
  assert.equal(!below.ok && below.reason, 'below_min');
});

test('shrink goes one size down and stops at the minimum', () => {
  assert.deepEqual(plan({ current: 'default', direction: 'shrink' }), { ok: true, to: 'small', notes: [] });
  const atMin = plan({ current: 'small', direction: 'shrink' });
  assert.equal(!atMin.ok && atMin.reason, 'at_min');
  const floor = plan({ current: 'default', direction: 'shrink', policy: resolvePolicy({ minSize: 'default' }) });
  assert.equal(!floor.ok && floor.reason, 'at_min');
});

test('a sandbox above the maximum can still come down', () => {
  assert.deepEqual(plan({ current: 'large', direction: 'shrink' }), { ok: true, to: 'default', notes: [] });
});

test('cooldown: shrink after a grow waits, grow after a grow does not, urgent grow after a shrink does not', () => {
  const policy = resolvePolicy({ cooldownSec: 300 });
  const soon = plan({ current: 'default', direction: 'shrink', policy, history: [entry(2, 'grow')] });
  assert.equal(!soon.ok && soon.reason, 'cooldown');
  assert.equal(!soon.ok && soon.retryAfterSec, 180);
  assert.equal(plan({ current: 'default', direction: 'shrink', policy, history: [entry(6, 'grow')] }).ok, true);
  assert.equal(plan({ policy: resolvePolicy({ maxSize: 'large' }), current: 'default', history: [entry(1, 'grow')] }).ok, true);
  const afterShrink = plan({ policy, history: [entry(1, 'shrink')] });
  assert.equal(!afterShrink.ok && afterShrink.reason, 'cooldown');
  assert.equal(plan({ policy, history: [entry(1, 'shrink')], urgent: true }).ok, true);
  assert.equal(plan({ policy, history: [entry(1, 'shrink')], force: true }).ok, true);
});

test('the daily budget counts every resize of the last 24 hours, forced or not', () => {
  const policy = resolvePolicy({ maxResizesPerDay: 3, cooldownSec: 0 });
  const history = [entry(23 * 60, 'grow'), entry(600, 'shrink'), entry(30, 'grow', false)];
  const refused = plan({ policy, history, force: true });
  assert.equal(!refused.ok && refused.reason, 'daily_budget');
  assert.equal(!refused.ok && refused.retryAfterSec, 3600);
  assert.equal(plan({ policy, history: [entry(25 * 60, 'grow'), entry(600, 'shrink'), entry(30, 'grow')] }).ok, true);
});

test('start limits: keep a reserve, never spend the last starts of the account on a resize', () => {
  const low = plan({ limits: limits({ startsRemaining: { minute: 7, hour: 38, day: 4 } }) });
  assert.equal(!low.ok && low.reason, 'start_limit');
  const minute = plan({ limits: limits({ startsRemaining: { minute: 1, hour: 38, day: 100 } }) });
  assert.equal(!minute.ok && minute.reason, 'start_limit');
  assert.equal(!minute.ok && minute.retryAfterSec, 60);
  const cannot = plan({ limits: limits({ canStart: false }) });
  assert.equal(!cannot.ok && cannot.reason, 'start_limit');
  assert.equal(plan({ limits: limits({ startsRemaining: null }) }).ok, true, 'no start limits on the account');
  assert.equal(plan({ limits: limits({ startsRemaining: { minute: 7, hour: 38, day: 4 } }), policy: resolvePolicy({ startReserve: 0 }) }).ok, true);
});

test('a start that costs money is refused unless payForStarts is on', () => {
  const paid = limits({ nextStartDollars: 0.03, startsRemaining: { minute: 5, hour: 0, day: 0 } });
  const refused = plan({ limits: paid });
  assert.equal(!refused.ok && refused.reason, 'start_costs_money');
  assert.equal(plan({ limits: paid, policy: resolvePolicy({ payForStarts: true }) }).ok, true);
  const wouldFail = plan({ limits: limits({ nextStartDollars: null }), policy: resolvePolicy({ payForStarts: true }) });
  assert.equal(!wouldFail.ok && wouldFail.reason, 'start_limit');
});

test('without /limits the plan still works and says what it could not check', () => {
  const p = plan({ limits: null });
  assert.equal(p.ok, true);
  assert.match(p.ok ? p.notes.join(' ') : '', /could not read boat limits/);
});

test('a hold blocks a shrink but not a forced one, and never a grow', () => {
  const held = plan({ current: 'default', direction: 'shrink', holdUntil: NOW + 60_000 });
  assert.equal(!held.ok && held.reason, 'hold');
  assert.equal(plan({ current: 'default', direction: 'shrink', holdUntil: NOW + 60_000, force: true }).ok, true);
  assert.equal(plan({ current: 'default', direction: 'shrink', holdUntil: NOW - 1 }).ok, true);
  assert.equal(plan({ holdUntil: NOW + 60_000 }).ok, true);
});

test('resolvePolicy fills defaults and reports every problem at once', () => {
  const p = resolvePolicy({ maxSize: 'large', shrink: { afterIdleMin: 30 } });
  assert.equal(p.minSize, 'small');
  assert.equal(p.maxSize, 'large');
  assert.equal(p.shrink.afterIdleMin, 30);
  assert.equal(p.shrink.fitPct, 60);
  assert.equal(p.freeze.enabled, false);
  assert.equal(p.dryRun, false);
  assert.equal(resolvePolicy().maxSize, 'default', 'large is opt-in');
  assert.throws(
    () => resolvePolicy({ minSize: 'large', maxSize: 'small', cooldownSec: -1, grow: { nope: 1 } as never }),
    (err: unknown) => err instanceof PolicyError && err.problems.length === 3 && err.problems.some((x) => x.includes('unknown option grow.nope')),
  );
  assert.throws(() => resolvePolicy({ minSize: 'huge' as never }), PolicyError);
  assert.throws(() => resolvePolicy({ shrink: { fitPct: 85 } }), /too close to the grow threshold/);
  assert.throws(() => resolvePolicy({ freeze: { protect: 'sshd' as never } }), /list of strings/);
});
