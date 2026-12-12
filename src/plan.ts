import type { Policy } from './policy.ts';
import { isSize, ladder, nextDown, nextUp, sizeIndex, type Size } from './sizes.ts';

export type Direction = 'grow' | 'shrink';

/** One finished resize, kept per sandbox. The daily budget and the cooldown are computed from these. */
export interface HistoryEntry {
  at: number;
  from: Size;
  /** The size the sandbox ended on. Equal to `from` when the resize fell back. */
  to: Size;
  direction: Direction;
  reason: string;
  ok: boolean;
  /** Milliseconds from the stop request to ready. */
  ms?: number;
  note?: string;
}

/** The parts of boat's GET /limits that a resize depends on. */
export interface LimitsView {
  canStart: boolean;
  /** Included starts left in each rolling window. Null when the account has no start limits. */
  startsRemaining: { minute: number; hour: number; day: number } | null;
  /** Price of the next start: 0 while it is included, null when it would fail, undefined when boat did not say. */
  nextStartDollars: number | null | undefined;
  machineTypes: { type: Size; available: boolean; reason: string | null }[] | null;
}

export type RefusalReason =
  | 'at_max'
  | 'at_min'
  | 'above_max'
  | 'below_min'
  | 'already'
  | 'size_unavailable'
  | 'hold'
  | 'cooldown'
  | 'daily_budget'
  | 'start_limit'
  | 'start_costs_money'
  | 'in_progress'
  | 'not_running'
  | 'vetoed';

export type Plan =
  | { ok: true; to: Size; notes: string[] }
  | { ok: false; reason: RefusalReason; message: string; retryAfterSec?: number };

export interface PlanInput {
  current: Size;
  direction: Direction;
  /** An explicit target, for example from `theseus run --min-gb`. */
  want?: Size | null;
  policy: Policy;
  /** Null when the API key cannot read /limits. The resize then relies on the fallback at resume time. */
  limits: LimitsView | null;
  history: readonly HistoryEntry[];
  now: number;
  /** A person asked for this: skip the cooldown and the shrink hold. Budget and start limits still apply. */
  force?: boolean;
  /** The machine is about to run out of memory, or already did. */
  urgent?: boolean;
  /** Shrinking is on hold until this time. */
  holdUntil?: number | null;
}

const DAY_MS = 24 * 3600 * 1000;

/** Turn the JSON of GET /limits into the few fields a plan needs. Tolerates missing fields. */
export function limitsView(raw: unknown): LimitsView {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const starts = r['starts'] as Record<string, unknown> | undefined;
  const remaining = (w: string): number | null => {
    const win = starts?.[w] as Record<string, unknown> | undefined;
    return typeof win?.['remaining'] === 'number' ? win['remaining'] : null;
  };
  let startsRemaining: LimitsView['startsRemaining'] = null;
  if (starts && starts['unlimited'] !== true) {
    const m = remaining('minute');
    const h = remaining('hour');
    const d = remaining('day');
    if (m !== null && h !== null && d !== null) startsRemaining = { minute: m, hour: h, day: d };
  }
  const types = Array.isArray(r['machineTypes'])
    ? (r['machineTypes'] as Record<string, unknown>[])
        .filter((t) => isSize(t?.['type']))
        .map((t) => ({ type: t['type'] as Size, available: t['available'] === true, reason: typeof t['reason'] === 'string' ? t['reason'] : null }))
    : null;
  const next = r['nextStartDollars'];
  return {
    canStart: r['canStart'] !== false,
    startsRemaining,
    nextStartDollars: typeof next === 'number' ? next : next === null ? null : undefined,
    machineTypes: types,
  };
}

/**
 * Decide whether a resize may happen and where it goes. Every check runs before the sandbox is
 * stopped, because a refused resume would leave it stopped.
 */
