/**
 * The boat machine sizes, smallest first. Numbers are from https://docs.boat.dev/machines
 * (checked 2026-12-12). Prices are per hour while the sandbox runs.
 */
export const SIZES = ['small', 'default', 'large', 'xlarge'] as const;
export type Size = (typeof SIZES)[number];

export interface SizeSpec {
  vcpu: number;
  memoryGB: number;
  diskGB: number;
  dollarsPerHour: number;
}

export const SIZE_SPECS: Readonly<Record<Size, SizeSpec>> = {
  small: { vcpu: 2, memoryGB: 4, diskGB: 51, dollarsPerHour: 0.018 },
  default: { vcpu: 4, memoryGB: 8, diskGB: 51, dollarsPerHour: 0.036 },
  large: { vcpu: 8, memoryGB: 16, diskGB: 111, dollarsPerHour: 0.072 },
  xlarge: { vcpu: 16, memoryGB: 32, diskGB: 251, dollarsPerHour: 0.2 },
};

export function isSize(value: unknown): value is Size {
  return typeof value === 'string' && (SIZES as readonly string[]).includes(value);
}

export function sizeIndex(size: Size): number {
  return SIZES.indexOf(size);
}

/** The sizes between min and max (inclusive) that are also in `available`, smallest first. */
export function ladder(min: Size, max: Size, available?: readonly Size[] | null): Size[] {
  const lo = sizeIndex(min);
  const hi = sizeIndex(max);
  return SIZES.filter((s, i) => i >= lo && i <= hi && (!available || available.includes(s)));
}

/** First rung strictly above `current`, or null when there is none. */
export function nextUp(current: Size, rungs: readonly Size[]): Size | null {
  const i = sizeIndex(current);
  return rungs.find((s) => sizeIndex(s) > i) ?? null;
}

/** First rung strictly below `current`, or null when there is none. */
export function nextDown(current: Size, rungs: readonly Size[]): Size | null {
  const i = sizeIndex(current);
  const below = rungs.filter((s) => sizeIndex(s) < i);
  return below[below.length - 1] ?? null;
}

/** Smallest rung with at least `gb` of RAM. */
export function smallestWithMemory(gb: number, rungs: readonly Size[]): Size | null {
  return rungs.find((s) => SIZE_SPECS[s].memoryGB >= gb) ?? null;
}

/**
 * MemTotal is a little under the nominal size (7936 MB on an 8 GB machine), so match with slack.
 * Returns null for a machine that is none of the boat sizes (a laptop, a cgroup).
 */
export function sizeFromMemTotalKb(memTotalKb: number): Size | null {
  const gb = memTotalKb / (1024 * 1024);
  for (const s of SIZES) {
    const nominal = SIZE_SPECS[s].memoryGB;
    if (gb <= nominal * 1.02 && gb >= nominal * 0.9) return s;
  }
  return null;
}

/** RAM a size really gives to programs, in kB (the kernel keeps about 3%). */
export function usableMemKb(size: Size): number {
  return Math.floor(SIZE_SPECS[size].memoryGB * 1024 * 1024 * 0.97);
}
