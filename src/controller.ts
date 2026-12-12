import { BoatError, redact, type BoatApi, type Sandbox } from './boat.ts';
import { decideFromMetrics, type EngineContext } from './decide.ts';
import { limitsView, planResize, type Direction, type HistoryEntry, type LimitsView } from './plan.ts';
import { resolvePolicy, type Policy, type PolicyInput } from './policy.ts';
import { isResizeRequest, newId, type ControllerReply, type ResizeRequest } from './protocol.ts';
import { isSize, ladder, nextDown, nextUp, SIZES, SIZE_SPECS, smallestWithMemory, type Size } from './sizes.ts';
import { MemoryStore, type StateStore } from './store.ts';

export type Phase = 'checkpoint' | 'stop' | 'wait_stopped' | 'resume' | 'wait_ready' | 'after' | 'done' | 'failed';
export type Outcome = 'resized' | 'fell_back' | 'aborted' | 'stranded';

/**
 * One resize, as a small state machine. It is saved before every step, so any process that holds
 * the store can carry it on: a CLI, a server, a Worker cron tick.
 */
export interface ResizeOp {
  id: string;
  sandboxId: string;
  from: Size;
  to: Size;
  direction: Direction;
  reason: string;
  detail?: string;
  urgent: boolean;
  requestId?: string;
  phase: Phase;
  outcome?: Outcome;
  startedAt: number;
  phaseSince: number;
  /** Do nothing before this time (boat asked us to wait). */
  notBefore?: number;
  stopId?: string;
  /** The sandbox was already stopped when the resize began, so there is nothing to checkpoint or stop. */
  wasStopped?: boolean;
  /** The new size was refused; the sandbox is being resumed on the size it had. */
  fellBack?: boolean;
  /** boat handed back the machine the sandbox was on: its processes were paused for the stop, not ended. */
  sameMachine?: boolean;
  resumeAttempts: number;
  firstResumeAt?: number;
  /** The sandbox is stopped and theseus has not managed to bring it back yet. Somebody should look. */
  stranded?: boolean;
  error?: string;
  notes: string[];
  timings: { checkpointMs?: number; stopMs?: number; resumeMs?: number; totalMs?: number };
  stopRequestedAt?: number;
  stoppedAt?: number;
}

export interface SandboxRecord {
  v: 1;
  sandboxId: string;
  op: ResizeOp | null;
  lastOp: ResizeOp | null;
  history: HistoryEntry[];
  holdUntil: number | null;
  /** Ids of the last requests handled, so a repeated request is not run twice. */
  handled: string[];
}

export interface HookContext {
  sandboxId: string;
  opId: string;
  direction: Direction;
  from: Size;
  to: Size;
  reason: string;
  urgent: boolean;
}

/** Hooks for a host app that is the controller. All are optional and may be async. */
export interface ControllerHooks {
  /**
   * Runs before the stop. Save whatever the new machine needs to carry on. Return { veto: true }
   * to cancel; a veto is ignored when the resize is urgent, because the machine is going down anyway.
   */
  beforeStop?(ctx: HookContext): unknown;
  /**
   * Runs when the sandbox is ready again. `resized` is false when it came back on its old size.
   * `sameMachine` is true when boat handed the old machine back: every process is still there,
   * so there is nothing to start again, only what beforeStop did to undo.
   */
  afterResume?(ctx: HookContext & { resized: boolean; sameMachine: boolean }): unknown;
  /** Runs when a resize is cancelled while the sandbox still runs. Undo what beforeStop did. */
  onAbort?(ctx: HookContext & { why: string }): unknown;
  /** Return false to refuse a shrink, for example while a task is running. */
  canShrink?(ctx: { sandboxId: string; from: Size; to: Size }): boolean | Promise<boolean>;
}

export interface ControllerEvent {
  type: 'requested' | 'refused' | 'dry_run' | 'phase' | 'note' | 'done' | 'fell_back' | 'aborted' | 'stranded';
  sandboxId: string;
  at: number;
  opId?: string;
  from?: Size;
  to?: Size;
  phase?: Phase;
  message: string;
}

export interface ControllerOptions {
  boat: BoatApi;
  /** Defaults to memory, which forgets a resize in progress when the process dies. Use a real store. */
  store?: StateStore;
  /** One policy for every sandbox, or a function that returns the policy of one sandbox. */
  policy?: PolicyInput | ((sandboxId: string) => PolicyInput | Promise<PolicyInput>);
  hooks?: ControllerHooks;
  /** Every decision and step, for your own logs. theseus sends nothing anywhere by itself. */
  onEvent?: (event: ControllerEvent) => void;
  /** Run the hook scripts inside the sandbox over the boat command API. Default true. */
  inBoxHooks?: boolean;
  /** How the theseus CLI is called inside the sandbox. Default "theseus". */
  inBoxCommand?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestInput {
  sandboxId: string;
  direction: Direction;
  reason?: string;
  detail?: string;
  urgent?: boolean;
  want?: Size;
  force?: boolean;
  id?: string;
  dryRun?: boolean;
}

export interface Status {
  sandbox: { id: string; state: string; type: Size | null; memoryGB: number | null };
  policy: Policy;
  /** The sizes this sandbox may move between: policy limits and what the plan allows. */
  rungs: Size[];
  limits: LimitsView | null;
  op: ResizeOp | null;
  lastOp: ResizeOp | null;
  history: HistoryEntry[];
  resizesLast24h: number;
  holdUntil: number | null;
}

export interface RunOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  /** Grow first when the sandbox has less RAM than this. */
  minMemoryGB?: number;
  /** Go back to the starting size when the command ends. Default true. */
  shrinkAfter?: boolean;
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  pollMs?: number;
}

