import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CommandRequest, CommandResult, CommandStatus, StopOperation } from '../src/boat.ts';
import { SIZE_SPECS, type Size } from '../src/sizes.ts';

/**
 * A stand-in for the boat API, built from the public documentation (docs.boat.dev, read on
 * 2026-12-12) and then corrected against the real API the same day (see README, "What has been
 * tested"). It is a real HTTP server, so the tests go through theseus's own client. It models
 * the parts a resize touches: the sandbox states, the stop operation, the resume rules (plan,
 * disk size, start limits, the warm hand-back), commands and metrics.
 *
 * Checked against real boat: the stop and resume answers and their status codes, a second stop
 * while one runs (the same operation again), a stop of a stopped sandbox, a resume of a running
 * one, `sandbox_running_stop_first` (409), `machine_class_plan_required` (403, with
 * requiredPlanDollars) and the shape of GET /limits. Still from the docs alone: `type_too_small`,
 * `rate_limited` with Retry-After, and a stop that fails to save the disk. Real boat reports a
 * resume in progress as "provisioned" and then "cloning"; the fake says "provisioning" for both.
 */
export interface FakeSandbox {
  id: string;
  name: string;
  state: 'ready' | 'idle' | 'running' | 'archiving' | 'archived' | 'provisioning' | 'error';
  type: Size;
  /** How much data the disk holds. A resume onto a size with a smaller disk is refused. */
  dataGB: number;
  ttlSeconds: number | null;
  stop: (StopOperation & { requestedAt: string | null; lastAttemptAt: string | null; endedAt: string | null }) | null;
  /** When the state in progress ends (stop or resume). */
  until: number;
  /** The size a resume in progress is moving to. */
  pendingType: Size | null;
}

export interface Fault {
  method: string;
  /** Matched against the path, without the /api/v1 prefix. */
  path: RegExp;
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** How many times to answer with this fault. Default 1. */
  times?: number;
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

export class FakeBoat {
  readonly apiKey = 'boat_test_0123456789abcdefSECRETKEY';
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly requests: RecordedRequest[] = [];
  readonly commands: (CommandRequest & { sandboxId: string; detached?: boolean })[] = [];
  /** Sizes the account's plan includes. The default is the $20 plan, which on real boat has large and not xlarge. */
  available: Size[] = ['small', 'default', 'large'];
  /**
   * A resume with no new size, soon after the stop, gets the same machine back with its
   * processes: boat answers 200 "running" at once and counts no start. Set false for a sandbox
   * that stayed stopped long enough to lose its machine.
   */
  warmResume = true;
  starts = { minute: 12, hour: 60, day: 200 };
  startsUsed = 0;
  nextStartDollars: number | null = 0;
  canStart = true;
  /** Answer GET /limits with 403, like a key limited to one sandbox. */
  limitsForbidden = false;
  stopMs = 40;
  resumeMs = 40;
  /** Make the next stops fail to snapshot: the sandbox keeps running and the stop ends "failed". */
  stopFails = false;
  faults: Fault[] = [];
  metricsSeries: { ts: number; cpuPct: number; memPct: number; memUsedMB?: number; memTotalMB?: number }[] = [];
  /** What a command in the sandbox answers. The default behaves like a sandbox with no theseus agent. */
  onExec: (sandboxId: string, req: CommandRequest) => CommandResult | Promise<CommandResult> = (_id, req) => ({
    exitCode: 0,
    stdout: req.command.includes('__theseus_not_installed__') ? '__theseus_not_installed__\n' : '',
    stderr: '',
    timedOut: false,
  });
  /** Scripted answers for a detached command, one per poll. The last one repeats. */
  detachedScript: CommandStatus[] = [{ status: 'exited', running: false, exitCode: 0, stdout: '', stderr: '' }];
  /** Called at the moment a sandbox becomes stopped, and at the moment it is ready again. */
  onStopped: (sandbox: FakeSandbox) => void = () => undefined;
  onReady: (sandbox: FakeSandbox) => void = () => undefined;
  private detachedPolls = 0;
  private server: Server | null = null;
  private stopSeq = 0;
  url = '';