export function planResize(input: PlanInput): Plan {
  const { current, direction, policy, limits, history, now } = input;
  const notes: string[] = [];
  const types = limits?.machineTypes ?? null;
  const available = types ? types.filter((t) => t.available).map((t) => t.type) : null;
  const rungs = ladder(policy.minSize, policy.maxSize, available);
  const why = (size: Size): string => types?.find((t) => t.type === size)?.reason ?? 'the plan does not include it';
  if (!limits) notes.push('could not read boat limits; sizes and start limits are unchecked');

  let to: Size;
  if (direction === 'grow') {
    if (input.want) {
      if (sizeIndex(input.want) <= sizeIndex(current)) return { ok: false, reason: 'already', message: 'the sandbox is already ' + current };
      if (sizeIndex(input.want) > sizeIndex(policy.maxSize)) {
        return { ok: false, reason: 'above_max', message: input.want + ' is above maxSize (' + policy.maxSize + ')' };
      }
      const rung = rungs.find((s) => sizeIndex(s) >= sizeIndex(input.want as Size));
      if (!rung) return { ok: false, reason: 'size_unavailable', message: input.want + ' is not available: ' + why(input.want) };
      to = rung;
    } else {
      const up = nextUp(current, rungs);
      if (!up) {
        if (sizeIndex(current) >= sizeIndex(policy.maxSize)) {
          return { ok: false, reason: 'at_max', message: 'already at maxSize (' + policy.maxSize + ')', retryAfterSec: 600 };
        }
        const wanted = ladder(policy.minSize, policy.maxSize).find((s) => sizeIndex(s) > sizeIndex(current)) as Size;
        return { ok: false, reason: 'size_unavailable', message: wanted + ' is not available: ' + why(wanted), retryAfterSec: 3600 };
      }
      to = up;
    }
  } else {
    if (input.want) {
      if (sizeIndex(input.want) >= sizeIndex(current)) return { ok: false, reason: 'already', message: 'the sandbox is already ' + current };
      if (sizeIndex(input.want) < sizeIndex(policy.minSize)) {
        return { ok: false, reason: 'below_min', message: input.want + ' is below minSize (' + policy.minSize + ')' };
      }
      if (available && !available.includes(input.want)) return { ok: false, reason: 'size_unavailable', message: input.want + ' is not available: ' + why(input.want) };
      to = input.want;
    } else {
      const down = nextDown(current, rungs);
      if (!down) return { ok: false, reason: 'at_min', message: 'already at minSize (' + policy.minSize + ')', retryAfterSec: 600 };
      to = down;
    }
    if (!input.force && input.holdUntil && input.holdUntil > now) {
      return { ok: false, reason: 'hold', message: 'shrinking is on hold', retryAfterSec: Math.ceil((input.holdUntil - now) / 1000) };
    }
  }

  const last = [...history].reverse().find((h) => h.ok);
  if (last && !input.force) {
    const sinceSec = (now - last.at) / 1000;
    const exempt = direction === 'grow' && (last.direction === 'grow' || input.urgent === true);
    if (sinceSec < policy.cooldownSec && !exempt) {
      return {
        ok: false,
        reason: 'cooldown',
        message: 'the last resize was ' + Math.round(sinceSec) + ' s ago (cooldown ' + policy.cooldownSec + ' s)',
        retryAfterSec: Math.ceil(policy.cooldownSec - sinceSec),
      };
    }
  }

  const today = history.filter((h) => now - h.at < DAY_MS);
  if (today.length >= policy.maxResizesPerDay) {
    const oldest = today[0] as HistoryEntry;
    return {
      ok: false,
      reason: 'daily_budget',
      message: today.length + ' resizes in the last 24 h (maxResizesPerDay ' + policy.maxResizesPerDay + ')',
      retryAfterSec: Math.max(1, Math.ceil((oldest.at + DAY_MS - now) / 1000)),
    };
  }

  if (limits) {
    if (!limits.canStart) return { ok: false, reason: 'start_limit', message: 'boat says the account cannot start a sandbox now', retryAfterSec: 60 };
    const paid = typeof limits.nextStartDollars === 'number' && limits.nextStartDollars > 0;
    if (limits.nextStartDollars === null) {
      return { ok: false, reason: 'start_limit', message: 'a start limit is full and the next start would fail', retryAfterSec: 60 };
    }
    if (paid && !policy.payForStarts) {
      return {
        ok: false,
        reason: 'start_costs_money',
        message: 'the resume would be a paid extra start ($' + limits.nextStartDollars + '); set payForStarts to allow it',
        retryAfterSec: 300,
      };
    }
    const left = limits.startsRemaining;
    if (left && !paid) {
      // One start for the resume and one spare, so a failed resume can still be retried.
      if (left.minute < 2) return { ok: false, reason: 'start_limit', message: 'fewer than 2 starts left this minute', retryAfterSec: 60 };
      const tight = left.hour < left.day ? { name: 'hour', n: left.hour, wait: 600 } : { name: 'day', n: left.day, wait: 3600 };
      if (tight.n < Math.max(2, policy.startReserve)) {
        return {
          ok: false,
          reason: 'start_limit',
          message: 'only ' + tight.n + ' included starts left this ' + tight.name + ' (startReserve ' + policy.startReserve + ')',
          retryAfterSec: tight.wait,
        };
      }
    }
  }

  return { ok: true, to, notes };
}
