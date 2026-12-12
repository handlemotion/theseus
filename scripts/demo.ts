// An end-to-end run on one Linux machine, with everything real except boat itself:
//
//   real   a memory-limited cgroup, a process that outgrows it, the theseus agent watching the
//          kernel's numbers, SIGSTOP on the process group, signed HTTP to the controller, the
//          controller's resize state machine, hook scripts run through the built CLI
//   faked  the boat API (test/fake-boat.ts). "Stopping the sandbox" kills the cgroup's processes,
//          "resuming on the next size" doubles the cgroup's memory limit.
//
//   npm run build && sudo env "PATH=$PATH" node scripts/demo.ts
//
// Needs root (cgroups, signals) and cgroup v2. Takes about a minute.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoatClient } from '../src/boat.ts';
import { Controller } from '../src/controller.ts';
import { createHandler } from '../src/handler.ts';
import { deriveSecret } from '../src/protocol.ts';
import { parseOomKills } from '../src/signals.ts';
import { FakeBoat } from '../test/fake-boat.ts';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(repo, 'dist/theseus.mjs');
if (process.getuid?.() !== 0) throw new Error('run as root: sudo env "PATH=$PATH" node scripts/demo.ts');
if (!existsSync(cli)) throw new Error('run "npm run build" first');

const ID = 'bx_demo0001';
const SECRET = 'demo-secret';
const MB = 1024 * 1024;
const t0 = Date.now();
const say = (who: string, line: string): void => console.log('+' + ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + ' s  ' + who.padEnd(10) + ' ' + line);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- the "sandbox": a cgroup with 1 GB of RAM and 256 MB of swap --------------------------------
const cg = '/sys/fs/cgroup/theseus-demo-' + process.pid;
mkdirSync(cg);
writeFileSync(join(cg, 'memory.max'), String(1024 * MB));
writeFileSync(join(cg, 'memory.swap.max'), String(256 * MB));
const root = mkdtempSync(join(tmpdir(), 'theseus-demo-'));
const state = join(root, 'var/lib/theseus');
const hooks = join(root, 'etc/theseus/hooks');
for (const d of ['checkpoint.d', 'resume.d', 'abort.d']) mkdirSync(join(hooks, d), { recursive: true });
mkdirSync(state, { recursive: true });
const shim = join(root, 'bin');
mkdirSync(shim);
writeFileSync(join(shim, 'theseus'), '#!/bin/sh\nexec ' + process.execPath + ' ' + cli + ' "$@"\n');
chmodSync(join(shim, 'theseus'), 0o755);
const env = { ...process.env, THESEUS_ROOT: root, PATH: shim + ':' + process.env['PATH'] };

