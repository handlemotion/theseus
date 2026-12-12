import type { Size } from './sizes.ts';

/** Removes anything that looks like a boat credential. Every log line and error message goes through this. */
export function redact(text: string): string {
  return text
    .replace(/\b(boat|box)_[A-Za-z0-9_-]{8,}/g, '$1_[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/([?&]_?token=)[^&\s"']+/gi, '$1[redacted]');
}

export class BoatError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec: number | null;
  readonly details: Record<string, unknown> | null;
  readonly requestId: string | null;
  constructor(init: { status: number; code: string; message: string; retryAfterSec?: number | null; details?: Record<string, unknown> | null; requestId?: string | null }) {
    super(redact('boat ' + init.status + ' ' + init.code + ': ' + init.message));
    this.name = 'BoatError';
    this.status = init.status;
    this.code = init.code;
    this.retryAfterSec = init.retryAfterSec ?? null;
    this.details = init.details ?? null;
    this.requestId = init.requestId ?? null;
  }
  /** True when sending the same call again later can succeed. */
  get retryable(): boolean {
    if (this.status === 0 || this.status === 429 || this.status >= 500) return true;
    return this.status === 409 && ['sandbox_stopping', 'sandbox_resuming', 'sandbox_starting', 'sandbox_restoring', 'idempotency_in_progress'].includes(this.code);
  }
}

/**
 * Seen on the real API on 2026-12-12: a create goes provisioned, then idle; a stop goes archiving,
 * then archived; a resume onto another machine goes provisioned, cloning, then idle or ready.
 */
export type SandboxState = 'init' | 'provisioning' | 'provisioned' | 'cloning' | 'ready' | 'idle' | 'running' | 'archiving' | 'archived' | 'error' | 'cancelled';

export interface ResumeResult {
  sandbox: Sandbox | null;
  /**
   * boat gave the sandbox the machine it was on, with its processes still running. That is what
   * a resume with no new size does when it comes soon after the stop (boat answers 200 with
   * status "running" instead of 202 "resuming"), and it does not count as a start. A resume
   * onto another size is always a new machine.
   */
  sameMachine: boolean;
}

export interface StopOperation {
  id: string;
  status: 'pending' | 'failing' | 'completed' | 'superseded' | 'failed';
  error: string | null;
}

/** The fields of a boat sandbox that theseus reads. */
export interface Sandbox {
  id: string;
  name?: string;
  state: SandboxState;
  type?: Size;
  memoryGB?: number;
  vcpu?: number;
  health?: 'ok' | 'degraded';
  archiveAfter?: string | null;
  ttlSeconds?: number | null;
  stop?: StopOperation | null;
}

export interface CommandRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  user?: string;
  timeoutSeconds?: number;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  oomKilled?: boolean;
}

export interface CommandStatus {
  status: 'running' | 'exited' | 'lost';
  running: boolean;
  exitCode: number | null;
  oomKilled?: boolean;
  stdout: string;
  stderr: string;
  stdoutNextOffset?: number;
  stderrNextOffset?: number;
}

export interface MetricsResponse {
  series: { ts: number; cpuPct: number; memPct: number; memUsedMB?: number; memTotalMB?: number }[];
}

/**
 * The slice of the boat API that theseus needs. `createBoatClient` implements it with fetch.
 * A host app can pass its own implementation, for example one that wraps @boatdev/sdk.
 */
export interface BoatApi {
  getSandbox(sandboxId: string): Promise<Sandbox>;
  stop(sandboxId: string, opts?: { exact?: boolean }): Promise<{ operation: StopOperation | null }>;
  resume(sandboxId: string, opts?: { type?: Size; ttlSeconds?: number | null }): Promise<ResumeResult>;
  limits(): Promise<unknown>;
  exec(sandboxId: string, req: CommandRequest): Promise<CommandResult>;
  execDetached(sandboxId: string, req: CommandRequest): Promise<{ processId: number }>;
  commandStatus(sandboxId: string, processId: number, offsets?: { stdoutOffset?: number; stderrOffset?: number }): Promise<CommandStatus>;
  metrics(sandboxId: string, range?: '1h' | '24h' | '1w'): Promise<MetricsResponse>;
}

export interface BoatClientOptions {
  /** A boat API key. Read it from the environment; theseus never writes it anywhere. */
  apiKey: string;
  /** Default https://boat.dev/api/v1 */
  baseUrl?: string;
  /** An organization wallet (id or name). Sent as X-Boat-Org, like the CLI's --org. */
  org?: string;
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds. Default 30 s; exec calls add their own command timeout. */
  timeoutMs?: number;
}

export const DEFAULT_BASE_URL = 'https://boat.dev/api/v1';

const SANDBOX_ID = /^bx_[a-z0-9]{6,}$/;

export function isSandboxId(value: unknown): value is string {
  return typeof value === 'string' && SANDBOX_ID.test(value);
}

