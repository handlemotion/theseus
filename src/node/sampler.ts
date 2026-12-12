import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { parseMeminfo, sampleFromCgroup, sampleFromProc, type CpuTimes, type Sample } from '../signals.ts';

export interface SamplerOptions {
  /** Default /proc. */
  procRoot?: string;
  /** Watch this cgroup v2 directory instead of the whole machine, for example /sys/fs/cgroup/my.slice. */
  cgroup?: string;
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
  private prevCpu: CpuTimes | null = null;
  private readonly vcpus = availableParallelism();

  constructor(options: SamplerOptions = {}) {
    this.procRoot = options.procRoot ?? '/proc';
    this.cgroup = options.cgroup ?? null;
  }

  read(now: number = Date.now()): Sample {
    const meminfo = read(join(this.procRoot, 'meminfo'));
    if (meminfo === null) throw new Error('cannot read ' + join(this.procRoot, 'meminfo'));
    if (this.cgroup) {
      const cg = this.cgroup;
      const current = read(join(cg, 'memory.current'));
      const max = read(join(cg, 'memory.max'));
      if (current === null || max === null) throw new Error('not a cgroup v2 memory group: ' + cg);
      return sampleFromCgroup(
        {
          memoryCurrent: current,
          memoryMax: max,
          memoryStat: read(join(cg, 'memory.stat')),
          memorySwapCurrent: read(join(cg, 'memory.swap.current')),
          memorySwapMax: read(join(cg, 'memory.swap.max')),
          memoryEvents: read(join(cg, 'memory.events')),
          memoryPressure: read(join(cg, 'memory.pressure')),
          cpuPressure: read(join(cg, 'cpu.pressure')),
        },
        parseMeminfo(meminfo),
        now,
        this.vcpus,
      );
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
    return sample;
  }
}