  add(id: string, type: Size = 'small', over: Partial<FakeSandbox> = {}): FakeSandbox {
    const sandbox: FakeSandbox = { id, name: 'Sandbox ' + id, state: 'ready', type, dataGB: 5, ttlSeconds: 3600, stop: null, until: 0, pendingType: null, ...over };
    this.sandboxes.set(id, sandbox);
    return sandbox;
  }

  async start(port = 0): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => (this.server as Server).listen(port, '127.0.0.1', resolve));
    this.url = 'http://127.0.0.1:' + ((this.server as Server).address() as AddressInfo).port + '/api/v1';
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Requests that change something, as "METHOD /path" lines. */
  writes(): string[] {
    return this.requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/commands')).map((r) => r.method + ' ' + r.path);
  }

  private tick(s: FakeSandbox): void {
    const now = Date.now();
    if (s.state === 'archiving' && now >= s.until) {
      if (this.stopFails && s.stop) {
        s.state = 'running';
        s.stop = { ...s.stop, status: 'failed', error: 'snapshot upload failed', endedAt: new Date().toISOString() };
      } else {
        s.state = 'archived';
        if (s.stop) s.stop = { ...s.stop, status: 'completed', endedAt: new Date().toISOString(), requestedAt: null };
        this.onStopped(s);
      }
    }
    if (s.state === 'provisioning' && now >= s.until) {
      s.state = 'ready';
      if (s.pendingType) s.type = s.pendingType;
      s.pendingType = null;
      this.onReady(s);
    }
  }

  private view(s: FakeSandbox): Record<string, unknown> {
    this.tick(s);
    const spec = SIZE_SPECS[s.type];
    return { id: s.id, name: s.name, state: s.state, type: s.type, vcpu: spec.vcpu, memoryGB: spec.memoryGB, health: 'ok', ttlSeconds: s.ttlSeconds, archiveAfter: null, stop: s.stop, desktopAvailable: false, snapshotAvailable: true };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = req.method ?? 'GET';
    const send = (status: number, json: Record<string, unknown>, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(json));
    };
    const error = (status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): void =>
      send(status, { ok: false, type: 'sandbox.error', status, code, message, error: { code, message, status, details: extra }, requestId: 'req_fake', ...extra }, headers);

    if (req.headers.authorization !== 'Bearer ' + this.apiKey) return error(401, 'unauthorized', 'Unauthorized');
    this.requests.push({ method, path, body });