export interface RunResult {
  exitCode: number | null;
  oomKilled: boolean;
  grewTo: Size | null;
  shrunkTo: Size | null;
  dryRun?: boolean;
  notes: string[];
}

export class ResizeRefused extends Error {
  readonly reply: ControllerReply;
  constructor(reply: ControllerReply) {
    super('resize refused: ' + (reply.reason ?? '') + (reply.message ? ' (' + reply.message + ')' : ''));
    this.name = 'ResizeRefused';
    this.reply = reply;
  }
}

const READY = ['ready', 'idle', 'running'];
/** The API reports a stopped sandbox as "archived"; the CLI and the docs also say "stopped". */
const STOPPED = ['archived', 'stopped'];
const NO_AGENT = '__theseus_not_installed__';
const ACTIVE_KEY = 'active';

function isTerminal(op: ResizeOp | null): boolean {
  return !op || op.phase === 'done' || op.phase === 'failed';
}

function errText(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

export class Controller {
  private readonly boat: BoatApi;
  private readonly store: StateStore;
  private readonly opts: ControllerOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: ControllerOptions) {
    this.opts = options;
    this.boat = options.boat;
    this.store = options.store ?? new MemoryStore();
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // --- public API -----------------------------------------------------------------------------

  /** Plan a resize and, when it is allowed, start it. Returns at once; call advance() or settle() to carry it out. */
  request(input: RequestInput | ResizeRequest): Promise<ControllerReply> {
    return this.locked(input.sandboxId, () => this.doRequest(input));
  }

  /** Move a resize in progress one step forward. Safe to call at any time and from anywhere. */
  advance(sandboxId: string): Promise<{ op: ResizeOp | null; waitMs: number }> {
    return this.locked(sandboxId, () => this.doAdvance(sandboxId));
  }

  /** Call advance() until the resize in progress ends. Returns the finished resize, or null when there was none. */
  async settle(sandboxId: string, opts: { maxWaitMs?: number; timeoutMs?: number } = {}): Promise<ResizeOp | null> {
    const deadline = this.now() + (opts.timeoutMs ?? 30 * 60_000);
    for (;;) {
      const { op, waitMs } = await this.advance(sandboxId);
      if (isTerminal(op)) return op ?? (await this.load(sandboxId)).lastOp;
      if (this.now() > deadline) return op;
      if (waitMs > 0) await this.sleep(Math.min(waitMs, opts.maxWaitMs ?? 5000));
    }
  }

  /** Advance every resize in progress. This is what a cron tick calls. */
  async advanceAll(): Promise<ResizeOp[]> {
    const out: ResizeOp[] = [];
    for (const id of await this.activeIds()) {
      const { op } = await this.advance(id);
      if (op) out.push(op);
    }
    return out;
  }

  /**
   * Carry every resize in progress as far as it will go in `budgetMs`. For a cron tick or an
   * alarm that has limited time: whatever is not finished is picked up by the next call.
   */
  async settleAll(budgetMs = 25_000): Promise<ResizeOp[]> {
    const ids = await this.activeIds();
    const done = await Promise.all(ids.map((id) => this.settle(id, { timeoutMs: budgetMs }).catch(() => null)));
    return done.filter((op): op is ResizeOp => op !== null);
  }

  async grow(sandboxId: string, opts: Omit<RequestInput, 'sandboxId' | 'direction'> & { wait?: boolean } = {}): Promise<{ reply: ControllerReply; op: ResizeOp | null }> {
    return this.resizeNow({ force: true, reason: 'manual', ...opts, sandboxId, direction: 'grow' }, opts.wait !== false);
  }

  async shrink(sandboxId: string, opts: Omit<RequestInput, 'sandboxId' | 'direction'> & { wait?: boolean } = {}): Promise<{ reply: ControllerReply; op: ResizeOp | null }> {
    return this.resizeNow({ force: true, reason: 'manual', ...opts, sandboxId, direction: 'shrink' }, opts.wait !== false);
  }

  /** Block shrinking until the given time (Unix ms). */
  async hold(sandboxId: string, untilMs: number): Promise<void> {
    await this.locked(sandboxId, async () => {
      const rec = await this.load(sandboxId);
      rec.holdUntil = untilMs;
      await this.save(rec);
    });
  }

  async release(sandboxId: string): Promise<void> {
    await this.locked(sandboxId, async () => {
      const rec = await this.load(sandboxId);
      rec.holdUntil = null;
      await this.save(rec);
    });
  }

  async status(sandboxId: string): Promise<Status> {
    const [rec, sandbox, policy, limits] = await Promise.all([this.load(sandboxId), this.boat.getSandbox(sandboxId), this.policyFor(sandboxId), this.readLimits()]);
    const available = limits?.machineTypes ? limits.machineTypes.filter((t) => t.available).map((t) => t.type) : null;
    const now = this.now();
    return {
      sandbox: { id: sandbox.id, state: sandbox.state, type: this.sizeOf(sandbox), memoryGB: sandbox.memoryGB ?? null },
      policy,
      rungs: ladder(policy.minSize, policy.maxSize, available),
      limits,
      op: rec.op,
      lastOp: rec.lastOp,
      history: rec.history.slice(-10),
      resizesLast24h: rec.history.filter((h) => now - h.at < 24 * 3600_000).length,
      holdUntil: rec.holdUntil && rec.holdUntil > now ? rec.holdUntil : null,
    };
  }

  /**
   * Pull mode: read what the agent in the sandbox wrote, act on a pending request, and move a
   * resize in progress forward. Needs no inbound network; the controller calls boat, never the box.
   */
  async poll(sandboxId: string): Promise<{ agent: Record<string, unknown> | null; reply: ControllerReply | null; op: ResizeOp | null }> {
    const before = await this.load(sandboxId);
    if (before.op) {
      const { op } = await this.advance(sandboxId);
      return { agent: null, reply: null, op };
    }
    let agent: Record<string, unknown> | null = null;
    try {
      const r = await this.boat.exec(sandboxId, { command: 'cat /run/theseus/status.json 2>/dev/null || true', timeoutSeconds: 10 });
      agent = r.stdout.trim() ? (JSON.parse(r.stdout) as Record<string, unknown>) : null;
    } catch (err) {
      if (err instanceof BoatError && !err.retryable && err.code !== 'sandbox_not_ready' && err.code !== 'machine_not_running') throw err;
      return { agent: null, reply: null, op: null };
    }
    const pending = agent?.['request'];
    if (!isResizeRequest(pending) || before.handled.includes(pending.id)) return { agent, reply: null, op: null };
    const reply = await this.request({ ...pending, sandboxId });
    if (reply.action !== 'resizing') await this.tellAgent(sandboxId, reply);
    const { op } = reply.action === 'resizing' ? await this.advance(sandboxId) : { op: null };
    return { agent, reply, op };
  }

  /**
   * Agentless mode: decide from boat's own 30-second metrics. Coarse, but it needs nothing in the
   * sandbox. Returns the reply when it asked for a resize, null when there was nothing to do.
   */
  async observe(sandboxId: string): Promise<ControllerReply | null> {
    const rec = await this.load(sandboxId);
    if (rec.op) return null;
    const [sandbox, policy] = await Promise.all([this.boat.getSandbox(sandboxId), this.policyFor(sandboxId)]);
    const current = this.sizeOf(sandbox);
    if (!current || !READY.includes(sandbox.state)) return null;
    const rungs = ladder(policy.minSize, policy.maxSize);
    const now = this.now();
    const ctx: EngineContext = { current, canGrow: nextUp(current, rungs) !== null, smaller: nextDown(current, rungs), shrinkInhibited: !!rec.holdUntil && rec.holdUntil > now };
    const metrics = await this.boat.metrics(sandboxId, '1h');
    const action = decideFromMetrics(metrics.series ?? [], policy, ctx, now);
    if (action.kind === 'none') return null;
    return this.request({ sandboxId, direction: action.kind, reason: action.reason, detail: action.detail });
  }

  /** Run a command in the sandbox with at least `minMemoryGB` of RAM: grow first, run, shrink back. */
  async run(sandboxId: string, options: RunOptions): Promise<RunResult> {
    const notes: string[] = [];
    const sandbox = await this.boat.getSandbox(sandboxId);
    const original = this.sizeOf(sandbox);
    if (!original) throw new Error('cannot tell the size of ' + sandboxId);
    let grewTo: Size | null = null;
    if (options.minMemoryGB && SIZE_SPECS[original].memoryGB < options.minMemoryGB) {
      const want = smallestWithMemory(options.minMemoryGB, SIZES);
      if (!want) throw new Error('no boat size has ' + options.minMemoryGB + ' GB of RAM');
      const { reply, op } = await this.grow(sandboxId, { want, reason: 'run', detail: 'needs ' + options.minMemoryGB + ' GB' });
      if (reply.action === 'dry_run') return { exitCode: null, oomKilled: false, grewTo: null, shrunkTo: null, dryRun: true, notes: ['would grow to ' + reply.to + ', run the command, and shrink back to ' + original] };
      if (!reply.ok || op?.outcome !== 'resized') throw new ResizeRefused(reply.ok ? { ...reply, ok: false, action: 'failed', message: op?.error ?? 'the sandbox came back on ' + original } : reply);
      grewTo = op.to;
    }
    // Keep idle-shrink away while the command runs; it may be quiet for a long time and still need the RAM.
    await this.hold(sandboxId, this.now() + 24 * 3600_000);
    let exitCode: number | null = null;
    let oomKilled = false;
    try {
      const { processId } = await this.boat.execDetached(sandboxId, { command: options.command, cwd: options.cwd, env: options.env, user: options.user });
      let stdoutOffset = 0;
      let stderrOffset = 0;
      for (;;) {
        const st = await this.boat.commandStatus(sandboxId, processId, { stdoutOffset, stderrOffset });
        if (st.stdout) options.onOutput?.('stdout', st.stdout);
        if (st.stderr) options.onOutput?.('stderr', st.stderr);
        stdoutOffset = st.stdoutNextOffset ?? stdoutOffset + st.stdout.length;
        stderrOffset = st.stderrNextOffset ?? stderrOffset + st.stderr.length;
        if (!st.running) {
          exitCode = st.exitCode;
          oomKilled = st.oomKilled === true;
          if (st.status === 'lost') notes.push('boat lost track of the command; the exit code is a best guess');
          break;
        }
        await this.sleep(options.pollMs ?? 2000);
      }
    } finally {
      await this.release(sandboxId);
    }
    let shrunkTo: Size | null = null;
    if (grewTo && options.shrinkAfter !== false) {
      try {
        const { reply, op } = await this.shrink(sandboxId, { want: original, reason: 'run finished' });
        if (op?.outcome === 'resized') shrunkTo = op.to;
        else notes.push('did not shrink back: ' + (op?.error ?? reply.message ?? reply.reason ?? 'unknown'));
      } catch (err) {
        notes.push('did not shrink back: ' + errText(err));
      }
    }
    return { exitCode, oomKilled, grewTo, shrunkTo, notes };
  }

  // --- request --------------------------------------------------------------------------------

  private async resizeNow(input: RequestInput, wait: boolean): Promise<{ reply: ControllerReply; op: ResizeOp | null }> {
    const reply = await this.request(input);
    if (reply.action !== 'resizing' || !wait) return { reply, op: null };
    const op = await this.settle(input.sandboxId);
    return { reply, op };
  }

  private async doRequest(input: RequestInput | ResizeRequest): Promise<ControllerReply> {
    const sandboxId = input.sandboxId;
    const rec = await this.load(sandboxId);
    const requestId = input.id;
    if (rec.op && !isTerminal(rec.op)) {
      return { ok: true, action: 'resizing', sandboxId, from: rec.op.from, to: rec.op.to, opId: rec.op.id, message: 'a resize is already in progress' };
    }
    if (requestId && rec.handled.includes(requestId)) {
      return { ok: false, action: 'refused', sandboxId, reason: 'already', message: 'request ' + requestId + ' was already handled', retryAfterSec: 60 };
    }
    const refuse = async (reply: Omit<ControllerReply, 'ok' | 'action' | 'sandboxId'>): Promise<ControllerReply> => {
      this.remember(rec, requestId);
      await this.save(rec);
      this.emit({ type: 'refused', sandboxId, message: input.direction + ' refused: ' + reply.reason + (reply.message ? ' (' + reply.message + ')' : ''), from: reply.from });
      return { ok: false, action: 'refused', sandboxId, ...reply };
    };

    const policy = await this.policyFor(sandboxId);
    const sandbox = await this.boat.getSandbox(sandboxId);
    const current = this.sizeOf(sandbox);
    if (!current) return refuse({ reason: 'not_running', message: 'boat did not report the size of the sandbox' });
    const wasStopped = STOPPED.includes(sandbox.state);
    if (!wasStopped && !READY.includes(sandbox.state)) {
      return refuse({ reason: 'not_running', message: 'the sandbox is ' + sandbox.state, retryAfterSec: 30, from: current });
    }
    const want = 'want' in input && isSize(input.want) ? input.want : null;
    const now = this.now();
    const limits = await this.readLimits();
    const plan = planResize({
      current,
      direction: input.direction,
      want,
      policy,
      limits,
      history: rec.history,
      now,
      force: input.force === true,
      urgent: input.urgent === true,
      holdUntil: rec.holdUntil,
    });
    if (!plan.ok) return refuse({ reason: plan.reason, message: plan.message, retryAfterSec: plan.retryAfterSec, from: current });
    if (input.direction === 'shrink' && this.opts.hooks?.canShrink) {
      const allowed = await this.opts.hooks.canShrink({ sandboxId, from: current, to: plan.to });
      if (!allowed) return refuse({ reason: 'hold', message: 'the host app said not now', retryAfterSec: 300, from: current });
    }
    const reason = input.reason ?? 'manual';
    if (policy.dryRun || ('dryRun' in input && input.dryRun === true)) {
      this.remember(rec, requestId);
      await this.save(rec);
      const message = 'dry run: would ' + input.direction + ' ' + sandboxId + ' from ' + current + ' to ' + plan.to + ' (' + reason + ')';
      this.emit({ type: 'dry_run', sandboxId, from: current, to: plan.to, message });
      return { ok: true, action: 'dry_run', sandboxId, from: current, to: plan.to, reason, message };
    }
    const op: ResizeOp = {
      id: newId('op'),
      sandboxId,
      from: current,
      to: plan.to,
      direction: input.direction,
      reason,
      detail: input.detail,
      urgent: input.urgent === true,
      requestId,
      phase: wasStopped ? 'resume' : 'checkpoint',
      startedAt: now,
      phaseSince: now,
      wasStopped: wasStopped || undefined,
      resumeAttempts: 0,
      notes: [...plan.notes],
      timings: {},
    };
    rec.op = op;
    this.remember(rec, requestId);
    await this.save(rec);
    await this.setActive(sandboxId, true);
    this.emit({ type: 'requested', sandboxId, opId: op.id, from: op.from, to: op.to, message: input.direction + ' ' + op.from + ' -> ' + op.to + ' (' + reason + (input.detail ? ': ' + input.detail : '') + ')' });
    return { ok: true, action: 'resizing', sandboxId, from: op.from, to: op.to, reason, opId: op.id };
  }

  // --- the resize state machine ---------------------------------------------------------------

  private async doAdvance(sandboxId: string): Promise<{ op: ResizeOp | null; waitMs: number }> {
    const rec = await this.load(sandboxId);
    const op = rec.op;
    if (!op) return { op: null, waitMs: 0 };
    const now = this.now();
    if (op.notBefore && now < op.notBefore) return { op, waitMs: op.notBefore - now };
    op.notBefore = undefined;
    const policy = await this.policyFor(sandboxId);
    const ctx: HookContext = { sandboxId, opId: op.id, direction: op.direction, from: op.from, to: op.to, reason: op.reason, urgent: op.urgent };

    switch (op.phase) {
      case 'checkpoint': {
        const t0 = this.now();
        let veto: string | null = null;
        try {
          const r = (await this.opts.hooks?.beforeStop?.(ctx)) as { veto?: boolean; reason?: string } | undefined;
          if (r?.veto) veto = r.reason ?? 'the host app';
        } catch (err) {
          op.notes.push('beforeStop hook failed: ' + errText(err));
          if (!op.urgent) veto = 'the beforeStop hook failed';
        }
        if (!veto) {
          const box = await this.boxHook(op, 'checkpoint', policy);
          if (box.veto) veto = 'a checkpoint hook in the sandbox';
        }
        op.timings.checkpointMs = this.now() - t0;
        if (veto && !op.urgent) return this.abort(rec, op, 'vetoed by ' + veto, 'vetoed');
        if (veto) op.notes.push('ignored a veto from ' + veto + ' because the resize is urgent');
        return this.to(rec, op, 'stop', 0);
      }

      case 'stop': {
        try {
          const r = await this.boat.stop(sandboxId, { exact: policy.exactStop });
          op.stopId = r.operation?.id;
          op.stopRequestedAt = this.now();
          return this.to(rec, op, 'wait_stopped', 1000);
        } catch (err) {
          if (err instanceof BoatError && err.retryable) return this.retryLater(rec, op, err, 5);
          return this.abort(rec, op, 'boat refused the stop: ' + errText(err));
        }
      }

      case 'wait_stopped': {
        let sandbox: Sandbox;
        try {
          sandbox = await this.boat.getSandbox(sandboxId);
        } catch (err) {
          if (err instanceof BoatError && err.retryable) return { op, waitMs: 3000 };
          throw err;
        }
        if (STOPPED.includes(sandbox.state)) {
          op.stoppedAt = this.now();
          op.timings.stopMs = op.stoppedAt - (op.stopRequestedAt ?? op.phaseSince);
          return this.to(rec, op, 'resume', 0);
        }
        const stop = sandbox.stop;
        if (stop && (stop.status === 'failed' || stop.status === 'superseded') && (!op.stopId || stop.id === op.stopId)) {
          // boat could not save the disk (or someone resumed). The sandbox keeps running on its old size.
          return this.abort(rec, op, stop.status === 'failed' ? 'boat could not stop the sandbox: ' + (stop.error ?? 'snapshot failed') : 'the stop was cancelled by a resume');
        }
        if (this.now() - op.phaseSince > policy.timeouts.stopSec * 1000) {
          // Do not walk away from a stop that may still complete later: cancel it with a plain
          // resume, which takes the same machine back.
          op.notes.push('the stop did not finish in ' + policy.timeouts.stopSec + ' s; cancelling it');
          op.fellBack = true;
          return this.to(rec, op, 'resume', 0);
        }
        return { op, waitMs: 1000 };
      }

      case 'resume': {
        op.firstResumeAt ??= this.now();
        op.resumeAttempts += 1;
        try {
          const r = await this.boat.resume(sandboxId, op.fellBack ? {} : { type: op.to });
          op.sameMachine = (op.fellBack && r.sameMachine) || undefined;
          return this.to(rec, op, 'wait_ready', op.sameMachine ? 0 : 1000);
        } catch (err) {
          if (!(err instanceof BoatError)) throw err;
          return this.resumeFailed(rec, op, err, policy);
        }
      }

      case 'wait_ready': {
        let sandbox: Sandbox;
        try {
          sandbox = await this.boat.getSandbox(sandboxId);
        } catch (err) {
          if (err instanceof BoatError && err.retryable) return { op, waitMs: 3000 };
          throw err;
        }
        if (READY.includes(sandbox.state)) {
          const got = this.sizeOf(sandbox);
          if (!op.fellBack && got && got !== op.to) {
            op.notes.push('boat reports size ' + got + ' after the resume, not ' + op.to);
            op.fellBack = got === op.from;
            if (!op.fellBack) op.to = got;
          }
          op.timings.resumeMs = this.now() - (op.firstResumeAt ?? op.phaseSince);
          return this.to(rec, op, 'after', 0);
        }
        if (sandbox.state === 'error' || sandbox.state === 'archived' || sandbox.state === 'cancelled') {
          op.notes.push('the sandbox went to ' + sandbox.state + ' while resuming; trying again');
          if (!op.fellBack && op.resumeAttempts >= 3) this.fallBack(op, 'the sandbox would not start on ' + op.to);
          return this.to(rec, op, 'resume', 2000);
        }
        if (this.now() - op.phaseSince > policy.timeouts.resumeSec * 1000) {
          this.markStranded(rec, op, 'the sandbox has been starting for more than ' + policy.timeouts.resumeSec + ' s');
          await this.save(rec);
        }
        return { op, waitMs: 1000 };
      }

      case 'after': {
        const resized = !op.fellBack;
        const sameMachine = !resized && !!op.sameMachine;
        await this.boxHook(op, 'resume', policy);
        try {
          await this.opts.hooks?.afterResume?.({ ...ctx, to: op.to, resized, sameMachine });
        } catch (err) {
          op.notes.push('afterResume hook failed: ' + errText(err));
        }
        const done = this.now();
        op.timings.totalMs = done - op.startedAt;
        op.outcome = resized ? 'resized' : 'fell_back';
        op.stranded = undefined;
        op.phase = 'done';
        op.phaseSince = done;
        // A resize that fell back counts against the daily budget, so a sandbox cannot be stopped
        // again and again for a size it will not get. (boat itself only counts a start when the
        // resume was onto another machine.)
        const usedStart = !!op.wasStopped || !!op.stoppedAt;
        if (usedStart) {
          rec.history.push({ at: done, from: op.from, to: resized ? op.to : op.from, direction: op.direction, reason: op.reason, ok: resized, ms: op.timings.totalMs, note: op.error });
          rec.history = rec.history.slice(-100);
        }
        rec.lastOp = op;
        rec.op = null;
        await this.save(rec);
        await this.setActive(sandboxId, false);
        this.emit({
          type: resized ? 'done' : 'fell_back',
          sandboxId,
          opId: op.id,
          from: op.from,
          to: op.to,
          phase: 'done',
          message: resized
            ? op.direction + ' ' + op.from + ' -> ' + op.to + ' done in ' + Math.round(op.timings.totalMs / 1000) + ' s'
            : 'could not move to ' + op.to + ' (' + (op.error ?? 'unknown') + '); the sandbox is back on ' + op.from,
        });
        return { op, waitMs: 0 };
      }

      default:
        return { op, waitMs: 0 };
    }
  }

  private async resumeFailed(rec: SandboxRecord, op: ResizeOp, err: BoatError, policy: Policy): Promise<{ op: ResizeOp; waitMs: number }> {
    const sandboxId = op.sandboxId;
    if (err.code === 'sandbox_resuming') return this.to(rec, op, 'wait_ready', 1000);
    if (err.code === 'sandbox_running_stop_first') {
      // It is running: the stop never took effect, or someone else resumed it.
      const sandbox = await this.boat.getSandbox(sandboxId);
      const got = this.sizeOf(sandbox);
      op.fellBack = got !== op.to;
      if (op.fellBack) {
        op.error = 'the sandbox was running again before theseus could resume it on ' + op.to;
        op.sameMachine = true;
      }
      return this.to(rec, op, 'wait_ready', 0);
    }
    const sizeRefused = ['machine_class_plan_required', 'trial_machine_class_not_allowed', 'type_too_small', 'plan_required'].includes(err.code);
    if (sizeRefused && !op.fellBack) {
      this.fallBack(op, errText(err));
      await this.save(rec);
      return { op, waitMs: 0 };
    }
    if (err.retryable) {
      const waited = this.now() - (op.firstResumeAt ?? this.now());
      if (!op.fellBack && waited > policy.timeouts.resumeSec * 1000) {
        this.fallBack(op, 'no ' + op.to + ' machine after ' + policy.timeouts.resumeSec + ' s: ' + errText(err));
      } else if (waited > 2 * policy.timeouts.resumeSec * 1000) {
        this.markStranded(rec, op, 'still cannot resume: ' + errText(err));
      }
      return this.retryLater(rec, op, err, Math.min(60, 2 ** Math.min(op.resumeAttempts, 6)));
    }
    if (!op.fellBack) {
      // An error we do not know. The old size is the safest thing left to try.
      this.fallBack(op, errText(err));
      await this.save(rec);
      return { op, waitMs: 0 };
    }
    // Not retryable even on the old size: billing, an expired snapshot, a revoked key. Only a person can fix this.
    op.phase = 'failed';
    op.outcome = 'stranded';
    op.stranded = true;
    op.error = errText(err);
    op.phaseSince = this.now();
    rec.history.push({ at: op.phaseSince, from: op.from, to: op.from, direction: op.direction, reason: op.reason, ok: false, note: op.error });
    rec.lastOp = op;
    rec.op = null;
    await this.save(rec);
    await this.setActive(sandboxId, false);
    this.emit({ type: 'stranded', sandboxId, opId: op.id, from: op.from, to: op.to, phase: 'failed', message: 'the sandbox is stopped and boat refuses to resume it: ' + op.error });
    return { op, waitMs: 0 };
  }

  private fallBack(op: ResizeOp, why: string): void {
    op.fellBack = true;
    op.error = why;
    op.firstResumeAt = this.now();
    op.resumeAttempts = 0;
    op.notes.push('falling back to ' + op.from + ': ' + why);
    this.emit({ type: 'note', sandboxId: op.sandboxId, opId: op.id, from: op.from, to: op.to, message: 'cannot resume on ' + op.to + ' (' + why + '); resuming on ' + op.from });
  }

  private markStranded(rec: SandboxRecord, op: ResizeOp, why: string): void {
    if (op.stranded) return;
    op.stranded = true;
    this.emit({ type: 'stranded', sandboxId: rec.sandboxId, opId: op.id, from: op.from, to: op.to, phase: op.phase, message: why + '. theseus keeps trying.' });
  }

  private async retryLater(rec: SandboxRecord, op: ResizeOp, err: BoatError, defaultSec: number): Promise<{ op: ResizeOp; waitMs: number }> {
    const waitMs = Math.ceil((err.retryAfterSec ?? defaultSec) * 1000);
    op.notBefore = this.now() + waitMs;
    op.notes.push(op.phase + ': ' + errText(err) + '; retrying in ' + Math.round(waitMs / 1000) + ' s');
    op.notes = op.notes.slice(-30);
    await this.save(rec);
    return { op, waitMs };
  }

  private async to(rec: SandboxRecord, op: ResizeOp, phase: Phase, waitMs: number): Promise<{ op: ResizeOp; waitMs: number }> {
    op.phase = phase;
    op.phaseSince = this.now();
    await this.save(rec);
    this.emit({ type: 'phase', sandboxId: op.sandboxId, opId: op.id, from: op.from, to: op.to, phase, message: phase });
    return { op, waitMs };
  }

  /** Cancel a resize while the sandbox still runs. Nothing was lost and no start was spent. */
  private async abort(rec: SandboxRecord, op: ResizeOp, why: string, _reason?: string): Promise<{ op: ResizeOp; waitMs: number }> {
    const ctx: HookContext = { sandboxId: op.sandboxId, opId: op.id, direction: op.direction, from: op.from, to: op.to, reason: op.reason, urgent: op.urgent };
    try {
      await this.boxHook(op, 'abort', await this.policyFor(op.sandboxId));
      await this.opts.hooks?.onAbort?.({ ...ctx, why });
    } catch (err) {
      op.notes.push('onAbort hook failed: ' + errText(err));
    }
    op.phase = 'failed';
    op.outcome = 'aborted';
    op.error = why;
    op.phaseSince = this.now();
    rec.lastOp = op;
    rec.op = null;
    await this.save(rec);
    await this.setActive(op.sandboxId, false);
    this.emit({ type: 'aborted', sandboxId: op.sandboxId, opId: op.id, from: op.from, to: op.to, phase: 'failed', message: 'resize cancelled, the sandbox keeps running on ' + op.from + ': ' + why });
    return { op, waitMs: 0 };
  }

  // --- in-box hooks ---------------------------------------------------------------------------

  private async boxHook(op: ResizeOp, event: 'checkpoint' | 'resume' | 'abort', policy: Policy): Promise<{ veto: boolean }> {
    if (this.opts.inBoxHooks === false || op.wasStopped) return { veto: false };
    const cmd = this.opts.inBoxCommand ?? 'theseus';
    const payload = JSON.stringify({ opId: op.id, direction: op.direction, from: op.from, to: op.fellBack ? op.from : op.to, reason: op.reason, urgent: op.urgent, resized: !op.fellBack, sameMachine: !!op.fellBack && !!op.sameMachine });
    try {
      const r = await this.boat.exec(op.sandboxId, {
        command: 'if command -v ' + cmd + ' >/dev/null 2>&1; then ' + cmd + ' hook ' + event + '; else echo ' + NO_AGENT + '; fi',
        stdin: payload,
        user: 'root',
        timeoutSeconds: Math.min(600, policy.timeouts.checkpointSec + 10),
      });
      if (r.stdout.includes(NO_AGENT)) return { veto: false };
      const line = r.stdout.trim().split('\n').pop() ?? '';
      try {
        const parsed = JSON.parse(line) as { veto?: boolean; failed?: number };
        if (parsed.failed) op.notes.push(parsed.failed + ' ' + event + ' hook(s) failed in the sandbox');
        return { veto: parsed.veto === true };
      } catch {
        if (r.timedOut) op.notes.push(event + ' hooks in the sandbox timed out');
        return { veto: false };
      }
    } catch (err) {
      // A sandbox that is thrashing may not answer. That must not stop a grow.
      op.notes.push('could not run ' + event + ' hooks in the sandbox: ' + errText(err));
      return { veto: false };
    }
  }

  private async tellAgent(sandboxId: string, reply: ControllerReply): Promise<void> {
    if (this.opts.inBoxHooks === false) return;
    const cmd = this.opts.inBoxCommand ?? 'theseus';
    try {
      await this.boat.exec(sandboxId, { command: 'command -v ' + cmd + ' >/dev/null 2>&1 && ' + cmd + ' ack || true', stdin: JSON.stringify(reply), user: 'root', timeoutSeconds: 15 });
    } catch {
      // Best effort: without the answer the agent simply asks again later.
    }
  }

  // --- helpers --------------------------------------------------------------------------------

  private sizeOf(sandbox: Sandbox): Size | null {
    if (isSize(sandbox.type)) return sandbox.type;
    if (typeof sandbox.memoryGB === 'number') return SIZES.find((s) => SIZE_SPECS[s].memoryGB === sandbox.memoryGB) ?? null;
    return null;
  }

  private async policyFor(sandboxId: string): Promise<Policy> {
    const p = this.opts.policy;
    return resolvePolicy(typeof p === 'function' ? await p(sandboxId) : p);
  }

  private async readLimits(): Promise<LimitsView | null> {
    try {
      return limitsView(await this.boat.limits());
    } catch (err) {
      // A key limited to one sandbox cannot read /limits. Carry on without; the resume has a fallback.
      if (err instanceof BoatError && (err.status === 401 || err.status === 403 || err.status === 404)) return null;
      if (err instanceof BoatError && err.retryable) return null;
      throw err;
    }
  }

  private remember(rec: SandboxRecord, requestId: string | undefined): void {
    if (!requestId) return;
    rec.handled = [...rec.handled.filter((x) => x !== requestId), requestId].slice(-20);
  }

  private emit(event: Omit<ControllerEvent, 'at'>): void {
    try {
      this.opts.onEvent?.({ ...event, message: redact(event.message), at: this.now() });
    } catch {
      // A broken logger must not break a resize.
    }
  }

  private async load(sandboxId: string): Promise<SandboxRecord> {
    const raw = await this.store.get('sandbox:' + sandboxId);
    if (raw) {
      try {
        const rec = JSON.parse(raw) as SandboxRecord;
        if (rec && rec.v === 1) return { ...rec, handled: rec.handled ?? [], history: rec.history ?? [] };
      } catch {
        // fall through to a fresh record
      }
    }
    return { v: 1, sandboxId, op: null, lastOp: null, history: [], holdUntil: null, handled: [] };
  }

  private save(rec: SandboxRecord): Promise<void> {
    return this.store.put('sandbox:' + rec.sandboxId, JSON.stringify(rec));
  }

  private async activeIds(): Promise<string[]> {
    try {
      const raw = await this.store.get(ACTIVE_KEY);
      const ids: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private async setActive(sandboxId: string, active: boolean): Promise<void> {
    const ids = (await this.activeIds()).filter((x) => x !== sandboxId);
    if (active) ids.push(sandboxId);
    await this.store.put(ACTIVE_KEY, JSON.stringify(ids));
  }

  /** One thing at a time per sandbox inside this process. Across processes, the store must serialize (a Durable Object does). */
  private locked<T>(sandboxId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sandboxId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.locks.set(sandboxId, tail);
    void tail.then(() => {
      if (this.locks.get(sandboxId) === tail) this.locks.delete(sandboxId);
    });
    return next;
  }
}