// The workload wants 1.5 GB. It is started in the cgroup, and started again by the resume hook.
const jobLog = join(root, 'job.log');
const startJob = 'echo $$ > ' + cg + '/cgroup.procs; ' + process.execPath + ' ' + join(repo, 'scripts/hog.mjs') + ' --rate 60 --max 1500 --hold 4 >> ' + jobLog + ' 2>&1; echo "exit $?" >> ' + jobLog;
writeFileSync(join(hooks, 'checkpoint.d/10-save'), '#!/bin/sh\necho "checkpoint before $THESEUS_DIRECTION $THESEUS_FROM -> $THESEUS_TO ($THESEUS_REASON)" > "$THESEUS_STATE_DIR/saved.txt"\n');
writeFileSync(join(hooks, 'resume.d/10-restart'), '#!/bin/sh\necho "resumed on $THESEUS_SIZE, resized=$THESEUS_RESIZED; starting the job again" >> "$THESEUS_STATE_DIR/saved.txt"\nsetsid sh -c \'' + startJob.replace(/'/g, "'\\''") + '\' >/dev/null 2>&1 &\n');
chmodSync(join(hooks, 'checkpoint.d/10-save'), 0o755);
chmodSync(join(hooks, 'resume.d/10-restart'), 0o755);

// --- fake boat, and a real controller listening for the agent -----------------------------------
const boat = await new FakeBoat().start();
boat.add(ID, 'small');
boat.stopMs = 3000; // made up: the real numbers are unknown until this runs against boat
boat.resumeMs = 3000;
boat.onExec = (_id, req) =>
  new Promise((resolve) => {
    // "Run a command in the sandbox": here, on this machine, with the sandbox's theseus on the PATH.
    const child = spawn('sh', ['-c', req.command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('exit', (code) => resolve({ exitCode: code, stdout, stderr, timedOut: false }));
    child.stdin.end(req.stdin ?? '');
  });

const controller = new Controller({
  boat: createBoatClient({ apiKey: boat.apiKey, baseUrl: boat.url }),
  policy: { minSize: 'small', maxSize: 'default' },
  onEvent: (e) => say('controller', e.type === 'phase' ? 'phase: ' + e.message : e.message),
});
const handler = createHandler({ controller, masterSecret: SECRET, waitUntil: () => undefined });
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    void handler(new Request('http://localhost' + req.url, { method: req.method, headers, body: Buffer.concat(chunks) })).then(async (r) => {
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    });
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const controllerUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/request';

mkdirSync(join(root, 'etc/theseus'), { recursive: true });
writeFileSync(
  join(root, 'etc/theseus/config.json'),
  JSON.stringify({ sandboxId: ID, sampleSec: 0.5, source: { cgroup: cg }, notify: { url: controllerUrl, secret: await deriveSecret(SECRET, ID) }, policy: { freeze: { enabled: true } } }),
);

function startAgent(): ChildProcess {
  const agent = spawn(process.execPath, [cli, 'agent'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const print = (c: Buffer): void => {
    for (const line of c.toString().split('\n')) if (line.trim()) say('agent', line.replace(/^\[[\d:]+\] /, ''));
  };
  agent.stdout?.on('data', print);
  agent.stderr?.on('data', print);
  return agent;
}

const cgState = (): string => {
  const pids = readFileSync(join(cg, 'cgroup.procs'), 'utf8').trim().split('\n').filter(Boolean);
  return pids.map((p) => { try { return (readFileSync('/proc/' + p + '/stat', 'utf8').split(') ')[1] ?? '?')[0]; } catch { return '-'; } }).join('');
};
const usedMB = (): number => Math.round(Number(readFileSync(join(cg, 'memory.current'), 'utf8')) / MB);
const oomKills = (): number => parseOomKills(readFileSync(join(cg, 'memory.events'), 'utf8'));

// --- run ----------------------------------------------------------------------------------------
say('demo', 'sandbox ' + ID + ' is "small": a cgroup with 1024 MB of RAM and 256 MB of swap');
say('demo', 'starting a job that needs 1500 MB (60 MB/s)');
spawn('sh', ['-c', startJob], { stdio: 'ignore', detached: true }).unref();
let agent = startAgent();
let frozenSeen = false;
let resumed = false;
// What a real stop does: the machine goes away, and every process with it.
boat.onStopped = () => {
  const kills = oomKills();
  agent.kill('SIGKILL');
  writeFileSync(join(cg, 'cgroup.kill'), '1');
  rmSync(join(root, 'run'), { recursive: true, force: true }); // /run is memory: gone with the machine
  say('boat(fake)', 'sandbox stopped: machine removed, every process ended. OOM kills before the stop: ' + kills);
};
// What a resume on the next size does: the same disk on a machine with twice the memory.
boat.onReady = (sandbox) => {
  writeFileSync(join(cg, 'memory.max'), String(2048 * MB));
  writeFileSync(join(cg, 'memory.swap.max'), String(512 * MB));
  say('boat(fake)', 'sandbox resumed as "' + sandbox.type + '": the cgroup now has 2048 MB of RAM');
  agent = startAgent();
  resumed = true;
};
const deadline = Date.now() + 120_000;
let result = 'timed out';
while (Date.now() < deadline) {
  await sleep(100);
  if (!resumed && !frozenSeen && cgState().includes('T')) {
    frozenSeen = true;
    say('demo', 'the job is paused (process state T) at ' + usedMB() + ' MB; kernel OOM kills so far: ' + oomKills());
  }
  if (resumed && existsSync(jobLog)) {
    // The first run ended with the machine and wrote nothing. This is the run the resume hook started.
    const exit = /exit \d+/.exec(readFileSync(jobLog, 'utf8'));
    if (exit) {
      result = 'the job, started again by the resume hook, ended with ' + exit[0] + ' after reaching 1500 MB';
      break;
    }
  }
}
agent.kill('SIGTERM');
await sleep(300);

console.log('');
console.log('result          ' + result);
const kills = oomKills();
console.log('kernel OOM kills in the sandbox: ' + kills);
console.log('boat calls      ' + boat.writes().map((w) => w.replace('/sandboxes/' + ID, '')).join(', ') + '   resume body: ' + JSON.stringify(boat.requests.find((r) => r.path.endsWith('/resume'))?.body));
console.log('on the disk     ' + readFileSync(join(state, 'saved.txt'), 'utf8').trim().split('\n').join(' | '));
console.log('job log         ' + readFileSync(jobLog, 'utf8').trim().split('\n').join(' | '));
const status = await controller.status(ID);
const last = status.history.at(-1);
console.log('controller      ' + status.sandbox.type + ', ' + status.resizesLast24h + ' resize in the last 24 h' + (last ? ', took ' + ((last.ms ?? 0) / 1000).toFixed(1) + ' s (stop and resume times are the fake\'s)' : ''));

writeFileSync(join(cg, 'cgroup.kill'), '1');
await sleep(300);
try { rmdirSync(cg); } catch { /* left behind; harmless */ }
server.close();
await boat.close();
process.exit(result.includes('exit 0') && kills === 0 ? 0 : 1);
