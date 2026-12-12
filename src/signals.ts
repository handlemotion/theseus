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
