import type { Controller } from './controller.ts';
import { isResizeRequest, verifyBoatWebhook, verifyBody, type ControllerReply } from './protocol.ts';
import { redact } from './boat.ts';

export interface HandlerOptions {
  controller: Controller;
  /**
   * The secret the agents sign their requests with. Pass a function to use one secret per sandbox
   * (recommended when sandboxes belong to different people); return null for an unknown sandbox.
   */
  secret: string | ((sandboxId: string) => string | null | Promise<string | null>);
  /** The signing secret of a boat webhook endpoint. Enables POST /boat. Optional. */
  boatWebhookSecret?: string;
  /**
   * Keeps work alive after the response is sent. In a Cloudflare Worker pass ctx.waitUntil.
   * Without it the handler finishes the resize before it answers, which can take a minute.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Requests bigger than this are refused. */
  maxBodyBytes?: number;
  now?: () => number;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * A fetch-style handler for the controller. It runs anywhere a Request goes in and a Response
 * comes out: a Cloudflare Worker, Bun.serve, Deno.serve, or Node through `theseus serve`.
 *
 *   POST /request   a signed resize request from an agent
 *   POST /advance   move every resize in progress one step (call it from a cron)
 *   POST /boat      a boat webhook (sandbox.archived, sandbox.ready): advance that sandbox at once
 *   GET  /health
 */
export function createHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  const { controller } = options;
  const now = options.now ?? (() => Date.now());
  const maxBody = options.maxBodyBytes ?? 64 * 1024;
  const background = (p: Promise<unknown>): void => {
    const safe = p.catch(() => undefined);
    if (options.waitUntil) options.waitUntil(safe);
  };

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (request.method === 'GET' && (path === '/health' || path === '/')) return json(200, { ok: true, service: 'theseus' });
      if (request.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
      const body = await request.text();
      if (body.length > maxBody) return json(413, { ok: false, error: 'body_too_large' });

      if (path === '/request') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return json(400, { ok: false, error: 'invalid_json' });
        }
        if (!isResizeRequest(parsed)) return json(400, { ok: false, error: 'invalid_request' });
        const secret = typeof options.secret === 'function' ? await options.secret(parsed.sandboxId) : options.secret;
        // Same answer for an unknown sandbox and a bad signature, so the endpoint does not confirm ids.
        if (!secret) return json(401, { ok: false, error: 'unauthorized' });
        const check = await verifyBody(secret, body, request.headers, now());
        if (!check.ok) return json(401, { ok: false, error: 'unauthorized' });
        // An agent may ask; it may not override the controller's policy.
        const reply: ControllerReply = await controller.request({ ...parsed, force: false });
        if (reply.action === 'resizing') {
          const work = controller.settle(parsed.sandboxId);
          if (options.waitUntil) background(work);
          else await work.catch(() => undefined);
        }
        return json(reply.ok ? 200 : 409, reply);
      }

      if (path === '/advance') {
        const secret = typeof options.secret === 'function' ? null : options.secret;
        if (!secret) return json(404, { ok: false, error: 'not_found' });
        const check = await verifyBody(secret, body, request.headers, now());
        if (!check.ok) return json(401, { ok: false, error: 'unauthorized' });
        const ops = await controller.advanceAll();
        return json(200, { ok: true, active: ops.filter((o) => o.phase !== 'done' && o.phase !== 'failed').map((o) => ({ sandboxId: o.sandboxId, phase: o.phase })) });
      }

      if (path === '/boat') {
        if (!options.boatWebhookSecret) return json(404, { ok: false, error: 'not_found' });
        const check = await verifyBoatWebhook(options.boatWebhookSecret, body, request.headers, now());
        if (!check.ok) return json(401, { ok: false, error: 'unauthorized' });
        const event = JSON.parse(body) as { type?: string; data?: { sandbox?: { id?: string } } };
        const sandboxId = event.data?.sandbox?.id;
        if (sandboxId && (event.type === 'sandbox.archived' || event.type === 'sandbox.ready' || event.type === 'sandbox.error')) {
          const work = controller.settle(sandboxId);
          if (options.waitUntil) background(work);
          else await work.catch(() => undefined);
        }
        return json(200, { ok: true });
      }

      return json(404, { ok: false, error: 'not_found' });
    } catch (err) {
      return json(500, { ok: false, error: 'internal', message: redact(err instanceof Error ? err.message : String(err)) });
    }
  };
}
