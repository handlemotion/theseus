import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../boat.ts';
import { newEngineState, noteResize, step, type Decision, type EngineContext, type EngineState } from '../decide.ts';
import { resolvePolicy, type Policy, type PolicyInput } from '../policy.ts';
import { newId, signBody, type ControllerReply, type ResizeRequest } from '../protocol.ts';
import type { Sample } from '../signals.ts';
import { isSize, ladder, nextDown, nextUp, sizeFromMemTotalKb, sizeIndex, SIZES, SIZE_SPECS, smallestWithMemory, type Size } from '../sizes.ts';
import { readJson, writeJsonAtomic } from './file-store.ts';
import { cgroupPids, describeLeader, freezeGroup, listProcesses, pickGroup, type FrozenGroup } from './freeze.ts';
import { acceptJob, drainSpool, ensureJobDirs, listJobs, MAX_ATTEMPTS, saveJob, startJob, wasInterrupted, type Job, type JobDone } from './jobs.ts';
import { bootId, hookResume, readFrozen, readLastOp, readPending, thawAll, writeFrozen } from './ops.ts';
import { resolvePaths, type Paths } from './paths.ts';
import { Sampler } from './sampler.ts';

export const VERSION = '0.1.0';

/** /etc/theseus/config.json */
export interface AgentConfig {
  /** The boat id of this sandbox (bx_...). Needed when the agent pushes requests to a controller. */
  sandboxId?: string;
  notify?: {
    /** Where the controller listens, for example https://theseus.example.workers.dev/request */
    url?: string;
    /** Shared secret for signing requests. Keep the config file readable by root only. */
    secret?: string;
    /** A shell command that gets each request as JSON on stdin. For a host app with its own channel. */
    command?: string;
  };
  policy?: PolicyInput;
  /** Seconds between samples. Default 2. The agent samples faster by itself when memory is tight. */
  sampleSec?: number;
  /**
   * `cgroup`: watch one cgroup instead of the machine. `limitCgroup`: the cgroup whose memory
   * limit caps the workload (default user.slice, where boat puts everything a user runs; false
   * turns it off).
   */
  source?: { cgroup?: string; limitCgroup?: string | false };
}

export function loadConfig(paths: Paths): AgentConfig {
  return readJson<AgentConfig>(paths.configFile) ?? {};
}

export interface AgentOptions {
  paths?: Paths;
  config?: AgentConfig;
  log?: (line: string) => void;
  now?: () => number;
  fetch?: typeof fetch;
  sampler?: { read(now: number): Sample };
  /** Override the detected machine size (tests, cgroup mode). */
  size?: Size | null;
}

/** A request a person made inside the sandbox (`theseus grow`), waiting in the spool for the agent. */
export interface SpoolRequest {
  kind?: 'ask';
  direction: 'grow' | 'shrink';
  want?: string;
  reason?: string;
}

export interface AgentStatus {
  v: 1;
  at: number;
  version: string;
  sandboxId: string | null;
  size: Size | null;
  dryRun: boolean;
  minSize: Size;
  maxSize: Size;
  sample: Sample | null;
  view: Decision['view'] | null;
  lastAction: { at: number; kind: string; reason: string; detail: string } | null;
  /** The request that waits for an answer. A controller in pull mode reads it from here. */
  request: ResizeRequest | null;
  lastReply: (ControllerReply & { at: number }) | null;
  frozen: FrozenGroup[];
  holds: string[];
  jobs: { id: string; state: string; argv: string[] }[];
}

export class Agent {
  readonly paths: Paths;
  readonly config: AgentConfig;
  readonly policy: Policy;
  readonly engine: EngineState = newEngineState();
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly doFetch: typeof fetch;
  private readonly sampler: { read(now: number): Sample };
  private readonly fixedSize: Size | null | undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private pending: { req: ResizeRequest; sentAt: number } | null = null;
  private lastReply: (ControllerReply & { at: number }) | null = null;
  private lastAction: AgentStatus['lastAction'] = null;
  private ceilingUntil = 0;
  /** After the controller said no, pausing again would only stall the work for nothing. */
  private noFreezeUntil = 0;
  private lastSample: Sample | null = null;
  private lastView: Decision['view'] | null = null;
  private readonly running = new Set<string>();

