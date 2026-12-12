// Eats memory on purpose. Used to record real pressure traces and for the demo; run it only
// inside a memory-limited cgroup (see scripts/record-traces.sh), never on a machine you care about.
//
//   node scripts/hog.mjs --rate 50 --max 4000 --hold 30 [--sawtooth]
//
// --rate MB per second, --max MB to reach, --hold seconds to keep it, --sawtooth frees and repeats.
const arg = (name, fallback) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};
const rate = arg('rate', 50);
const max = arg('max', 1000);
const hold = arg('hold', 10);
const cycles = process.argv.includes('--sawtooth') ? arg('cycles', 3) : 1;
const CHUNK_MB = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let c = 0; c < cycles; c++) {
  let chunks = [];
  let held = 0;
  while (held < max) {
    // fill() touches every page, so the memory is really in use, not just reserved.
    chunks.push(Buffer.alloc(CHUNK_MB * 1024 * 1024, 1 + (held % 200)));
    held += CHUNK_MB;
    await sleep((1000 * CHUNK_MB) / rate);
  }
  console.log('holding ' + held + ' MB for ' + hold + ' s');
  // Keep touching the memory, like a real program would, so the kernel cannot just swap it away.
  const until = Date.now() + hold * 1000;
  while (Date.now() < until) {
    for (const b of chunks) b[Math.floor(Math.random() * b.length)] ^= 1;
    await sleep(200);
  }
  chunks = [];
  if (global.gc) global.gc();
  if (cycles > 1) await sleep(4000);
}
