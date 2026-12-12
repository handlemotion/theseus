import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCgroupLimit, cpuBusyPct, parseCpuStat, parseMeminfo, parseOomKills, parsePsi, parseTrace, sampleFromCgroup, sampleFromProc, type CgroupFiles } from '../src/signals.ts';
import { sizeFromMemTotalKb } from '../src/sizes.ts';

// Copied from a boat "default" sandbox (4 vCPU / 8 GB), kernel 7.0, on 2026-12-12.
const MEMINFO = [
  'MemTotal:        8127440 kB',
  'MemFree:         3678208 kB',
  'MemAvailable:    6796372 kB',
  'Buffers:          120000 kB',
  'Cached:          3200000 kB',
  'SwapCached:            0 kB',
  'SwapTotal:       2097148 kB',
  'SwapFree:        2097148 kB',
].join('\n');
const PSI_MEM = 'some avg10=0.18 avg60=0.51 avg300=0.10 total=1234567\nfull avg10=0.12 avg60=0.40 avg300=0.08 total=7654321\n';
const PSI_CPU = 'some avg10=0.39 avg60=0.26 avg300=0.66 total=7872499\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';

test('parsePsi reads both lines and tolerates a missing file', () => {
  assert.deepEqual(parsePsi(PSI_MEM), { some10: 0.18, some60: 0.51, full10: 0.12, full60: 0.4, someTotalUs: 1234567, fullTotalUs: 7654321 });
  assert.equal(parsePsi(null).some10, 0);
  // Kernels before 5.13 have no "full" line for CPU.
  assert.equal(parsePsi('some avg10=1.00 avg60=2.00 avg300=3.00 total=5\n').full10, 0);
});

test('parseMeminfo reads the four numbers and falls back when MemAvailable is missing', () => {
  assert.deepEqual(parseMeminfo(MEMINFO), { memTotalKb: 8127440, memAvailableKb: 6796372, swapTotalKb: 2097148, swapFreeKb: 2097148 });
  const old = parseMeminfo(MEMINFO.replace(/MemAvailable.*\n/, ''));
  assert.equal(old.memAvailableKb, 3678208 + 120000 + 3200000);
  assert.throws(() => parseMeminfo('garbage'));
});

test('parseOomKills reads /proc/vmstat and a cgroup memory.events', () => {
  assert.equal(parseOomKills('nr_free_pages 1\noom_kill 3\nallocstall_dma 0\n'), 3);
  assert.equal(parseOomKills('low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\noom_group_kill 0\n'), 1);
  assert.equal(parseOomKills(null), 0);
});

test('CPU busy percent comes from two readings of /proc/stat', () => {
  const a = parseCpuStat('cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\n');
  const b = parseCpuStat('cpu  150 0 150 900 0 0 0 0 0 0\n');
  assert.deepEqual(a, { busy: 200, total: 1000 });
  assert.equal(cpuBusyPct(a, b), 50);
  assert.equal(cpuBusyPct(null, b), null);
  assert.equal(parseCpuStat('nonsense'), null);
});

test('sampleFromProc puts it together', () => {
  const { sample } = sampleFromProc({ meminfo: MEMINFO, memPressure: PSI_MEM, cpuPressure: PSI_CPU, vmstat: 'oom_kill 2\n', stat: null }, 1000, 4, null);
  assert.equal(sample.memTotalKb, 8127440);
  assert.equal(sample.mem.full10, 0.12);
  assert.equal(sample.cpu.some60, 0.26);
  assert.equal(sample.oomKills, 2);
  assert.equal(sample.cpuBusyPct, null);
  assert.equal(sizeFromMemTotalKb(sample.memTotalKb), 'default');
});

test('sampleFromCgroup maps a cgroup onto the same shape', () => {
  const s = sampleFromCgroup(
    {
      memoryCurrent: String(900 * 1024 * 1024),
      memoryMax: String(1024 * 1024 * 1024),
      memoryStat: 'anon 800000000\ninactive_file ' + 50 * 1024 * 1024 + '\nactive_file 1000\n',
      memorySwapCurrent: String(64 * 1024 * 1024),
      memorySwapMax: String(256 * 1024 * 1024),
      memoryEvents: 'oom 1\noom_kill 1\n',
      memoryPressure: PSI_MEM,
      cpuPressure: null,
    },
    parseMeminfo(MEMINFO),
    5,
    4,
  );
  assert.equal(s.memTotalKb, 1024 * 1024);
  assert.equal(s.memAvailableKb, (1024 - 900 + 50) * 1024);
  assert.equal(s.swapTotalKb - s.swapFreeKb, 64 * 1024);
  assert.equal(s.oomKills, 1);
  // "max" means no limit of its own: the machine's numbers apply.
  const unlimited = sampleFromCgroup({ memoryCurrent: '1024', memoryMax: 'max', memoryStat: null, memorySwapCurrent: null, memorySwapMax: 'max', memoryEvents: null, memoryPressure: null, cpuPressure: null }, parseMeminfo(MEMINFO), 5, 4);
  assert.equal(unlimited.memTotalKb, 8127440);
  assert.equal(unlimited.swapTotalKb, 2097148);
});