  constructor(options: AgentOptions = {}) {
    this.paths = options.paths ?? resolvePaths();
    this.config = options.config ?? loadConfig(this.paths);
    this.policy = resolvePolicy(this.config.policy);
    const out = options.log ?? ((line: string) => console.log(line));
    this.log = (line) => out(redact(line));
    this.now = options.now ?? (() => Date.now());
    this.doFetch = options.fetch ?? globalThis.fetch;
    this.sampler = options.sampler ?? new Sampler({ cgroup: this.config.source?.cgroup, limitCgroup: this.config.source?.limitCgroup });
    this.fixedSize = options.size;
  }

  get sandboxId(): string | null {
    return this.config.sandboxId ?? process.env['BOAT_ID'] ?? null;
  }

  /** Things to do once, when the agent starts: after a resize this is where work picks up again. */
  async boot(): Promise<void> {
    mkdirSync(this.paths.runDir, { recursive: true });
    mkdirSync(this.paths.stateDir, { recursive: true });
    mkdirSync(join(this.paths.runDir, 'hold'), { recursive: true });
    if (process.getuid?.() === 0) chmodSync(join(this.paths.runDir, 'hold'), 0o1777);
    ensureJobDirs(this.paths);
    // Processes that an earlier agent paused must not stay paused because that agent died.
    if (readFrozen(this.paths).length > 0) thawAll(this.paths, this.log);

    const pending = readPending(this.paths);
    if (pending && pending.bootId !== bootId()) {
      const size = this.currentSize(this.sampler.read(this.now()));
      this.log('this is a new machine after a ' + pending.direction + ' (' + pending.from + ' -> ' + pending.to + '); running resume hooks');
      const r = await hookResume(this.paths, this.policy, { size }, this.log, 'boot');
      if (r.handled) this.log('resume hooks: ' + r.ran + ' ran, ' + r.failed + ' failed');
    }
    const last = readLastOp(this.paths);
    if (last && last.resized !== false) noteResize(this.engine, last.resumedAt, last.direction);
    this.recoverJobs();
    let limit = '';
    try {
      const l = this.sampler.read(this.now()).limit;
      if (l) limit = ' and the ' + l.cgroup + ' limit of ' + Math.round(l.maxKb / 1024) + ' MB' + (l.swap ? '' : ', no swap');
    } catch {
      // The first tick reports a sampler that cannot read.
    }
    this.log(
      'theseus agent ' + VERSION + ' watching ' + (this.config.source?.cgroup ?? 'the machine') + limit +
        ' (min ' + this.policy.minSize + ', max ' + this.policy.maxSize + (this.policy.dryRun ? ', dry run' : '') + ')',
    );
  }

