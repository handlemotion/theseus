import type { Direction, RefusalReason } from './plan.ts';
import type { Size } from './sizes.ts';

/** What the agent in the sandbox (or a person) asks the controller to do. */
export interface ResizeRequest {
  v: 1;
  /** Unique per request. The controller ignores an id it has already handled. */
  id: string;
  sandboxId: string;
  direction: Direction;
  reason: string;
  detail?: string;
  urgent?: boolean;
  /** An explicit target size. */
  want?: Size;
  /** Unix milliseconds. */
  at: number;
  /** The agent has paused (SIGSTOP) a process group and waits for the answer. */
  frozen?: boolean;
  force?: boolean;
  evidence?: Record<string, unknown>;
}

export interface ControllerReply {
  ok: boolean;
  action: 'resizing' | 'refused' | 'dry_run' | 'done' | 'failed';
  sandboxId: string;
  from?: Size;
  to?: Size;
  reason?: RefusalReason | string;
  message?: string;
  /** Do not ask again before this many seconds have passed. */
  retryAfterSec?: number;
  opId?: string;
}

const encoder = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

/** Compare without leaking where the strings differ. */
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The secret of one sandbox, made from a master secret that only the controller holds. Each agent
 * gets its own, so a sandbox can sign requests about itself and about no other sandbox.
 */
export async function deriveSecret(masterSecret: string, sandboxId: string): Promise<string> {
  return 'ths_' + (await hmacHex(masterSecret, 'theseus-agent:' + sandboxId));
}

export const TIMESTAMP_HEADER = 'x-theseus-timestamp';
export const SIGNATURE_HEADER = 'x-theseus-signature';

/** Headers for a signed request: HMAC-SHA256 over "<timestamp>.<body>", hex, prefixed with v1=. */
export async function signBody(secret: string, body: string, nowMs: number = Date.now()): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return { [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: 'v1=' + (await hmacHex(secret, timestamp + '.' + body)) };
}

export async function verifyBody(
  secret: string,
  body: string,
  headers: { get(name: string): string | null },
  nowMs: number = Date.now(),
  maxSkewSec = 300,
): Promise<{ ok: true } | { ok: false; why: string }> {
  const timestamp = headers.get(TIMESTAMP_HEADER) ?? '';
  const supplied = (headers.get(SIGNATURE_HEADER) ?? '').replace(/^v1=/, '');
  if (!timestamp || !supplied) return { ok: false, why: 'missing signature headers' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > maxSkewSec) return { ok: false, why: 'timestamp too old or too new' };
  const expected = await hmacHex(secret, timestamp + '.' + body);
  return sameString(expected, supplied) ? { ok: true } : { ok: false, why: 'bad signature' };
}

/**
 * Verify a webhook that boat itself sent (sandbox.ready, sandbox.archived, ...). boat signs
 * "<delivery id>.<timestamp>.<raw body>" and keeps the old X-Ascii header names.
 */
export async function verifyBoatWebhook(
  secret: string,
  body: string,
  headers: { get(name: string): string | null },
  nowMs: number = Date.now(),
  maxSkewSec = 300,
): Promise<{ ok: true } | { ok: false; why: string }> {
  const delivery = headers.get('x-ascii-delivery') ?? '';
  const timestamp = headers.get('x-ascii-timestamp') ?? '';
  const supplied = (headers.get('x-ascii-signature') ?? '').replace(/^v1=/, '');
  if (!delivery || !timestamp || !supplied) return { ok: false, why: 'missing signature headers' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > maxSkewSec) return { ok: false, why: 'timestamp too old or too new' };
  const expected = await hmacHex(secret, delivery + '.' + timestamp + '.' + body);
  return sameString(expected, supplied) ? { ok: true } : { ok: false, why: 'bad signature' };
}

export function isResizeRequest(value: unknown): value is ResizeRequest {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r['v'] === 1 &&
    typeof r['id'] === 'string' &&
    r['id'].length > 0 &&
    r['id'].length <= 100 &&
    typeof r['sandboxId'] === 'string' &&
    (r['direction'] === 'grow' || r['direction'] === 'shrink') &&
    typeof r['reason'] === 'string' &&
    typeof r['at'] === 'number'
  );
}

export function newId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return prefix + '_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