export function createBoatClient(options: BoatClientOptions): BoatApi {
  // The key lives in this closure only. It is not a property of the returned object, so logging
  // or serializing the client cannot show it.
  const apiKey = options.apiKey;
  if (!apiKey) throw new Error('boat API key is empty: set BOAT_API_KEY');
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const defaultTimeout = options.timeoutMs ?? 30_000;

  async function call<T>(method: string, path: string, body?: unknown, timeoutMs = defaultTimeout): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await doFetch(baseUrl + path, {
        method,
        headers: {
          authorization: 'Bearer ' + apiKey,
          accept: 'application/json',
          'user-agent': 'theseus',
          ...(options.org ? { 'x-boat-org': options.org } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const message = controller.signal.aborted ? 'no answer after ' + timeoutMs + ' ms' : err instanceof Error ? err.message : String(err);
      throw new BoatError({ status: 0, code: 'network_error', message: method + ' ' + path + ': ' + message });
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    if (res.ok && (json === null || json['ok'] !== false)) return (json ?? {}) as T;
    const errObj = (json?.['error'] && typeof json['error'] === 'object' ? json['error'] : null) as Record<string, unknown> | null;
    const details = (errObj?.['details'] ?? null) as Record<string, unknown> | null;
    const code = String(json?.['code'] ?? errObj?.['code'] ?? (typeof json?.['error'] === 'string' ? json['error'] : 'http_' + res.status));
    const message = String(json?.['message'] ?? errObj?.['message'] ?? text.slice(0, 200));
    const header = Number(res.headers.get('retry-after'));
    const fromBody = Number(json?.['retryAfterSeconds'] ?? details?.['retryAfter'] ?? json?.['retryAfter']);
    const retryAfterSec = Number.isFinite(header) && header > 0 ? header : Number.isFinite(fromBody) && fromBody > 0 ? fromBody : null;
    // Some boat errors put their extra fields (requiredPlanDollars, window, limit) at the top level.
    const merged: Record<string, unknown> = { ...(json ?? {}), ...(details ?? {}) };
    delete merged['error'];
    throw new BoatError({ status: res.status, code, message, retryAfterSec, details: merged, requestId: typeof json?.['requestId'] === 'string' ? json['requestId'] : null });
  }

  const id = (sandboxId: string): string => {
    if (!isSandboxId(sandboxId)) throw new Error('not a boat sandbox id: ' + JSON.stringify(sandboxId));
    return encodeURIComponent(sandboxId);
  };

  return {
    async getSandbox(sandboxId) {
      const r = await call<{ sandbox: Sandbox }>('GET', '/sandboxes/' + id(sandboxId));
      return r.sandbox;
    },
    async stop(sandboxId, opts) {
      const r = await call<{ operation?: StopOperation | null }>('POST', '/sandboxes/' + id(sandboxId) + '/stop', opts?.exact ? { exact: true } : {});
      return { operation: r.operation ?? null };
    },
    async resume(sandboxId, opts) {
      const body: Record<string, unknown> = {};
      if (opts?.type) body['type'] = opts.type;
      if (opts && 'ttlSeconds' in opts && opts.ttlSeconds !== undefined) body['ttlSeconds'] = opts.ttlSeconds;
      const r = await call<{ sandbox?: Sandbox | null; status?: string }>('POST', '/sandboxes/' + id(sandboxId) + '/resume', body);
      return { sandbox: r.sandbox ?? null, sameMachine: r.status === 'running' };
    },
    limits() {
      return call<unknown>('GET', '/limits');
    },
    exec(sandboxId, req) {
      const wait = (req.timeoutSeconds ?? 30) * 1000;
      // boat holds a command for up to 60 s while a sandbox starts, so leave room for that too.
      return call<CommandResult>('POST', '/sandboxes/' + id(sandboxId) + '/commands', req, wait + 75_000);
    },
    async execDetached(sandboxId, req) {
      const { timeoutSeconds: _ignored, ...rest } = req;
      const r = await call<{ processId: number }>('POST', '/sandboxes/' + id(sandboxId) + '/commands', { ...rest, detached: true }, 90_000);
      return { processId: r.processId };
    },
    commandStatus(sandboxId, processId, offsets) {
      const q = new URLSearchParams();
      if (offsets?.stdoutOffset !== undefined) q.set('stdoutOffset', String(offsets.stdoutOffset));
      if (offsets?.stderrOffset !== undefined) q.set('stderrOffset', String(offsets.stderrOffset));
      const qs = q.toString();
      return call<CommandStatus>('GET', '/sandboxes/' + id(sandboxId) + '/commands/' + Number(processId) + (qs ? '?' + qs : ''));
    },
    metrics(sandboxId, range = '1h') {
      return call<MetricsResponse>('GET', '/sandboxes/' + id(sandboxId) + '/metrics?range=' + range);
    },
  };
}