// user.slice on a real boat "small" sandbox (2 vCPU / 4 GB), read on 2026-12-12: the limit is
// 3399 MB and the slice may not swap. A process there dies at that limit, with /proc/meminfo
// still showing about 15% of RAM available and the 2 GB swap file unused.
const SMALL_MEMINFO = ['MemTotal:        4005520 kB', 'MemAvailable:     650000 kB', 'SwapTotal:       2097148 kB', 'SwapFree:        1848124 kB'].join('\n');
const userSlice = (currentMB: number, stat = ''): CgroupFiles => ({
  memoryCurrent: String(currentMB * 1024 * 1024),
  memoryMax: '3564109824',
  memoryStat: stat,
  memorySwapCurrent: '0',
  memorySwapMax: '0',
  memoryEvents: 'oom 0\noom_kill 0\n',
  memoryPressure: 'some avg10=31.00 avg60=4.00 avg300=1.00 total=900\nfull avg10=12.00 avg60=2.00 avg300=0.50 total=800\n',
  cpuPressure: null,
});

test('applyCgroupLimit: the limit boat puts on user.slice is what counts, not the machine', () => {
  const machine = sampleFromProc({ meminfo: SMALL_MEMINFO, memPressure: PSI_MEM, cpuPressure: PSI_CPU, vmstat: 'oom_kill 0\n', stat: null }, 1000, 2, null).sample;
  assert.equal(Math.round((100 * machine.memAvailableKb) / machine.memTotalKb), 16, 'the machine alone looks fine');
  const s = applyCgroupLimit(machine, userSlice(3350), 'user.slice');
  assert.equal(s.memTotalKb, 4005520, 'MemTotal stays the machine, so the size is still read from it');
  assert.equal(s.memAvailableKb, 3564109824 / 1024 - 3350 * 1024, '49 MB before the kill');
  assert.equal(s.swapTotalKb, 0, 'the slice may not swap, so the swap file is no reserve');
  assert.equal(s.swapFreeKb, 0);
  assert.equal(s.mem.some10, 31, 'the pressure inside the slice shows, the machine-wide number hides it');
  assert.equal(s.mem.full10, 12);
  assert.deepEqual(s.limit, { cgroup: 'user.slice', maxKb: 3480576, usedKb: 3350 * 1024, swap: false });
});

test('applyCgroupLimit: page cache the kernel can drop is not counted as used', () => {
  const machine = sampleFromProc({ meminfo: SMALL_MEMINFO.replace('650000', '2500000'), memPressure: null, cpuPressure: null, vmstat: null, stat: null }, 1000, 2, null).sample;
  const stat = 'anon ' + 1000 * 1024 * 1024 + '\ninactive_file ' + 1200 * 1024 * 1024 + '\nactive_file ' + 400 * 1024 * 1024 + '\n';
  const s = applyCgroupLimit(machine, userSlice(2700, stat), 'user.slice');
  // 2700 MB charged, of which 1200 MB cold cache and half of 400 MB warm cache can go.
  assert.equal(s.limit?.usedKb, (2700 - 1200 - 200) * 1024);
  assert.equal(s.memAvailableKb, 3480576 - 1300 * 1024);
});

test('applyCgroupLimit: a group with no limit, as on an ordinary machine, changes nothing', () => {
  const machine = sampleFromProc({ meminfo: MEMINFO, memPressure: PSI_MEM, cpuPressure: PSI_CPU, vmstat: null, stat: null }, 1000, 4, null).sample;
  assert.deepEqual(applyCgroupLimit(machine, { ...userSlice(500), memoryMax: 'max\n' }, 'user.slice'), machine);
  // The machine is the tighter of the two: its number stands.
  const roomy = applyCgroupLimit({ ...machine, memAvailableKb: 100_000 }, userSlice(500), 'user.slice');
  assert.equal(roomy.memAvailableKb, 100_000);
});

test('sizeFromMemTotalKb recognises the four boat sizes and nothing else', () => {
  assert.equal(sizeFromMemTotalKb(3.87 * 1024 * 1024), 'small');
  assert.equal(sizeFromMemTotalKb(8127440), 'default');
  assert.equal(sizeFromMemTotalKb(15.6 * 1024 * 1024), 'large');
  assert.equal(sizeFromMemTotalKb(31.3 * 1024 * 1024), 'xlarge');
  assert.equal(sizeFromMemTotalKb(1024 * 1024), null);
  assert.equal(sizeFromMemTotalKb(64 * 1024 * 1024), null);
});

test('parseTrace skips comments and rejects lines that are not samples', () => {
  const line = JSON.stringify({ t: 1, memTotalKb: 10, memAvailableKb: 5, swapTotalKb: 0, swapFreeKb: 0, mem: {}, oomKills: 0 });
  assert.equal(parseTrace('# a comment\n' + line + '\n\n').length, 1);
  assert.throws(() => parseTrace('{"hello":1}\n'));
});
