/**
 * Parsers for the kernel files theseus reads. Pure functions: the agent feeds them file contents,
 * the tests feed them recorded text.
 */

/** One PSI file (/proc/pressure/memory, /proc/pressure/cpu, or a cgroup's memory.pressure). Percent values. */
export interface Psi {
  some10: number;
  some60: number;
  full10: number;
  full60: number;
  /** Cumulative stall time in microseconds. */
  someTotalUs: number;
  fullTotalUs: number;
}

export const ZERO_PSI: Readonly<Psi> = { some10: 0, some60: 0, full10: 0, full60: 0, someTotalUs: 0, fullTotalUs: 0 };

/** One observation of the machine. This is also the line format of a recorded trace (JSON Lines). */
export interface Sample {
  /** Unix time in milliseconds. */
  t: number;
  memTotalKb: number;
  memAvailableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
  mem: Psi;
  cpu: Psi;
  /** Cumulative count of kernel OOM kills (the oom_kill line of /proc/vmstat). */
  oomKills: number;
  /** Busy CPU since the previous sample, percent of all vCPUs. Null on the first sample. */
  cpuBusyPct: number | null;
  vcpus: number;
  /** Set when a cgroup limit, not the machine, is what the workload runs into (see applyCgroupLimit). */
  limit?: LimitInfo;
}

/** The memory limit of the cgroup the workload runs in. On boat that is user.slice. */
export interface LimitInfo {
  /** The cgroup's name, for example user.slice. */
  cgroup: string;
  maxKb: number;
  /** Memory charged to the cgroup that the kernel cannot simply drop. */
  usedKb: number;
  /** False when the cgroup may not swap (memory.swap.max is 0). */
  swap: boolean;
}

export function parsePsi(text: string | null | undefined): Psi {
  const out: Psi = { ...ZERO_PSI };
  if (!text) return out;
  for (const line of text.split('\n')) {
    const kind = line.startsWith('some') ? 'some' : line.startsWith('full') ? 'full' : null;
    if (!kind) continue;
    const avg10 = /avg10=([\d.]+)/.exec(line);
    const avg60 = /avg60=([\d.]+)/.exec(line);
    const total = /total=(\d+)/.exec(line);
    if (kind === 'some') {
      out.some10 = avg10 ? Number(avg10[1]) : 0;
      out.some60 = avg60 ? Number(avg60[1]) : 0;
      out.someTotalUs = total ? Number(total[1]) : 0;
    } else {
      out.full10 = avg10 ? Number(avg10[1]) : 0;
      out.full60 = avg60 ? Number(avg60[1]) : 0;
      out.fullTotalUs = total ? Number(total[1]) : 0;
    }
  }
  return out;
}

export interface MemInfo {
  memTotalKb: number;
  memAvailableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
}

export function parseMeminfo(text: string): MemInfo {
  const field = (name: string): number | null => {
    const m = new RegExp('^' + name + ':\\s+(\\d+)', 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const total = field('MemTotal');
  if (total === null) throw new Error('meminfo has no MemTotal line');
  // MemAvailable exists since Linux 3.14. The fallback is the old "free + buffers + cached" guess.
  const available = field('MemAvailable') ?? (field('MemFree') ?? 0) + (field('Buffers') ?? 0) + (field('Cached') ?? 0);
  return {
    memTotalKb: total,
    memAvailableKb: Math.min(available, total),
    swapTotalKb: field('SwapTotal') ?? 0,
    swapFreeKb: field('SwapFree') ?? 0,
  };
}

/** Reads the oom_kill counter from /proc/vmstat or from a cgroup's memory.events. */
export function parseOomKills(text: string | null | undefined): number {
  if (!text) return 0;
  const m = /^oom_kill\s+(\d+)/m.exec(text);
  return m ? Number(m[1]) : 0;
}

export interface CpuTimes {
  busy: number;
  total: number;
}

/** First line of /proc/stat: cpu user nice system idle iowait irq softirq steal ... */
export function parseCpuStat(text: string | null | undefined): CpuTimes | null {
  if (!text) return null;
  const m = /^cpu\s+(.+)$/m.exec(text);
  const fields = m?.[1];
  if (!fields) return null;
  const n = fields.trim().split(/\s+/).slice(0, 8).map(Number);
  if (n.length < 4 || n.some((x) => !Number.isFinite(x))) return null;
  const total = n.reduce((a, b) => a + b, 0);
  const idle = (n[3] ?? 0) + (n[4] ?? 0);
  return { busy: total - idle, total };
}

export function cpuBusyPct(prev: CpuTimes | null, cur: CpuTimes | null): number | null {
  if (!prev || !cur) return null;
  const dt = cur.total - prev.total;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, (100 * (cur.busy - prev.busy)) / dt));
}

export interface ProcFiles {
  meminfo: string;
  memPressure: string | null;
  cpuPressure: string | null;
  vmstat: string | null;
  stat: string | null;
}

export function sampleFromProc(files: ProcFiles, t: number, vcpus: number, prevCpu: CpuTimes | null): { sample: Sample; cpu: CpuTimes | null } {
  const cpu = parseCpuStat(files.stat);
  const sample: Sample = {
    t,
    ...parseMeminfo(files.meminfo),
    mem: parsePsi(files.memPressure),
    cpu: parsePsi(files.cpuPressure),
    oomKills: parseOomKills(files.vmstat),
    cpuBusyPct: cpuBusyPct(prevCpu, cpu),
    vcpus,
  };
  return { sample, cpu };
}

