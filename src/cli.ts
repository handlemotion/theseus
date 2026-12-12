import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createBoatClient, isSandboxId, redact, BoatError } from './boat.ts';
import { Controller, ResizeRefused, type ControllerEvent, type ResizeOp, type Status } from './controller.ts';
import { newEngineState, step, type EngineContext } from './decide.ts';
import { createHandler } from './handler.ts';
import { resolvePolicy, PolicyError, type Policy, type PolicyInput } from './policy.ts';
import { deriveSecret, newId, type ControllerReply } from './protocol.ts';
import { parseTrace } from './signals.ts';
import { isSize, ladder, nextDown, nextUp, sizeFromMemTotalKb, sizeIndex, SIZES, SIZE_SPECS, smallestWithMemory, type Size } from './sizes.ts';
import { Agent, loadConfig, VERSION, type AgentConfig, type AgentStatus, type SpoolRequest } from './node/agent.ts';
import { FileStore, readJson, writeJsonAtomic } from './node/file-store.ts';
import { ensureJobDirs, listJobs, newSubmission, submitDone, submitJob, writeSpool } from './node/jobs.ts';
import { bootId, hookAbort, hookCheckpoint, hookResume, type OpInfo } from './node/ops.ts';
import { resolvePaths } from './node/paths.ts';
import { Sampler } from './node/sampler.ts';

const HELP = `theseus ${VERSION}: start boat sandboxes small, grow them under memory pressure, shrink them when idle.

From outside the sandbox (reads the boat API key from BOAT_API_KEY):
  theseus status <id>                    size, allowed sizes, start limits, last resizes
  theseus grow <id> [--to SIZE]          checkpoint, stop, resume one size up
  theseus shrink <id> [--to SIZE]        the same, one size down
  theseus run <id> --min-gb N -- CMD     grow if needed, run CMD in the sandbox, shrink back
  theseus install <id> [--url URL]       put the agent in a sandbox and start it
  theseus watch <id>... [--metrics]      be the controller: poll the sandboxes, resize when asked
  theseus serve [--port 8787]            be the controller: receive signed requests from agents

Inside the sandbox:
  theseus agent                          the daemon (systemd runs it)
  theseus setup [--remove]               write config, hook folders and the systemd unit (root)
  theseus status                         what the agent sees and what it would do
  theseus grow | shrink [--to SIZE]      ask the controller for a resize
  theseus run [--min-gb N] -- CMD        run CMD; it starts again if a resize cuts it short
  theseus jobs                           commands started with "theseus run"
  theseus hold [MINUTES] | release       block or allow shrinking
  theseus record [--seconds N]           write a pressure trace (JSON Lines) to stdout or --out
  theseus replay FILE [--size SIZE]      show what the policy would do with a recorded trace

Options:
  --min SIZE, --max SIZE    size limits: small, default, large, xlarge (default small..default)
  --policy FILE             a JSON policy file (see the README for every option)
  --dry-run                 report what would happen; never stop or resume anything
  --json                    machine-readable output
`;

class UsageError extends Error {}

function fail(message: string, code = 1): never {
  process.stderr.write('theseus: ' + redact(message) + '\n');
  process.exit(code);
}

function out(line: string): void {
  process.stdout.write(line + '\n');
}

function clock(ms: number = Date.now()): string {
  return new Date(ms).toISOString().slice(11, 19);
}

interface Flags {
  to?: string;
  min?: string;
  max?: string;
  policy?: string;
  'dry-run'?: boolean;
  json?: boolean;
  'min-gb'?: string;
  'no-shrink'?: boolean;
  'no-retry'?: boolean;
  env?: string[];
  port?: string;
  url?: string;
  interval?: string;
  seconds?: string;
  out?: string;
  cgroup?: string;
  size?: string;
  metrics?: boolean;
  'no-systemd'?: boolean;
  remove?: boolean;
  help?: boolean;
  version?: boolean;
  'no-wait'?: boolean;
}

function policyInput(flags: Flags): PolicyInput {
  let input: PolicyInput = {};
  const fromEnv = process.env['THESEUS_POLICY'];
  if (fromEnv) input = JSON.parse(fromEnv) as PolicyInput;
  if (flags.policy) input = JSON.parse(readFileSync(flags.policy, 'utf8')) as PolicyInput;
  if (flags.min) input = { ...input, minSize: flags.min as Size };
  if (flags.max) input = { ...input, maxSize: flags.max as Size };
  if (flags['dry-run']) input = { ...input, dryRun: true };
  return input;
}

