import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { applyCgroupLimit, parseMeminfo, sampleFromCgroup, sampleFromProc, type CgroupFiles, type CpuTimes, type Sample } from '../signals.ts';

/** Where boat keeps everything a user runs. Its memory.max is what a heavy command runs into. */
export const BOAT_WORK_CGROUP = '/sys/fs/cgroup/user.slice';

export interface SamplerOptions {
  /** Default /proc. */
  procRoot?: string;
  /** Watch this cgroup v2 directory instead of the whole machine, for example /sys/fs/cgroup/my.slice. */
  cgroup?: string;
  /**
   * Watch the machine, and count the memory limit of this cgroup as the ceiling of the workload.
   * Default: /sys/fs/cgroup/user.slice, which has a limit on boat and none on an ordinary
   * machine. false turns it off. Ignored when `cgroup` is set.
   */
  limitCgroup?: string | false;
}

function cgroupFiles(dir: string): CgroupFiles | null {
  const current = read(join(dir, 'memory.current'));
  const max = read(join(dir, 'memory.max'));
  if (current === null || max === null) return null;
  return {
    memoryCurrent: current,
    memoryMax: max,
    memoryStat: read(join(dir, 'memory.stat')),
    memorySwapCurrent: read(join(dir, 'memory.swap.current')),
    memorySwapMax: read(join(dir, 'memory.swap.max')),
    memoryEvents: read(join(dir, 'memory.events')),
    memoryPressure: read(join(dir, 'memory.pressure')),
    cpuPressure: read(join(dir, 'cpu.pressure')),
  };
}

function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Reads one Sample from the kernel. Cheap: a handful of small files under /proc. */
export class Sampler {
  private readonly procRoot: string;
  private readonly cgroup: string | null;
  private readonly limitCgroup: string | null;
  private prevCpu: CpuTimes | null = null;
  private readonly vcpus = availableParallelism();

  constructor(options: SamplerOptions = {}) {
    this.procRoot = options.procRoot ?? '/proc';
    this.cgroup = options.cgroup ?? null;
    this.limitCgroup = this.cgroup || options.limitCgroup === false ? null : (options.limitCgroup ?? BOAT_WORK_CGROUP);
  }

  read(now: number = Date.now()): Sample {
    const meminfo = read(join(this.procRoot, 'meminfo'));
    if (meminfo === null) throw new Error('cannot read ' + join(this.procRoot, 'meminfo'));
    if (this.cgroup) {
      const files = cgroupFiles(this.cgroup);
      if (!files) throw new Error('not a cgroup v2 memory group: ' + this.cgroup);
      return sampleFromCgroup(files, parseMeminfo(meminfo), now, this.vcpus);
    }
    const { sample, cpu } = sampleFromProc(
      {
        meminfo,
        memPressure: read(join(this.procRoot, 'pressure/memory')),
        cpuPressure: read(join(this.procRoot, 'pressure/cpu')),
        vmstat: read(join(this.procRoot, 'vmstat')),
        stat: read(join(this.procRoot, 'stat')),
      },
      now,
      this.vcpus,
      this.prevCpu,
    );
    this.prevCpu = cpu;
    // A missing directory or a group with no limit leaves the machine sample as it is.
    const limit = this.limitCgroup ? cgroupFiles(this.limitCgroup) : null;
    return limit && this.limitCgroup ? applyCgroupLimit(sample, limit, basename(this.limitCgroup)) : sample;
  }
}
