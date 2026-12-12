/**
 * The theseus controller as a Cloudflare Worker.
 *
 *   POST /request   signed requests from the agents (theseus install <id> --url https://<this worker>)
 *   POST /boat      optional: boat webhooks, to move a resize on the moment boat reports a stop
 *   cron            every minute: finish resizes that the request could not finish in time
 *
 * A Worker may keep working for 30 seconds after it has answered. A resize usually fits in that,
 * but not always, so the cron picks up what is left: in the worst case a sandbox sits stopped for
 * up to a minute. If that is too long, run the controller in a Durable Object and drive
 * controller.advance() from its alarm instead; docs/dorks.md shows how.
 *
 * KV has no transactions. Use one Worker per boat account, and do not point two controllers at
 * the same sandbox.
 */
import { Controller, createBoatClient, createHandler, kvStore, type KvLike, type PolicyInput } from '../src/index.ts';

export interface Env {
  /** wrangler secret put BOAT_API_KEY */
  BOAT_API_KEY: string;
  /** wrangler secret put THESEUS_SECRET: the master secret. Use the same value for "theseus install --url". */
  THESEUS_SECRET: string;
  /** Optional: the signing secret of a boat webhook that points at /boat */
  THESEUS_BOAT_WEBHOOK_SECRET?: string;
  /** Only for trying the Worker against a stand-in API (scripts/try-worker.sh). Leave unset in production. */
  BOAT_API_BASE?: string;
  /** Optional: the policy as JSON, for example {"maxSize":"large"} */
  THESEUS_POLICY?: string;
  THESEUS_KV: KvLike;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

function controllerFor(env: Env): Controller {
  return new Controller({
    boat: createBoatClient({ apiKey: env.BOAT_API_KEY, baseUrl: env.BOAT_API_BASE }),
    store: kvStore(env.THESEUS_KV),
    policy: env.THESEUS_POLICY ? (JSON.parse(env.THESEUS_POLICY) as PolicyInput) : {},
    // Shows up in "wrangler tail" and Workers Logs. Messages never contain the API key.
    onEvent: (e) => console.log(e.sandboxId + ' ' + e.type + ': ' + e.message),
  });
}

export default {
  fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const handler = createHandler({
      controller: controllerFor(env),
      masterSecret: env.THESEUS_SECRET,
      boatWebhookSecret: env.THESEUS_BOAT_WEBHOOK_SECRET,
      waitUntil: (p) => ctx.waitUntil(p),
    });
    return handler(request);
  },

  scheduled(_event: unknown, env: Env, ctx: Context): void {
    ctx.waitUntil(controllerFor(env).settleAll(25_000));
  },
};
