import { isSize, sizeIndex, type Size } from './sizes.ts';

export interface Policy {
  /** Never shrink below this size. */
  minSize: Size;
  /** Never grow above this size. `large` and `xlarge` are opt-in: they need a bigger boat plan. */
  maxSize: Size;
  /** Decide and report, but never stop, resume, freeze or signal anything. */
  dryRun: boolean;
  grow: {
    /** Memory PSI "some" avg10 (percent) at or above this counts as pressure. */
    psiSomeAvg10: number;
    /** Memory PSI "full" avg10 (percent) at or above this counts as pressure. */
    psiFullAvg10: number;
    /** PSI only counts while MemAvailable is at or below this percent. Above it, the pressure comes from a memory-limited container. */
    psiMaxAvailablePct: number;
    /** MemAvailable at or below this percent of MemTotal counts as low memory... */
    availablePct: number;
    /** ...once this percent of swap is in use (ignored on a machine with no swap). */
    swapUsedPct: number;
    /** Grow at once when, at the rate memory is going, RAM and swap run out within this many seconds. 0 turns this off. */
    horizonSec: number;
    /** Pressure must hold this long before a grow is requested. An OOM kill skips the wait. */
    sustainSec: number;
    /** Request a grow as soon as the kernel OOM killer has fired. */
    onOomKill: boolean;
    cpu: {
      /** Off by default: a resize ends the job that causes the CPU pressure, which would have finished by itself. */
      enabled: boolean;
      psiSomeAvg60: number;
      sustainSec: number;
    };
  };
  shrink: {
    /** All shrink conditions must hold this many minutes without a break. */
    afterIdleMin: number;
    /** Memory in use (swap included) must fit in this percent of the smaller size. */
    fitPct: number;
    /** Memory PSI "some" avg60 must stay at or below this. */
    psiSomeAvg60: number;
    /** Busy CPU must fit in this percent of the smaller size's vCPUs. */
    cpuBusyPct: number;
  };
  /** Minimum seconds between two resizes. A grow right after a grow is exempt. */
  cooldownSec: number;
  /** Resizes allowed per sandbox in any 24 hours. Each one costs one boat start. */
  maxResizesPerDay: number;
  /** Refuse to resize when the account has fewer included starts than this left in the hour or day window. */
  startReserve: number;
  /** Allow a resize whose resume would be a paid extra start. */
  payForStarts: boolean;
  freeze: {
    /** SIGSTOP the heaviest process group when an OOM kill is close, then ask for an urgent grow. */
    enabled: boolean;
    /** MemAvailable at or below this percent with swap nearly full triggers the freeze... */
    availablePct: number;
    /** ...and so does memory that, at the current rate, runs out within this many seconds. */
    horizonSec: number;
    /** A frozen group is thawed (SIGCONT) after this long, whatever happened. */
    maxSec: number;
    /** Only freeze a group that holds at least this percent of the memory in use. */
    minSharePct: number;
    /** A group is never frozen when any of its processes has a name that matches one of these. */
    protect: string[];
  };
  /** Ask boat for an exact stop. Slower; needed when a database writes through mmap. Boat keeps the setting. */
  exactStop: boolean;
  timeouts: {
    /** All checkpoint hooks together. */
    checkpointSec: number;
    /** One hook script. */
    hookSec: number;
    /** Wait for boat to report the sandbox stopped. boat itself gives up on a refused stop after 5 minutes. */
    stopSec: number;
    /** Keep trying the new size this long before falling back to the old one. */
    resumeSec: number;
  };
}

export type DeepPartial<T> = T extends (infer U)[]
  ? U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export type PolicyInput = DeepPartial<Policy>;

/**
 * What must stay alive for boat to snapshot and for you to log in. Each entry is matched as a
 * prefix of the process name and of the program or script on its command line.
 */
export const DEFAULT_PROTECT: readonly string[] = [
  'systemd',
  'sshd',
  'ascii-',
  'boat',
  'theseus',
  'dockerd',
  'containerd',
  'dbus-daemon',
  'agetty',
  'login',
  'Xorg',
];

export const DEFAULT_POLICY: Readonly<Policy> = {
  minSize: 'small',
  maxSize: 'default',
  dryRun: false,
  grow: {
    psiSomeAvg10: 25,
    psiFullAvg10: 10,
    psiMaxAvailablePct: 30,
    availablePct: 10,
    swapUsedPct: 25,
    horizonSec: 15,
    sustainSec: 10,
    onOomKill: true,
    cpu: { enabled: false, psiSomeAvg60: 75, sustainSec: 180 },
  },
  shrink: { afterIdleMin: 15, fitPct: 60, psiSomeAvg60: 1, cpuBusyPct: 60 },
  cooldownSec: 300,
  maxResizesPerDay: 12,
  startReserve: 10,
  payForStarts: false,
  freeze: {
    enabled: false,
    availablePct: 4,
    horizonSec: 5,
    maxSec: 120,
    minSharePct: 25,
    protect: [...DEFAULT_PROTECT],
  },
  exactStop: false,
  timeouts: { checkpointSec: 60, hookSec: 30, stopSec: 360, resumeSec: 300 },
};