  async start(): Promise<void> {
    await this.boot();
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      let fast = false;
      try {
        const d = await this.tick();
        fast = d.view.pressure || d.view.low || d.view.availablePct <= 2 * this.policy.grow.availablePct;
      } catch (err) {
        this.log('tick failed: ' + (err instanceof Error ? err.message : String(err)));
      }
      const sec = this.config.sampleSec ?? 2;
      this.timer = setTimeout(() => void loop(), fast ? Math.min(500, sec * 1000) : sec * 1000);
    };
    await loop();
  }

  /** Stop the loop and let paused processes run again. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    thawAll(this.paths, this.log);
  }

  private currentSize(sample: Sample): Size | null {
    if (this.fixedSize !== undefined) return this.fixedSize;
    return this.config.source?.cgroup ? null : sizeFromMemTotalKb(sample.memTotalKb);
  }

  private holds(): string[] {
    try {
      const dir = join(this.paths.runDir, 'hold');
      const now = this.now();
      return readdirSync(dir).filter((name) => {
        const hold = readJson<{ until?: number }>(join(dir, name));
        if (hold?.until && hold.until < now) {
          rmSync(join(dir, name), { force: true });
          return false;
        }
        return true;
      });
    } catch {
      return [];
    }
  }

  /** Take one sample and act on it. */
  async tick(): Promise<Decision> {
    const now = this.now();
    const sample = this.sampler.read(now);
    const size = this.currentSize(sample);
    const rungs = ladder(this.policy.minSize, this.policy.maxSize);
    const atCeiling = now < this.ceilingUntil;
    const holds = this.holds();
    const ctx: EngineContext = {
      current: size,
      canGrow: !atCeiling && (size ? nextUp(size, rungs) !== null : true),
      smaller: size ? nextDown(size, rungs) : null,
      shrinkInhibited: holds.length > 0 || this.running.size > 0 || this.foregroundJobs() > 0,
    };
    const decision = step(this.engine, sample, this.policy, ctx);
    this.lastSample = sample;
    this.lastView = decision.view;

    this.readAck();
    this.thawIfOverdue(now);
    if (decision.freeze && now >= this.noFreezeUntil) this.freezeHeaviest(decision);

    if (decision.action.kind !== 'none') {
      const a = decision.action;
      this.lastAction = { at: now, kind: a.kind, reason: a.reason, detail: a.detail };
      if (this.policy.dryRun) {
        this.log('dry run: would ask to ' + a.kind + ' (' + a.reason + ': ' + a.detail + ')');
      } else {
        this.log('asking to ' + a.kind + ' (' + a.reason + ': ' + a.detail + ')');
        await this.send({
          v: 1,
          id: newId('req'),
          sandboxId: this.sandboxId ?? 'unknown',
          direction: a.kind,
          reason: a.reason,
          detail: a.detail,
          urgent: a.kind === 'grow' ? a.urgent : false,
          at: now,
          frozen: readFrozen(this.paths).length > 0,
          evidence: { ...decision.view, size },
        });
      }
    }
    await this.drainSpool(now, size);
    this.startQueuedJobs(sample, size);
    if (this.pending && now - this.pending.sentAt > 120_000) this.pending = null;
    this.writeStatus(now, size, holds);
    return decision;
  }

  // --- freezing -------------------------------------------------------------------------------

  private freezeHeaviest(decision: Decision): void {
    if (readFrozen(this.paths).length > 0) return;
    const cg = this.config.source?.cgroup;
    const group = pickGroup(listProcesses(), {
      protect: this.policy.freeze.protect,
      selfPid: process.pid,
      usedKb: decision.view.usedKb,
      minSharePct: this.policy.freeze.minSharePct,
      only: cg ? cgroupPids(cg) : null,
    });
    if (!group) {
      this.log('memory is critical but no process group is both safe and worth pausing');
      return;
    }
    const leader = describeLeader(group.pgid);
    if (!freezeGroup(group.pgid, cg ? group.pids : null)) {
      this.log('could not pause process group ' + group.pgid);
      return;
    }
    writeFrozen(this.paths, [{ ...group, at: this.now(), pidsOnly: !!cg, ...leader }]);
    this.log(
      'paused process group ' + group.pgid + ' (' + group.comms.join(', ') + ', ' + Math.round(group.rssKb / 1024) + ' MB) with ' +
        decision.view.availablePct + '% of RAM left; it runs again in at most ' + this.policy.freeze.maxSec + ' s',
    );
  }

  private thawIfOverdue(now: number): void {
    const frozen = readFrozen(this.paths);
    const first = frozen[0];
    if (!first) return;
    if (now - first.at >= this.policy.freeze.maxSec * 1000) {
      this.log('no resize after ' + this.policy.freeze.maxSec + ' s; letting the paused processes run again');
      thawAll(this.paths, this.log);
      this.noFreezeUntil = now + 5 * 60_000;
    }
  }

  // --- talking to the controller --------------------------------------------------------------

  private async send(req: ResizeRequest): Promise<void> {
    this.pending = { req, sentAt: this.now() };
    const notify = this.config.notify ?? {};
    const body = JSON.stringify(req);
    if (notify.command) {
      try {
        const child = spawn('sh', ['-c', notify.command], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
        child.on('error', () => undefined);
        child.stdin.end(body);
        child.unref();
      } catch (err) {
        this.log('notify command failed: ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    if (notify.url) {
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (notify.secret) Object.assign(headers, await signBody(notify.secret, body, this.now()));
        const res = await this.doFetch(notify.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
        const reply = (await res.json().catch(() => null)) as ControllerReply | null;
        if (reply && typeof reply.action === 'string') this.handleReply(reply);
        else this.log('the controller answered ' + res.status + ' without a decision');
      } catch (err) {
        this.log('could not reach the controller (' + (err instanceof Error ? err.message : String(err)) + '); it can still read the request from status.json');
      }
    }
  }

  /** Act on the controller's answer. Also called for an answer that arrived through `theseus ack`. */
  handleReply(reply: ControllerReply): void {
    const now = this.now();
    this.lastReply = { ...reply, at: now };
    if (reply.action === 'resizing') {
      this.log('the controller is resizing ' + (reply.from ?? '?') + ' -> ' + (reply.to ?? '?') + '; this machine will stop shortly');
      this.engine.quietUntil = now + 10 * 60_000;
      return;
    }
    this.pending = null;
    const waitSec = reply.retryAfterSec ?? 300;
    this.engine.quietUntil = now + waitSec * 1000;
    if (reply.action === 'dry_run') this.log('controller dry run: ' + (reply.message ?? 'no change'));
    else this.log('the controller said no: ' + (reply.reason ?? 'refused') + (reply.message ? ' (' + reply.message + ')' : '') + '; asking again in ' + waitSec + ' s at the earliest');
    if (reply.reason === 'at_max' || reply.reason === 'size_unavailable' || reply.reason === 'above_max') this.ceilingUntil = now + waitSec * 1000;
    // No bigger machine is coming, so pausing gains nothing: let the processes run.
    this.noFreezeUntil = now + waitSec * 1000;
    if (readFrozen(this.paths).length > 0) thawAll(this.paths, this.log);
  }

  private readAck(): void {
    const file = join(this.paths.runDir, 'ack.json');
    const reply = readJson<ControllerReply>(file);
    if (!reply) return;
    rmSync(file, { force: true });
    if (typeof reply.action === 'string') this.handleReply(reply);
  }

  /** Requests and jobs that people in the sandbox dropped in the spool. */
  private async drainSpool(now: number, size: Size | null): Promise<void> {
    // A short command can register and end within one tick. Take registrations first, so the
    // note that it ended finds the job it is about.
    const isJob = (e: { value: unknown }): boolean => (e.value as { kind?: unknown } | null)?.kind === 'job';
    const entries = drainSpool(this.paths);
    for (const entry of [...entries.filter(isJob), ...entries.filter((e) => !isJob(e))]) {
      const value = entry.value as Record<string, unknown> | null;
      if (!value || typeof value !== 'object') continue;
      if (value['kind'] === 'job') {
        const job = acceptJob(this.paths, entry);
        if (job) this.log('job ' + job.id + ' ' + (job.state === 'running' ? 'registered' : 'queued') + ': ' + job.argv.join(' ').slice(0, 200));
        continue;
      }
      if (value['kind'] === 'job-done') {
        const done = value as unknown as JobDone;
        const job = listJobs(this.paths).find((j) => j.id === done.id);
        // Only whoever started a job may say that it ended.
        if (job && job.uid === entry.uid && job.state === 'running' && typeof done.exitCode === 'number') {
          job.state = done.exitCode === 0 ? 'done' : 'failed';
          job.exitCode = done.exitCode;
          job.finishedAt = now;
          job.pid = null;
          saveJob(this.paths, job);
        }
        continue;
      }
      const direction = value['direction'];
      if (direction !== 'grow' && direction !== 'shrink') continue;
      const ask: SpoolRequest = { direction, want: typeof value['want'] === 'string' ? value['want'] : undefined, reason: typeof value['reason'] === 'string' ? value['reason'].slice(0, 100) : 'manual' };
      if (this.policy.dryRun) {
        this.log('dry run: would pass on a manual ' + ask.direction + ' request');
        this.lastReply = { ok: true, action: 'dry_run', sandboxId: this.sandboxId ?? 'unknown', message: 'the agent is in dry-run mode; it would have passed this ' + ask.direction + ' request to the controller', at: now };
        continue;
      }
      this.log('passing on a manual ' + ask.direction + ' request');
      await this.send({
        v: 1,
        id: newId('req'),
        sandboxId: this.sandboxId ?? 'unknown',
        direction: ask.direction,
        reason: ask.reason ?? 'manual',
        want: isSize(ask.want) ? ask.want : undefined,
        at: now,
        evidence: { size },
      });
    }
  }

  // --- jobs -----------------------------------------------------------------------------------

  private recoverJobs(): void {
    for (const job of listJobs(this.paths)) {
      if (!wasInterrupted(job)) continue;
      if (job.retry && job.attempts < MAX_ATTEMPTS) {
        this.log('job ' + job.id + ' (' + job.argv.join(' ') + ') was cut short; it will run again');
        job.state = 'queued';
      } else {
        job.state = 'failed';
        job.exitCode = null;
        job.finishedAt = this.now();
      }
      job.pid = null;
      saveJob(this.paths, job);
    }
  }

  private startQueuedJobs(sample: Sample, size: Size | null): void {
    for (const job of listJobs(this.paths)) {
      if (job.state !== 'queued' || this.running.has(job.id)) continue;
      const haveGB = sample.memTotalKb / (1024 * 1024);
      if (job.minMemoryGB && haveGB < job.minMemoryGB * 0.9) {
        // Still too small. Ask once per quiet period; the controller may say no.
        const want = smallestWithMemory(job.minMemoryGB, SIZES);
        if (want && size && sizeIndex(want) > sizeIndex(size) && this.now() >= this.engine.quietUntil && !this.policy.dryRun) {
          if (!job.originalSize) {
            job.originalSize = size;
            saveJob(this.paths, job);
          }
          this.engine.quietUntil = this.now() + 30_000;
          this.log('job ' + job.id + ' needs ' + job.minMemoryGB + ' GB (' + SIZE_SPECS[want].memoryGB + ' GB on ' + want + '); asking to grow');
          void this.send({ v: 1, id: newId('req'), sandboxId: this.sandboxId ?? 'unknown', direction: 'grow', reason: 'run', want, detail: job.argv.join(' ').slice(0, 200), at: this.now() });
        }
        continue;
      }
      this.running.add(job.id);
      this.log('starting job ' + job.id + ': ' + job.argv.join(' '));
      startJob(this.paths, job, (done) => this.jobEnded(done));
    }
  }

  /** Jobs that run in somebody's shell, not as children of the agent. They block shrinking just the same. */
  private foregroundJobs(): number {
    let alive = 0;
    for (const job of listJobs(this.paths)) {
      if (job.state !== 'running' || this.running.has(job.id)) continue;
      if (!wasInterrupted(job)) {
        alive += 1;
      } else if (job.bootId === bootId()) {
        // Its process is gone on this same machine and nobody said how it ended (the shell was
        // killed, say). That is not a resize, so it is not started again.
        job.state = 'failed';
        job.exitCode = null;
        job.finishedAt = this.now();
        job.pid = null;
        saveJob(this.paths, job);
      }
    }
    return alive;
  }

  private jobEnded(job: Job): void {
    this.running.delete(job.id);
    this.log('job ' + job.id + ' ended with exit code ' + job.exitCode);
    if (job.shrinkAfter && isSize(job.originalSize) && this.running.size === 0 && !this.policy.dryRun) {
      void this.send({ v: 1, id: newId('req'), sandboxId: this.sandboxId ?? 'unknown', direction: 'shrink', reason: 'run finished', want: job.originalSize, at: this.now() });
    }
  }

  // --- status ---------------------------------------------------------------------------------

  status(now: number = this.now(), size: Size | null = this.lastSample ? this.currentSize(this.lastSample) : null, holds: string[] = this.holds()): AgentStatus {
    return {
      v: 1,
      at: now,
      version: VERSION,
      sandboxId: this.sandboxId,
      size,
      dryRun: this.policy.dryRun,
      minSize: this.policy.minSize,
      maxSize: this.policy.maxSize,
      sample: this.lastSample,
      view: this.lastView,
      lastAction: this.lastAction,
      request: this.pending?.req ?? null,
      lastReply: this.lastReply,
      frozen: readFrozen(this.paths),
      holds,
      jobs: listJobs(this.paths).filter((job) => job.state === 'queued' || job.state === 'running').map((job) => ({ id: job.id, state: job.state, argv: job.argv })),
    };
  }

  private writeStatus(now: number, size: Size | null, holds: string[]): void {
    try {
      writeJsonAtomic(join(this.paths.runDir, 'status.json'), this.status(now, size, holds));
    } catch (err) {
      this.log('could not write status.json: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
}
