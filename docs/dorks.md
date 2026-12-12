# Using theseus from Dorks

Dorks runs each worker in its own boat sandbox. This document describes how Dorks can use theseus as a library, so that a worker's box starts on `small` and grows when a step runs out of memory.

I wrote it from inside a Dorks worker box, without access to the Dorks source. Three things below are what I saw on that box on 2026-12-12; the rest is a proposal, and the names I use for Dorks internals ("the Worker", "the box object") are placeholders.

- `dorks-bridge` is a Node process started through boat's command API. It is not a systemd service, so nothing brings it back after a resume except whatever started it the first time.
- The agent harness (`claude`) is a child of the bridge and shares its process group.
- Each command the harness runs gets a process group of its own.

## The shape

| Part | Where | What it does |
| - | - | - |
| Controller | The Dorks cloud Worker, which already holds the boat API key | Decides whether a resize may happen, then stops and resumes the box |
| Agent | The box, as a systemd service | Watches memory, asks for a resize |
| Hooks | The Worker and the bridge | Save the turn before the stop, carry it on after the resume |

The boat key stays in the Worker. The box never sees it, which is also what boat requires for a sandbox with a network policy.

## Where the controller runs

Put one `Controller` in the Durable Object that owns a box (or add one keyed by sandbox id if there is none). A Durable Object fits for three reasons. theseus needs exactly one writer per sandbox, and a Durable Object is single-threaded. The resize record has to survive a restart, and the object has storage. A resize outlasts the 30 seconds a Worker may keep running after it answered, and an alarm has no such limit.

```ts
import { Controller, createBoatClient, type StateStore } from "@handlemotion/theseus";

export class Box {
  private controller: Controller;

  constructor(private ctx: DurableObjectState, private env: Env) {
    const store: StateStore = {
      get: async (key) => (await ctx.storage.get<string>(key)) ?? null,
      put: (key, value) => ctx.storage.put(key, value),
      delete: async (key) => void (await ctx.storage.delete(key)),
    };
    this.controller = new Controller({
      boat: createBoatClient({ apiKey: env.BOAT_API_KEY }),
      store,
      policy: (sandboxId) => this.policyFor(sandboxId),     // see "The size setting"
      hooks: this.hooks(),                                  // see "Hooks"
      inBoxHooks: false,                                    // the bridge does this job
      onEvent: (e) => this.recordResizeEvent(e),
    });
  }

  // The bridge forwards what the agent asks. Also call this when a command comes back oomKilled.
  async onResizeRequest(req: ResizeRequest) {
    const reply = await this.controller.request({ ...req, force: false });
    if (reply.action === "resizing") await this.ctx.storage.setAlarm(Date.now());
    return reply;                                           // send it back to the box
  }

  async alarm() {
    const { op, waitMs } = await this.controller.advance(this.sandboxId);
    if (op && op.phase !== "done" && op.phase !== "failed") {
      await this.ctx.storage.setAlarm(Date.now() + Math.max(waitMs, 250));
    }
  }
}
```

`advance()` does one step and says how long to wait before the next, so each alarm is short. If the object is evicted or the deploy changes in the middle, the next alarm reads the saved step and carries on. A box is never left stopped because the Worker restarted.

## How a request gets from the box to the Worker

The agent can hand a request to a command instead of posting it to a URL. That keeps everything on the connection the bridge already has: no new public endpoint, no shared secret, and it works when the box has an outbound `deny` policy.

```json
{
  "sandboxId": "bx_abc12345",
  "notify": { "command": "dorks-bridge theseus-request" },
  "policy": { "freeze": { "enabled": true, "protect": ["systemd", "sshd", "ascii-", "boat", "theseus", "dockerd", "containerd", "dbus-daemon", "agetty", "login", "Xorg", "dorks-bridge", "claude", "codex"] } }
}
```

`dorks-bridge theseus-request` (to be written) reads one JSON request on stdin and sends it up. When the Worker answers, the bridge runs `theseus ack` with the reply on stdin, so the agent stops asking after a refusal and lets paused processes run again.

Dorks does not need the agent for every signal. boat's command API reports `oomKilled: true` on a command that the kernel killed. If Dorks runs a step through that API and sees it, it can call `controller.request({ sandboxId, direction: "grow", reason: "oom_kill", urgent: true })` right there and then run the step again on the bigger box.

If the bridge is down, `controller.poll(sandboxId)` reads the agent's status file through boat's command API. A heartbeat that already exists could call it.

## Hooks: how a turn survives a resize

A grow in the middle of a turn ends the harness, the bridge and the command that was running. Files survive, and that includes the harness's own session files under the home folder. So the turn can continue, as long as the Worker knows what was in flight and starts things again in the right order.