    const fault = this.faults.find((f) => f.method === method && f.path.test(path));
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.times <= 0) this.faults.splice(this.faults.indexOf(fault), 1);
      return send(fault.status, { ok: false, type: 'sandbox.error', status: fault.status, ...fault.body }, fault.headers);
    }

    if (method === 'GET' && path === '/limits') {
      if (this.limitsForbidden) return error(403, 'api_key_action_forbidden', 'The action is not on the key');
      const win = (n: number): Record<string, number> => ({ limit: n + this.startsUsed, used: this.startsUsed, remaining: Math.max(0, n) });
      return send(200, {
        ok: true,
        type: 'limits.info',
        canStart: this.canStart,
        starts: { unlimited: false, minute: win(this.starts.minute), hour: win(this.starts.hour), day: win(this.starts.day) },
        nextStartDollars: this.nextStartDollars,
        machineTypes: (['small', 'default', 'large', 'xlarge'] as Size[]).map((type) => ({
          type,
          available: this.available.includes(type),
          reason: this.available.includes(type) ? null : 'needs the $100/month plan or higher',
        })),
      });
    }

    const m = /^\/sandboxes\/(bx_[a-z0-9]+)(\/.*)?$/.exec(path);
    const s = m ? this.sandboxes.get(m[1] as string) : undefined;
    if (!m || !s) return error(404, 'not_found', 'Not found');
    const sub = m[2] ?? '';
    this.tick(s);

    if (method === 'GET' && sub === '') return send(200, { ok: true, type: 'sandbox.info', sandbox: this.view(s) });

    if (method === 'POST' && sub === '/stop') {
      if (s.state === 'archived') return send(200, { ok: true, type: 'sandbox.stopping', id: s.id, status: 'archived', sandbox: this.view(s), operation: s.stop });
      if (s.state !== 'archiving') {
        const now = new Date().toISOString();
        s.stop = { id: 'stop_' + String(++this.stopSeq).padStart(16, '0'), status: 'pending', requestedAt: now, lastAttemptAt: null, error: null, endedAt: null };
        s.state = 'archiving';
        s.until = Date.now() + this.stopMs;
      }
      return send(202, { ok: true, type: 'sandbox.stopping', id: s.id, status: 'archiving', sandbox: this.view(s), operation: s.stop, statusUrl: '/api/v1/sandboxes/' + s.id + '/stops/' + s.stop?.id });
    }

    if (method === 'POST' && sub === '/resume') {
      const type = (body?.['type'] as Size | undefined) ?? null;
      if (s.state === 'provisioning') return error(409, 'sandbox_resuming', 'The sandbox is already resuming');
      if (s.state === 'ready' || s.state === 'idle' || s.state === 'running') {
        if (type && type !== s.type) return error(409, 'sandbox_running_stop_first', 'Stop the sandbox before you change its size or environment.');
        return send(200, { ok: true, type: 'sandbox.resuming', id: s.id, status: 'running', sandbox: this.view(s) });
      }
      if (s.state === 'archiving') {
        // A size change cannot take the machine back; a plain resume can, and it does not count as a start.
        if (type && type !== s.type) return error(409, 'sandbox_stopping', 'A stop holds the machine', { retryable: true }, { 'retry-after': '1' });
        s.state = 'ready';
        if (s.stop) s.stop = { ...s.stop, status: 'superseded', endedAt: new Date().toISOString() };
        return send(200, { ok: true, type: 'sandbox.resuming', id: s.id, status: 'running', sandbox: this.view(s) });
      }
      const target = type ?? s.type;
      if (!this.available.includes(target)) {
        return error(403, 'machine_class_plan_required', 'Your plan does not include ' + target + ' machines. It comes with the $100/month plan and higher.', { requiredPlanDollars: 100 });
      }
      if (s.dataGB > SIZE_SPECS[target].diskGB) return error(409, 'type_too_small', 'The sandbox holds more data than ' + target + ' can take');
      if (!this.canStart || this.starts.minute <= 0) {
        return error(429, 'rate_limited', 'A start limit is full', { window: 'minute', limit: 12, retryAfterSeconds: 1 }, { 'retry-after': '1' });
      }
      if (this.warmResume && target === s.type) {
        s.state = 'ready';
        this.onReady(s);
        return send(200, { ok: true, type: 'sandbox.resuming', id: s.id, status: 'running', sandbox: this.view(s) });
      }
      this.startsUsed += 1;
      this.starts = { minute: this.starts.minute - 1, hour: this.starts.hour - 1, day: this.starts.day - 1 };
      s.state = 'provisioning';
      s.pendingType = target;
      s.until = Date.now() + this.resumeMs;
      return send(202, { ok: true, type: 'sandbox.resuming', id: s.id, status: 'resuming', sandbox: this.view(s) });
    }

    if (method === 'POST' && sub === '/commands') {
      if (s.state === 'archived' || s.state === 'archiving' || s.state === 'error') return error(409, 'sandbox_not_ready', 'Resume the sandbox first');
      const reqBody = (body ?? {}) as unknown as CommandRequest & { detached?: boolean };
      this.commands.push({ ...reqBody, sandboxId: s.id });
      if (reqBody.detached) {
        this.detachedPolls = 0;
        return send(200, { ok: true, type: 'command.started', success: true, processId: 4242, pid: 4242, command: reqBody.command, startedAt: new Date().toISOString() });
      }
      const result = await this.onExec(s.id, reqBody);
      return send(200, { ok: true, type: 'command.finished', success: result.exitCode === 0, ...result });
    }

    if (method === 'GET' && /^\/commands\/\d+$/.test(sub)) {
      const step = this.detachedScript[Math.min(this.detachedPolls, this.detachedScript.length - 1)] as CommandStatus;
      this.detachedPolls += 1;
      return send(200, { ok: true, type: 'command.status', success: true, processId: 4242, ...step });
    }

    if (method === 'GET' && sub === '/metrics') {
      return send(200, { ok: true, type: 'sandbox.metrics', range: url.searchParams.get('range') ?? '24h', series: this.metricsSeries, current: this.metricsSeries.at(-1) ?? null, processes: [] });
    }

    return error(404, 'not_found', 'Not found');
  }
}