export class PolicyError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super('invalid theseus policy: ' + problems.join('; '));
    this.name = 'PolicyError';
    this.problems = problems;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge(base: unknown, over: unknown, path: string, problems: string[]): unknown {
  if (over === undefined) return base;
  if (isPlainObject(base)) {
    if (!isPlainObject(over)) {
      problems.push(path + ' must be an object');
      return base;
    }
    const out: Record<string, unknown> = { ...base };
    for (const key of Object.keys(over)) {
      const where = path ? path + '.' + key : key;
      if (!(key in base)) {
        problems.push('unknown option ' + where);
        continue;
      }
      out[key] = merge(base[key], over[key], where, problems);
    }
    return out;
  }
  if (Array.isArray(base)) {
    if (!Array.isArray(over) || over.some((x) => typeof x !== 'string')) {
      problems.push(path + ' must be a list of strings');
      return base;
    }
    return [...over];
  }
  if (typeof over !== typeof base) {
    problems.push(path + ' must be a ' + typeof base);
    return base;
  }
  return over;
}

function range(problems: string[], name: string, value: number, min: number, max: number): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    problems.push(name + ' must be between ' + min + ' and ' + max + ' (got ' + value + ')');
  }
}

/** Fill in the defaults, then check every value. Throws PolicyError listing every problem at once. */
export function resolvePolicy(input?: PolicyInput | null): Policy {
  const problems: string[] = [];
  const p = merge(structuredClone(DEFAULT_POLICY), input ?? {}, '', problems) as Policy;
  if (!isSize(p.minSize)) problems.push('minSize must be one of small, default, large, xlarge');
  if (!isSize(p.maxSize)) problems.push('maxSize must be one of small, default, large, xlarge');
  if (isSize(p.minSize) && isSize(p.maxSize) && sizeIndex(p.minSize) > sizeIndex(p.maxSize)) {
    problems.push('minSize (' + p.minSize + ') is bigger than maxSize (' + p.maxSize + ')');
  }
  range(problems, 'grow.psiSomeAvg10', p.grow.psiSomeAvg10, 1, 100);
  range(problems, 'grow.psiFullAvg10', p.grow.psiFullAvg10, 1, 100);
  range(problems, 'grow.psiMaxAvailablePct', p.grow.psiMaxAvailablePct, 1, 100);
  range(problems, 'grow.availablePct', p.grow.availablePct, 1, 50);
  range(problems, 'grow.swapUsedPct', p.grow.swapUsedPct, 0, 100);
  range(problems, 'grow.sustainSec', p.grow.sustainSec, 0, 3600);
  range(problems, 'grow.horizonSec', p.grow.horizonSec, 0, 300);
  range(problems, 'grow.cpu.psiSomeAvg60', p.grow.cpu.psiSomeAvg60, 1, 100);
  range(problems, 'grow.cpu.sustainSec', p.grow.cpu.sustainSec, 0, 86400);
  range(problems, 'shrink.afterIdleMin', p.shrink.afterIdleMin, 0.1, 10080);
  range(problems, 'shrink.fitPct', p.shrink.fitPct, 10, 90);
  range(problems, 'shrink.psiSomeAvg60', p.shrink.psiSomeAvg60, 0, 100);
  range(problems, 'shrink.cpuBusyPct', p.shrink.cpuBusyPct, 1, 100);
  range(problems, 'cooldownSec', p.cooldownSec, 0, 86400);
  range(problems, 'maxResizesPerDay', p.maxResizesPerDay, 0, 1000);
  range(problems, 'startReserve', p.startReserve, 0, 100000);
  range(problems, 'freeze.availablePct', p.freeze.availablePct, 0.5, 50);
  range(problems, 'freeze.horizonSec', p.freeze.horizonSec, 1, 60);
  range(problems, 'freeze.maxSec', p.freeze.maxSec, 5, 600);
  range(problems, 'freeze.minSharePct', p.freeze.minSharePct, 1, 100);
  range(problems, 'timeouts.checkpointSec', p.timeouts.checkpointSec, 1, 590);
  range(problems, 'timeouts.hookSec', p.timeouts.hookSec, 1, 590);
  range(problems, 'timeouts.stopSec', p.timeouts.stopSec, 30, 3600);
  range(problems, 'timeouts.resumeSec', p.timeouts.resumeSec, 30, 3600);
  // The gap between "grow" and "shrink" is what stops flapping: memory that just fits the smaller
  // size at shrink time must sit clearly below the point where that size would ask to grow again.
  if (p.shrink.fitPct > 100 - p.grow.availablePct - 10) {
    problems.push(
      'shrink.fitPct (' + p.shrink.fitPct + ') is too close to the grow threshold; keep it at or below ' +
        (100 - p.grow.availablePct - 10),
    );
  }
  if (problems.length > 0) throw new PolicyError(problems);
  return p;
}