function stateDir(): string {
  return join(process.env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state'), 'theseus');
}

function makeController(flags: Flags, quiet = false): Controller {
  const apiKey = process.env['BOAT_API_KEY'];
  if (!apiKey) fail('set BOAT_API_KEY to a boat API key (boat api-key create theseus --preset ci)');
  const input = policyInput(flags);
  resolvePolicy(input);
  const onEvent = (e: ControllerEvent): void => {
    if (flags.json) out(JSON.stringify(e));
    else if (!quiet || e.type !== 'phase') process.stderr.write('[' + clock(e.at) + '] ' + e.sandboxId + ' ' + (e.type === 'phase' ? '  ' : '') + e.message + '\n');
  };
  return new Controller({
    boat: createBoatClient({ apiKey, baseUrl: process.env['BOAT_API_BASE'] }),
    store: new FileStore(stateDir()),
    policy: input,
    onEvent,
  });
}

function describeOp(op: ResizeOp | null, reply: ControllerReply): string {
  if (reply.action === 'dry_run') return reply.message ?? 'dry run';
  if (reply.action === 'refused') return 'refused: ' + reply.reason + (reply.message ? ' (' + reply.message + ')' : '');
  if (!op) return 'resize started (' + reply.from + ' -> ' + reply.to + ')';
  const t = op.timings;
  const times = 'checkpoint ' + ((t.checkpointMs ?? 0) / 1000).toFixed(1) + ' s, stop ' + ((t.stopMs ?? 0) / 1000).toFixed(1) + ' s, resume ' + ((t.resumeMs ?? 0) / 1000).toFixed(1) + ' s';
  if (op.outcome === 'resized') return op.from + ' -> ' + op.to + ' in ' + ((t.totalMs ?? 0) / 1000).toFixed(1) + ' s (' + times + ')';
  if (op.outcome === 'fell_back') return 'could not move to ' + op.to + ': ' + op.error + '. The sandbox is back on ' + op.from + '.';
  if (op.outcome === 'aborted') return 'cancelled: ' + op.error + '. The sandbox kept running on ' + op.from + '.';
  return 'FAILED with the sandbox stopped: ' + op.error + '. Resume it by hand: boat resume ' + op.sandboxId;
}

function printStatus(s: Status): void {
  const spec = s.sandbox.type ? SIZE_SPECS[s.sandbox.type] : null;
  out(s.sandbox.id + '  ' + s.sandbox.state + '  ' + (s.sandbox.type ?? '?') + (spec ? ' (' + spec.vcpu + ' vCPU, ' + spec.memoryGB + ' GB, $' + spec.dollarsPerHour + '/h)' : ''));
  out('sizes allowed   ' + s.rungs.join(' < ') + '   (policy ' + s.policy.minSize + '..' + s.policy.maxSize + (s.policy.dryRun ? ', dry run' : '') + ')');
  for (const t of s.limits?.machineTypes ?? []) {
    if (!t.available) out('                ' + t.type + ' is not available: ' + (t.reason ?? 'blocked'));
  }
  if (s.limits?.startsRemaining) {
    const r = s.limits.startsRemaining;
    out('starts left     ' + r.minute + ' this minute, ' + r.hour + ' this hour, ' + r.day + ' today' + (s.limits.nextStartDollars ? '   (next start costs $' + s.limits.nextStartDollars + ')' : ''));
  } else if (!s.limits) out('starts left     unknown (this API key cannot read /limits)');
  out('resizes         ' + s.resizesLast24h + ' of ' + s.policy.maxResizesPerDay + ' in the last 24 h');
  if (s.holdUntil) out('shrink on hold  until ' + new Date(s.holdUntil).toISOString());
  if (s.op) out('in progress     ' + s.op.direction + ' ' + s.op.from + ' -> ' + s.op.to + ', phase ' + s.op.phase + (s.op.stranded ? '  (STRANDED: stopped, still retrying)' : ''));
  for (const h of s.history.slice(-5)) {
    out('  ' + new Date(h.at).toISOString().slice(0, 19) + 'Z  ' + h.direction + ' ' + h.from + ' -> ' + h.to + '  ' + (h.ok ? 'ok' : 'failed') + (h.ms ? '  ' + Math.round(h.ms / 1000) + ' s' : '') + '  ' + h.reason);
  }
}

// --- commands that run outside the sandbox ---------------------------------------------------

async function cmdStatusRemote(id: string, flags: Flags): Promise<void> {
  const s = await makeController(flags).status(id);
  if (flags.json) out(JSON.stringify(s, null, 2));
  else printStatus(s);
}

async function cmdResizeRemote(direction: 'grow' | 'shrink', id: string, flags: Flags): Promise<void> {
  if (flags.to && !isSize(flags.to)) throw new UsageError('--to must be small, default, large or xlarge');
  const controller = makeController(flags);
  const { reply, op } = await controller[direction](id, { want: flags.to as Size | undefined, wait: !flags['no-wait'] });
  if (flags.json) out(JSON.stringify({ reply, op }, null, 2));
  else out(describeOp(op, reply));
  if (!reply.ok) process.exit(3);
  if (op && op.outcome !== 'resized') process.exit(op.outcome === 'stranded' ? 4 : 3);
}

async function cmdRunRemote(id: string, command: string[], flags: Flags): Promise<void> {
  if (command.length === 0) throw new UsageError('nothing to run: theseus run <id> --min-gb 8 -- npm test');
  const minGb = flags['min-gb'] ? Number(flags['min-gb']) : undefined;
  if (minGb !== undefined && !(minGb > 0)) throw new UsageError('--min-gb must be a number of gigabytes');
  const controller = makeController(flags);
  try {
    const result = await controller.run(id, {
      command: command.map(shellQuote).join(' '),
      minMemoryGB: minGb,
      shrinkAfter: !flags['no-shrink'],
      onOutput: (stream, chunk) => (stream === 'stdout' ? process.stdout : process.stderr).write(chunk),
    });
    for (const note of result.notes) process.stderr.write('theseus: ' + note + '\n');
    if (result.oomKilled) process.stderr.write('theseus: the command was killed for using too much memory\n');
    process.exit(result.dryRun ? 0 : (result.exitCode ?? 1));
  } catch (err) {
    if (err instanceof ResizeRefused) fail(err.message, 3);
    throw err;
  }
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_/.:=@%+,-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'";
}

async function cmdWatch(ids: string[], flags: Flags): Promise<void> {
  if (ids.length === 0) throw new UsageError('which sandboxes? theseus watch bx_...');
  const controller = makeController(flags, true);
  const intervalMs = Math.max(2, Number(flags.interval ?? 5)) * 1000;
  let lastObserve = 0;
  process.stderr.write('[' + clock() + '] watching ' + ids.join(', ') + ' every ' + intervalMs / 1000 + ' s' + (flags.metrics ? ' (and boat metrics every 30 s)' : '') + '\n');
  for (;;) {
    for (const id of ids) {
      try {
        await controller.poll(id);
        await controller.settle(id);
        if (flags.metrics && Date.now() - lastObserve > 30_000) {
          const reply = await controller.observe(id);
          if (reply?.action === 'resizing') await controller.settle(id);
        }
      } catch (err) {
        process.stderr.write('[' + clock() + '] ' + id + ' ' + redact(err instanceof Error ? err.message : String(err)) + '\n');
      }
    }
    if (flags.metrics && Date.now() - lastObserve > 30_000) lastObserve = Date.now();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function cmdServe(flags: Flags): Promise<void> {
  const secret = process.env['THESEUS_SECRET'];
  if (!secret) fail('set THESEUS_SECRET to the master secret (the one "theseus install --url" used or printed)');
  const controller = makeController(flags, true);
  const handler = createHandler({
    controller,
    masterSecret: secret,
    boatWebhookSecret: process.env['THESEUS_BOAT_WEBHOOK_SECRET'],
    // This process stays alive, so the resize simply carries on after the answer is sent.
    waitUntil: () => undefined,
  });
  const port = Number(flags.port ?? process.env['PORT'] ?? 8787);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const body = Buffer.concat(chunks);
      const request = new Request('http://localhost' + (req.url ?? '/'), { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
      handler(request).then(
        async (response) => {
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
          res.end(await response.text());
        },
        () => {
          res.writeHead(500);
          res.end();
        },
      );
    });
  });
  server.listen(port, () => process.stderr.write('[' + clock() + '] theseus controller listening on :' + port + ' (POST /request)\n'));
  // Finish resizes that an earlier run of this process left half done.
  setInterval(() => void controller.advanceAll().catch(() => undefined), 5000);
}

function unitFile(wrapper: string): string {
  return [
    '[Unit]',
    'Description=theseus autoscaler agent',
    'Documentation=https://github.com/handlemotion/theseus',
    'After=network-online.target',
    '',
    '[Service]',
    'ExecStart=' + wrapper + ' agent',
    'Restart=always',
    'RestartSec=2',
    '# The agent must be the last thing the kernel kills, and must stay responsive under pressure.',
    'OOMScoreAdjust=-900',
    'MemoryMin=96M',
    'Nice=-5',
    '# Jobs started by "theseus run" outlive a restart of the agent.',
    'KillMode=process',
    'Environment=NODE_OPTIONS=--max-old-space-size=64',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

async function cmdInstall(id: string, flags: Flags): Promise<void> {
  const self = fileURLToPath(import.meta.url);
  if (!self.endsWith('.mjs')) fail('run the built CLI (npm run build, then dist/theseus.mjs) so there is one file to copy into the sandbox');
  const apiKey = process.env['BOAT_API_KEY'];
  if (!apiKey) fail('set BOAT_API_KEY to a boat API key');
  const boat = createBoatClient({ apiKey, baseUrl: process.env['BOAT_API_BASE'] });
  const input = policyInput(flags);
  resolvePolicy(input);
  const config: AgentConfig = { sandboxId: id, policy: input };
  let printedSecret: string | null = null;
  if (flags.url) {
    // The sandbox gets a secret of its own, derived from the master. The master never leaves here.
    let master = process.env['THESEUS_SECRET'];
    if (!master) {
      master = newId('thm') + newId('');
      printedSecret = master;
    }
    config.notify = { url: flags.url.replace(/\/+$/, '').replace(/\/request$/, '') + '/request', secret: await deriveSecret(master, id) };
  }
  const script = [
    'set -e',
    'mkdir -p /usr/local/lib/theseus',
    'cat > /usr/local/lib/theseus/theseus.mjs',
    'NODE=$(command -v node || true)',
    '[ -n "$NODE" ] || NODE=$(su - user -c "command -v node" 2>/dev/null || true)',
    '[ -n "$NODE" ] || { echo "node not found in the sandbox" >&2; exit 1; }',
    '"$NODE" /usr/local/lib/theseus/theseus.mjs setup',
  ].join('; ');
  const r = await boat.exec(id, {
    command: script,
    stdin: readFileSync(self, 'utf8'),
    user: 'root',
    env: { THESEUS_CONFIG_B64: Buffer.from(JSON.stringify(config)).toString('base64') },
    timeoutSeconds: 120,
  });
  if (r.exitCode !== 0) fail('install failed in the sandbox: ' + (r.stderr || r.stdout).trim().slice(-500));
  out(r.stdout.trim());
  if (printedSecret) out('Set this on the controller, and in your shell before the next "theseus install" (it is shown once):\n  THESEUS_SECRET=' + printedSecret);
  else if (!flags.url) out('No controller URL given: run "theseus watch ' + id + '" somewhere to act on what the agent asks.');
}

// --- commands that run inside the sandbox ----------------------------------------------------

function cmdRemove(): void {
  if (process.getuid?.() !== 0) fail('run it as root (sudo theseus setup --remove)');
  spawnSync('systemctl', ['disable', '--now', 'theseus.service'], { encoding: 'utf8' });
  for (const f of ['/etc/systemd/system/theseus.service', '/usr/local/bin/theseus', '/usr/local/lib/theseus/theseus.mjs']) rmSync(f, { force: true });
  spawnSync('systemctl', ['daemon-reload']);
  const paths = resolvePaths();
  out('theseus agent removed. Left in place: ' + paths.configFile + ', ' + paths.hooksDir + ' and ' + paths.stateDir);
}

function cmdSetup(flags: Flags): void {
  if (flags.remove) {
    cmdRemove();
    return;
  }
  if (process.getuid?.() !== 0) fail('setup writes to /etc and /usr/local: run it as root (sudo theseus setup)');
  const paths = resolvePaths();
  for (const d of ['checkpoint.d', 'resume.d', 'abort.d']) mkdirSync(join(paths.hooksDir, d), { recursive: true });
  ensureJobDirs(paths);
  const b64 = process.env['THESEUS_CONFIG_B64'];
  if (b64) {
    writeFileSync(paths.configFile, JSON.stringify(JSON.parse(Buffer.from(b64, 'base64').toString('utf8')), null, 2) + '\n', { mode: 0o600 });
    chmodSync(paths.configFile, 0o600);
  } else if (!existsSync(paths.configFile)) {
    const config: AgentConfig = { sandboxId: process.env['BOAT_ID'], policy: policyInput(flags) };
    writeFileSync(paths.configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  }
  resolvePolicy(loadConfig(paths).policy);
  const lib = '/usr/local/lib/theseus/theseus.mjs';
  const self = fileURLToPath(import.meta.url);
  if (self !== lib) {
    if (!self.endsWith('.mjs')) fail('run the built CLI (dist/theseus.mjs) so there is one file to install');
    mkdirSync(dirname(lib), { recursive: true });
    copyFileSync(self, lib);
  }
  const wrapper = '/usr/local/bin/theseus';
  writeFileSync(wrapper, '#!/bin/sh\nexec ' + process.execPath + ' ' + lib + ' "$@"\n', { mode: 0o755 });
  chmodSync(wrapper, 0o755);
  if (flags['no-systemd']) {
    out('theseus installed at ' + wrapper + ' (no systemd unit written)');
    return;
  }
  writeFileSync('/etc/systemd/system/theseus.service', unitFile(wrapper));
  const steps: string[][] = [['daemon-reload'], ['enable', 'theseus.service'], ['restart', 'theseus.service']];
  for (const args of steps) {
    const r = spawnSync('systemctl', args, { encoding: 'utf8' });
    if (r.status !== 0) fail('systemctl ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout || '').trim());
  }
  out('theseus agent installed and running (systemctl status theseus). Config: ' + paths.configFile + ', hooks: ' + paths.hooksDir);
}

async function cmdAgent(flags: Flags): Promise<void> {
  const paths = resolvePaths();
  const config = loadConfig(paths);
  if (flags['dry-run']) config.policy = { ...config.policy, dryRun: true };
  if (flags.cgroup) config.source = { cgroup: flags.cgroup };
  const agent = new Agent({ paths, config, log: (line) => out('[' + clock() + '] ' + line) });
  const stop = (): void => {
    agent.stop();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await agent.start();
}

function readAgentStatus(): AgentStatus | null {
  return readJson<AgentStatus>(join(resolvePaths().runDir, 'status.json'));
}

function cmdStatusLocal(flags: Flags): void {
  const s = readAgentStatus();
  if (!s) fail('no agent status found. Is the agent running? (systemctl status theseus)');
  if (flags.json) {
    out(JSON.stringify(s, null, 2));
    return;
  }
  const age = Math.round((Date.now() - s.at) / 1000);
  out((s.sandboxId ?? 'this machine') + '  ' + (s.size ?? 'unknown size') + '  (policy ' + s.minSize + '..' + s.maxSize + (s.dryRun ? ', dry run' : '') + ')' + (age > 15 ? '  STALE: last sample ' + age + ' s ago' : ''));
  const v = s.view;
  if (v && s.sample) {
    out('memory     ' + Math.round(v.usedKb / 1024) + ' MB in use, ' + v.availablePct + '% available, swap ' + v.swapUsedPct + '% used');
    out('pressure   memory some=' + v.memSome10 + ' full=' + v.memFull10 + ' (avg10)   cpu some=' + v.cpuSome60 + ' (avg60)' + (v.cpuBusyPct === null ? '' : ', ' + v.cpuBusyPct + '% busy'));
    const l = s.sample.limit;
    if (l) out('limit      ' + l.cgroup + ' may use ' + Math.round(l.maxKb / 1024) + ' MB' + (l.swap ? '' : ' and no swap') + '; ' + Math.round(l.usedKb / 1024) + ' MB in use there');
    out('oom kills  ' + s.sample.oomKills + ' since boot');
    if (v.growForSec > 0) out('grow       conditions met for ' + v.growForSec + ' s');
    if (v.fitsSmaller !== null) out('shrink     ' + (v.fitsSmaller ? 'would fit the smaller size; idle for ' + Math.round(v.idleForSec / 60) + ' min' : 'does not fit the smaller size'));
    for (const n of v.notes) out('note       ' + n);
  }
  if (s.lastAction) out('last ask   ' + clock(s.lastAction.at) + ' ' + s.lastAction.kind + ' (' + s.lastAction.reason + ': ' + s.lastAction.detail + ')');
  if (s.lastReply) out('last reply ' + clock(s.lastReply.at) + ' ' + s.lastReply.action + (s.lastReply.reason ? ': ' + s.lastReply.reason : '') + (s.lastReply.message ? ' (' + s.lastReply.message + ')' : ''));
  for (const g of s.frozen) out('paused     process group ' + g.pgid + ' (' + g.comms.join(', ') + ') since ' + clock(g.at));
  for (const h of s.holds) out('hold       ' + h);
  for (const j of s.jobs) out('job        ' + j.id + ' ' + j.state + ': ' + j.argv.join(' '));
}

async function cmdAskLocal(direction: 'grow' | 'shrink', flags: Flags): Promise<void> {
  if (flags.to && !isSize(flags.to)) throw new UsageError('--to must be small, default, large or xlarge');
  const paths = resolvePaths();
  const before = readAgentStatus();
  if (!before || Date.now() - before.at > 30_000) fail('the agent is not running here, so there is nobody to pass the request on. From outside: theseus ' + direction + ' <sandbox id>');
  const request: SpoolRequest = { direction, want: flags.to, reason: 'manual' };
  writeSpool(paths, newId('ask') + '.json', request);
  const t0 = Date.now();
  while (Date.now() - t0 < 25_000) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const s = readAgentStatus();
    if (s?.lastReply && s.lastReply.at >= t0) {
      const r = s.lastReply;
      out(r.action === 'resizing' ? 'resizing ' + r.from + ' -> ' + r.to + ': this machine stops in a moment and comes back on ' + r.to : r.action + ': ' + (r.message ?? r.reason ?? ''));
      process.exit(r.ok ? 0 : 3);
    }
  }
  out('asked; no answer from the controller yet. It will read the request the next time it polls.');
}

async function cmdRunLocal(command: string[], flags: Flags): Promise<void> {
  if (command.length === 0) throw new UsageError('nothing to run: theseus run --min-gb 8 -- npm test');
  const minGb = flags['min-gb'] ? Number(flags['min-gb']) : null;
  if (minGb !== null && !(minGb > 0)) throw new UsageError('--min-gb must be a number of gigabytes');
  const paths = resolvePaths();
  const haveGb = new Sampler().read().memTotalKb / (1024 * 1024);
  const bigEnough = minGb === null || haveGb >= minGb * 0.9;
  const agentUp = ((): boolean => {
    const s = readAgentStatus();
    return !!s && Date.now() - s.at < 30_000;
  })();
  if (!bigEnough) {
    const want = smallestWithMemory(minGb ?? 0, SIZES);
    if (!want) fail('no boat size has ' + minGb + ' GB of RAM (the biggest, xlarge, has 32)');
    const max = readAgentStatus()?.maxSize;
    if (max && sizeIndex(want) > sizeIndex(max)) fail(minGb + ' GB needs the ' + want + ' size, and this sandbox may only grow to ' + max + ' (maxSize)', 3);
    if (!agentUp) fail('this machine has ' + haveGb.toFixed(1) + ' GB and no theseus agent to ask for more. From outside: theseus run <sandbox id> --min-gb ' + minGb + ' -- ...');
    const job = submitJob(paths, newSubmission({ argv: command, cwd: process.cwd(), minMemoryGB: minGb, retry: !flags['no-retry'], shrinkAfter: !flags['no-shrink'], keepEnv: flags.env }));
    out('queued as ' + job.id + ': this machine has ' + haveGb.toFixed(1) + ' GB, the command wants ' + minGb + '.');
    out('The agent asks for a bigger machine; the sandbox then stops and comes back, and the command runs there.');
    out('This shell ends with the stop. Afterwards: theseus jobs, and the output is in ' + job.logFile);
    process.exit(75);
  }
  // Big enough already: run here, but on the record, so a resize in the middle starts it again.
  const tracked = agentUp && !flags['no-retry'];
  const [cmd, ...args] = command as [string, ...string[]];
  const child = spawn(cmd, args, { stdio: 'inherit' });
  let jobId: string | null = null;
  if (tracked && child.pid) {
    try {
      jobId = submitJob(paths, newSubmission({ argv: command, cwd: process.cwd(), retry: true, shrinkAfter: false, keepEnv: flags.env, running: { pid: child.pid, bootId: bootId() } })).id;
    } catch {
      jobId = null; // The spool is not writable; the command still runs, it is just not on the record.
    }
  }
  const code = await new Promise<number>((resolve) => {
    child.on('error', (err) => {
      process.stderr.write('theseus: ' + err.message + '\n');
      resolve(127);
    });
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  });
  if (jobId) {
    try {
      submitDone(paths, jobId, code);
    } catch {
      // The agent notices by itself that the process is gone.
    }
  }
  process.exit(code);
}

function cmdJobs(flags: Flags): void {
  const jobs = listJobs(resolvePaths());
  if (flags.json) {
    out(JSON.stringify(jobs, null, 2));
    return;
  }
  if (jobs.length === 0) out('no jobs');
  for (const j of jobs) {
    out(j.id + '  ' + j.state.padEnd(7) + (j.exitCode === null ? '' : ' exit ' + j.exitCode) + '  attempts ' + j.attempts + '  ' + j.argv.join(' ') + '\n    log: ' + j.logFile);
  }
}

function cmdHold(minutes: string | undefined): void {
  const mins = minutes ? Number(minutes) : 60;
  if (!(mins > 0)) throw new UsageError('theseus hold [MINUTES]');
  const dir = join(resolvePaths().runDir, 'hold');
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'manual'), { until: Date.now() + mins * 60_000 });
  out('shrinking is on hold for ' + mins + ' min');
}

function cmdRelease(): void {
  rmSync(join(resolvePaths().runDir, 'hold', 'manual'), { force: true });
  out('shrinking is allowed again');
}

async function cmdRecord(flags: Flags): Promise<void> {
  const sampler = new Sampler({ cgroup: flags.cgroup });
  let count = 0;
  const intervalMs = Math.max(0.2, Number(flags.interval ?? 1)) * 1000;
  const until = flags.seconds ? Date.now() + Number(flags.seconds) * 1000 : Infinity;
  const write = (line: string): void => {
    if (flags.out) appendFileSync(flags.out, line + '\n');
    else out(line);
  };
  if (flags.out) writeFileSync(flags.out, '');
  for (;;) {
    try {
      write(JSON.stringify(sampler.read()));
      count += 1;
    } catch (err) {
      // A watched cgroup that goes away ends the recording; that is not an error.
      if (count > 0) break;
      throw err;
    }
    if (Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function cmdReplay(file: string | undefined, flags: Flags): void {
  if (!file) throw new UsageError('theseus replay FILE');
  const samples = parseTrace(readFileSync(file, 'utf8'));
  const policy: Policy = resolvePolicy(policyInput(flags));
  const first = samples[0];
  if (!first) fail('the trace is empty');
  const size = flags.size ? (isSize(flags.size) ? flags.size : fail('--size must be small, default, large or xlarge')) : sizeFromMemTotalKb(first.memTotalKb);
  const rungs = ladder(policy.minSize, policy.maxSize);
  const ctx: EngineContext = { current: size, canGrow: size ? nextUp(size, rungs) !== null : true, smaller: size ? nextDown(size, rungs) : null, shrinkInhibited: false };
  const state = newEngineState();
  const events: { t: number; sec: number; what: string }[] = [];
  let prevOom = first.oomKills;
  let wasFrozen = false;
  for (const s of samples) {
    const d = step(state, s, { ...policy, dryRun: false }, ctx);
    const sec = Math.round((s.t - first.t) / 100) / 10;
    if (s.oomKills > prevOom) events.push({ t: s.t, sec, what: 'KERNEL OOM KILL (' + (s.oomKills - prevOom) + ')' });
    prevOom = s.oomKills;
    if (d.freeze && !wasFrozen) events.push({ t: s.t, sec, what: 'would pause the heaviest process group (' + d.view.availablePct + '% RAM left)' });
    wasFrozen = d.freeze;
    if (d.action.kind !== 'none') events.push({ t: s.t, sec, what: 'would ask to ' + d.action.kind + ' (' + d.action.reason + ': ' + d.action.detail + ')' });
  }
  if (flags.json) {
    out(JSON.stringify({ samples: samples.length, seconds: (((samples[samples.length - 1] as { t: number }).t - first.t) / 1000), size, events }, null, 2));
    return;
  }
  out(samples.length + ' samples over ' + Math.round(((samples[samples.length - 1] as { t: number }).t - first.t) / 1000) + ' s, size ' + (size ?? 'unknown') + ', policy ' + policy.minSize + '..' + policy.maxSize);
  if (events.length === 0) out('the policy would do nothing');
  for (const e of events) out('  +' + String(e.sec).padStart(7) + ' s  ' + e.what);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function cmdHook(event: string | undefined): Promise<void> {
  const paths = resolvePaths();
  const policy = resolvePolicy(loadConfig(paths).policy);
  const log = (line: string): void => void process.stderr.write(line + '\n');
  const text = process.stdin.isTTY ? '' : (await readStdin()).trim();
  const info = (text ? JSON.parse(text) : {}) as Partial<OpInfo>;
  if (event === 'checkpoint') {
    if (!info.opId || !info.direction || !info.from || !info.to) throw new UsageError('theseus hook checkpoint needs the resize as JSON on stdin');
    const r = await hookCheckpoint(paths, policy, { opId: info.opId, direction: info.direction, from: info.from, to: info.to, reason: info.reason ?? 'manual', urgent: info.urgent }, log);
    out(JSON.stringify({ theseus: 'hook', event, ran: r.ran, failed: r.failed, timedOut: r.runs.filter((x) => x.timedOut).length, veto: r.veto }));
  } else if (event === 'resume') {
    const size = sizeFromMemTotalKb(new Sampler().read().memTotalKb);
    const r = await hookResume(paths, policy, { resized: info.resized, size }, log, 'controller');
    out(JSON.stringify({ theseus: 'hook', event, ran: r.ran, failed: r.failed, timedOut: r.runs.filter((x) => x.timedOut).length, handled: r.handled }));
  } else if (event === 'abort') {
    const r = await hookAbort(paths, policy, log);
    out(JSON.stringify({ theseus: 'hook', event, ran: r.ran, failed: r.failed }));
  } else {
    throw new UsageError('theseus hook checkpoint|resume|abort');
  }
}

async function cmdAck(): Promise<void> {
  const reply = JSON.parse(await readStdin()) as ControllerReply;
  const paths = resolvePaths();
  mkdirSync(paths.runDir, { recursive: true });
  writeJsonAtomic(join(paths.runDir, 'ack.json'), reply);
}

// --- main ------------------------------------------------------------------------------------

export async function main(argv: string[]): Promise<void> {
  const dashes = argv.indexOf('--');
  const head = dashes >= 0 ? argv.slice(0, dashes) : argv;
  const tail = dashes >= 0 ? argv.slice(dashes + 1) : [];
  const { values, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      to: { type: 'string' },
      min: { type: 'string' },
      max: { type: 'string' },
      policy: { type: 'string' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
      'min-gb': { type: 'string' },
      'no-shrink': { type: 'boolean' },
      'no-retry': { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      env: { type: 'string', multiple: true },
      port: { type: 'string' },
      url: { type: 'string' },
      interval: { type: 'string' },
      seconds: { type: 'string' },
      out: { type: 'string' },
      cgroup: { type: 'string' },
      size: { type: 'string' },
      metrics: { type: 'boolean' },
      'no-systemd': { type: 'boolean' },
      remove: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const flags = values as Flags;
  const [command, ...rest] = positionals;
  if (flags.version) return out(VERSION);
  if (flags.help || !command || command === 'help') return out(HELP);
  for (const name of ['min', 'max'] as const) {
    if (flags[name] && !isSize(flags[name])) throw new UsageError('--' + name + ' must be small, default, large or xlarge');
  }
  const id = rest[0];
  const remote = isSandboxId(id);
  switch (command) {
    case 'status':
      return remote ? cmdStatusRemote(id, flags) : cmdStatusLocal(flags);
    case 'grow':
    case 'shrink':
      return remote ? cmdResizeRemote(command, id, flags) : cmdAskLocal(command, flags);
    case 'run':
      return remote ? cmdRunRemote(id, tail.length ? tail : rest.slice(1), flags) : cmdRunLocal(tail.length ? tail : rest, flags);
    case 'watch':
      return cmdWatch(rest.filter(isSandboxId), flags);
    case 'serve':
      return cmdServe(flags);
    case 'install':
      if (!remote) throw new UsageError('theseus install <sandbox id>');
      return cmdInstall(id, flags);
    case 'setup':
      return cmdSetup(flags);
    case 'agent':
      return cmdAgent(flags);
    case 'jobs':
      return cmdJobs(flags);
    case 'hold':
      return cmdHold(rest[0]);
    case 'release':
      return cmdRelease();
    case 'record':
      return cmdRecord(flags);
    case 'replay':
      return cmdReplay(rest[0], flags);
    case 'hook':
      return cmdHook(rest[0]);
    case 'ack':
      return cmdAck();
    default:
      throw new UsageError('unknown command "' + command + '". Try theseus --help');
  }
}

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  // "theseus record | head" closes the pipe early; that is fine.
  if (err.code === 'EPIPE') process.exit(0);
});

main(process.argv.slice(2)).catch((err: unknown) => {
  if (err instanceof UsageError || (err instanceof Error && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS'))) fail((err as Error).message, 2);
  if (err instanceof PolicyError) fail(err.message, 2);
  if (err instanceof BoatError) fail(err.message, 1);
  fail(err instanceof Error ? err.message : String(err), 1);
});