```ts
hooks() {
  return {
    beforeStop: async ({ sandboxId, from, to, reason }) => {
      // 1. Tell the bridge. It stops handing new tool calls to the harness, asks the harness to
      //    interrupt so the session is flushed to disk, and reports the session id, the turn id
      //    and the command that was running.
      const inFlight = await this.bridge.prepareForResize({ from, to, reason });
      // 2. Keep that in the object's storage. The bridge will not be there to ask later.
      await this.ctx.storage.put("resize:inFlight", inFlight);
      // 3. Show it. The worker's row says "Growing to 8 GB", not "disconnected".
      await this.setStatus("resizing", { from, to, reason });
    },

    afterResume: async ({ sandboxId, from, to, resized }) => {
      // 4. Start the bridge the way Dorks starts it after any resume.
      await this.startBridge(sandboxId);
      // 5. Restart the services Dorks manages in the box (previews, dev servers).
      await this.bridge.restartManagedServices();
      // 6. Resume the same agent session and tell it what happened.
      const inFlight = await this.ctx.storage.get("resize:inFlight");
      if (inFlight?.turnId) {
        await this.bridge.resumeTurn(inFlight.sessionId, resized
          ? `The box ran out of memory while running \`${inFlight.command}\` and was moved from ${from} to ${to}. ` +
            `That command did not finish and every process was restarted. Files are intact. Run it again and continue.`
          : `The box ran out of memory while running \`${inFlight.command}\`. A bigger box was not available, so it was ` +
            `restarted on ${from}. Every process was restarted. Try a lighter way to do this step.`);
      }
      await this.ctx.storage.delete("resize:inFlight");
      await this.setStatus("running");
    },

    onAbort: async ({ why }) => {
      // The stop never happened. Let the harness carry on where it was.
      await this.bridge.cancelResize(why);
      await this.ctx.storage.delete("resize:inFlight");
      await this.setStatus("running");
    },

    // A shrink restarts everything too, so only do it when nothing is going on.
    canShrink: async () => !(await this.turnInFlight()) && !(await this.previewOpen()),
  };
}
```

Notes on these.

The message in step 6 matters as much as the resize. Without it the agent sees a dead command and may decide the task failed. With it the agent knows the cause is gone and what to repeat.

`resized: false` is the case where boat refused the bigger size at the last moment and theseus brought the box back on its old size. The work was still interrupted, so the session still has to be resumed.

`canShrink` is why Dorks should shrink between turns only. theseus's own idle rule (15 minutes of low memory and CPU) does not know that a user is looking at a preview.

I set `inBoxHooks: false` in the sketch because the bridge does the checkpoint work. If some of it is easier as a script in the box, leave the option on and put executables in `/etc/theseus/hooks/checkpoint.d` and `resume.d`; both kinds of hook run.

Making the bridge an enabled systemd service would remove step 4: boat starts enabled services again on every resume. It would also make the bridge come back after an auto-stop and a manual resume, which I assume the Worker handles today.

### Pausing the heavy process

The config above turns `freeze` on, and I think Dorks is a good fit for it. The heavy processes in a worker box are batch jobs (installs, typechecks, test runs), and each command the harness runs has its own process group, so the agent pauses the test run and leaves the harness and the bridge alone. The `protect` list names them anyway; it is matched against the program on the command line as well as the process name, because every Node program shows up as `MainThread`.

What the pause buys is order. The kernel does not get to kill the bridge or the harness instead of the test run, and `prepareForResize` talks to a bridge that still answers. It does not save the test run, which ends with the old machine.

## The size setting

Today the owner picks one size per build. With theseus that setting becomes the floor, and a second, optional setting is the ceiling.

| Owner's setting | `minSize` | `maxSize` |
| - | - | - |
| Size `small`, no ceiling set | `small` | `default` |
| Size `default`, no ceiling set | `default` | `default`, so the box never resizes |
| Size `small`, "may grow to `large`" | `small` | `large` |
| Autoscaling off | the size | the size |

```ts
policyFor(sandboxId: string): PolicyInput {
  const build = this.build;                      // the owner's settings for this box's build
  const floor = build.size;                      // "small" | "default" | "large" | "xlarge"
  const ceiling = !build.autoscale ? floor : build.maxSize ?? (floor === "small" ? "default" : floor);
  return {
    minSize: floor,
    maxSize: ceiling,
    dryRun: build.autoscale === "report-only",
    startReserve: 50,
    freeze: { enabled: true, protect: DORKS_PROTECT },
  };
}
```

The default ceiling for a `small` build is `default`, one step up. `large` and `xlarge` cost more and need a bigger boat plan, so the owner has to choose them. If they choose `large` on a plan that does not have it, theseus reads that from boat's `/limits` and refuses the grow before it stops anything; the settings page can call `controller.status()` and show boat's own reason next to the option.

If the owner raises the floor, existing boxes are below it. Call `controller.grow(sandboxId, { want: floor })` at the next turn boundary.

`startReserve: 50` is higher than theseus's default of 10 on purpose. Every resize costs one boat start, and starts are shared by the whole account: on the $20 plan there are 60 an hour and 200 a day for every create, resume and resize together. The reserve keeps autoscaling from using the starts that new workers need. Each box also has its own budget of 12 resizes per 24 hours.

## Rolling it out

1. Ship with `dryRun: true` for every build. Log `onEvent`. After a week the log says how often boxes would have grown, for which reasons, and how many starts that would have cost.
2. Turn it on for builds on `small`, with the ceiling at `default`.
3. Add the ceiling setting to the build page.

## What is not known yet

I could not run theseus against the real boat API, because I had no key. Before step 2 someone should grow and shrink one throwaway box by hand (`theseus grow <id>`, `theseus shrink <id>`) and write down:

- How long a stop takes and how long the resume takes, on a box the size of a real worker's.
- That the bridge comes back after a resume onto a different size the same way it does after a normal resume.
- That boat's error bodies for a refused size and a full start limit match what theseus expects (`machine_class_plan_required`, `type_too_small`, `rate_limited` with `Retry-After`).