/** The cgroup v2 files of one group. Lets the agent watch a container or a test group instead of the whole machine. */
export interface CgroupFiles {
  memoryCurrent: string;
  memoryMax: string;
  memoryStat: string | null;
  memorySwapCurrent: string | null;
  memorySwapMax: string | null;
  memoryEvents: string | null;
  memoryPressure: string | null;
  cpuPressure: string | null;
}

function statField(text: string | null, name: string): number {
  if (!text) return 0;
  const m = new RegExp('^' + name + '\\s+(\\d+)', 'm').exec(text);
  return m ? Number(m[1]) : 0;
}

export function sampleFromCgroup(files: CgroupFiles, host: MemInfo, t: number, vcpus: number): Sample {
  const kb = (bytes: number): number => Math.floor(bytes / 1024);
  const maxRaw = files.memoryMax.trim();
  const totalKb = maxRaw === 'max' ? host.memTotalKb : kb(Number(maxRaw));
  const currentKb = kb(Number(files.memoryCurrent.trim()));
  // Page cache that the kernel can drop without swapping still counts as available, as in MemAvailable.
  const reclaimableKb = kb(statField(files.memoryStat, 'inactive_file'));
  const swapMaxRaw = (files.memorySwapMax ?? '0').trim();
  const swapTotalKb = swapMaxRaw === 'max' ? host.swapTotalKb : kb(Number(swapMaxRaw) || 0);
  const swapUsedKb = kb(Number((files.memorySwapCurrent ?? '0').trim()) || 0);
  return {
    t,
    memTotalKb: totalKb,
    memAvailableKb: Math.max(0, Math.min(totalKb, totalKb - currentKb + reclaimableKb)),
    swapTotalKb,
    swapFreeKb: Math.max(0, swapTotalKb - swapUsedKb),
    mem: parsePsi(files.memoryPressure),
    cpu: parsePsi(files.cpuPressure),
    oomKills: parseOomKills(files.memoryEvents),
    cpuBusyPct: null,
    vcpus,
  };
}

/**
 * Tighten a machine sample with the memory limit of the cgroup the workload runs in.
 *
 * boat puts everything a user runs (SSH sessions, commands from the API, their children) in
 * user.slice with memory.max at about 87% of RAM and memory.swap.max at 0. Measured on real
 * sandboxes on 2026-12-12: 3399 MB on a 4 GB machine. A process there is killed when the slice
 * reaches that limit, while /proc/meminfo still shows 15% of RAM available and swap unused. So
 * the machine's own numbers never get near the grow thresholds before the kill.
 *
 * The result keeps the machine's MemTotal (the size is read from it) and reports as available
 * whichever is smaller: what the machine has left, or what the cgroup has left. A cgroup that may
 * not swap has no swap to fall back on. A cgroup with no limit changes nothing.
 */
export function applyCgroupLimit(sample: Sample, files: CgroupFiles, name: string): Sample {
  const kb = (bytes: number): number => Math.floor(bytes / 1024);
  const maxBytes = Number(files.memoryMax.trim());
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return sample;
  const maxKb = kb(maxBytes);
  const currentKb = kb(Number(files.memoryCurrent.trim()) || 0);
  // The kernel drops clean page cache before it kills. Cold cache goes first; count half of the
  // cache in active use, which is about what MemAvailable does for the whole machine.
  const reclaimableKb = kb(statField(files.memoryStat, 'inactive_file') + statField(files.memoryStat, 'active_file') / 2);
  const usedKb = Math.max(0, currentKb - reclaimableKb);
  const headroomKb = Math.max(0, maxKb - usedKb);
  const swapMaxRaw = (files.memorySwapMax ?? 'max').trim();
  let { swapTotalKb, swapFreeKb } = sample;
  if (swapMaxRaw !== 'max') {
    const swapMaxKb = kb(Number(swapMaxRaw) || 0);
    const swapUsedKb = kb(Number((files.memorySwapCurrent ?? '0').trim()) || 0);
    swapTotalKb = Math.min(swapTotalKb, swapMaxKb);
    swapFreeKb = Math.min(swapFreeKb, Math.max(0, swapMaxKb - swapUsedKb));
  }
  const own = parsePsi(files.memoryPressure);
  const mem: Psi = {
    some10: Math.max(sample.mem.some10, own.some10),
    some60: Math.max(sample.mem.some60, own.some60),
    full10: Math.max(sample.mem.full10, own.full10),
    full60: Math.max(sample.mem.full60, own.full60),
    someTotalUs: Math.max(sample.mem.someTotalUs, own.someTotalUs),
    fullTotalUs: Math.max(sample.mem.fullTotalUs, own.fullTotalUs),
  };
  return {
    ...sample,
    memAvailableKb: Math.min(sample.memAvailableKb, headroomKb),
    swapTotalKb,
    swapFreeKb,
    mem,
    limit: { cgroup: name, maxKb, usedKb, swap: swapTotalKb > 0 },
  };
}

export function isSample(value: unknown): value is Sample {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s['t'] === 'number' &&
    typeof s['memTotalKb'] === 'number' &&
    typeof s['memAvailableKb'] === 'number' &&
    typeof s['oomKills'] === 'number' &&
    typeof s['mem'] === 'object' &&
    s['mem'] !== null
  );
}

/** Reads a trace: one Sample as JSON per line. Lines that start with # are comments. */
export function parseTrace(text: string): Sample[] {
  const out: Sample[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const value: unknown = JSON.parse(trimmed);
    if (!isSample(value)) throw new Error('not a theseus sample: ' + trimmed.slice(0, 80));
    out.push({ ...value, cpu: value.cpu ?? { ...ZERO_PSI }, cpuBusyPct: value.cpuBusyPct ?? null, vcpus: value.vcpus ?? 1 });
  }
  return out;
}
