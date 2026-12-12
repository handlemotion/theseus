# theseus

theseus is an autoscaler for [boat.dev](https://boat.dev) sandboxes. A sandbox starts on boat's `small` size (2 vCPU, 4 GB, $0.018/h), moves to a bigger size when it runs out of memory, and moves back when it has been idle for a while.

boat cannot resize a running machine. The only way to change size is to stop the sandbox and resume it with a different `type`, which puts the same disk on a new machine. theseus does exactly that, and tries to make it painless: it decides when, checks first that the resume will be accepted, runs your hooks before and after, and never leaves a sandbox stopped if it can help it.

It has two halves. An agent inside the sandbox watches memory and asks for a resize. A controller outside the sandbox holds the boat API key and does the stop and resume, because a stopped machine cannot resume itself.

## Two-minute setup

You need Node 20 or later and a boat API key. theseus is not on npm yet, so it is built from this repository. The key is read from `BOAT_API_KEY` and nowhere else; theseus never writes or logs it.

```bash
git clone https://github.com/handlemotion/theseus && cd theseus
npm install && npm run build && npm install -g .
export BOAT_API_KEY=boat_...             # boat api-key create theseus --preset ci

theseus install bx_abc12345 --dry-run    # put the agent in the sandbox
theseus watch bx_abc12345 --dry-run      # be the controller; leave this running
```

`theseus install` copies one file into the sandbox and starts it as a systemd service; `sudo theseus setup --remove` inside the sandbox takes it out again. On a boat `default` sandbox the agent used 61 MB of memory.

With `--dry-run` both halves only report what they would do. Watch it for a day, then run the two commands again without the flag. `theseus status bx_abc12345` shows the size, the sizes your plan allows, how many starts you have left, and the last resizes.

`theseus watch` polls the sandbox over the boat API every 5 seconds, so it needs no public URL and runs on a laptop, a small server or a CI runner. For something that reacts faster and survives restarts, see [Running the controller](#running-the-controller).

## By hand

```bash
theseus grow bx_abc12345                 # one size up
theseus grow bx_abc12345 --to large      # straight to a size
theseus shrink bx_abc12345
theseus run bx_abc12345 --min-gb 8 -- npm test
```

`theseus run` grows the sandbox if it has less than 8 GB, runs the command there, prints its output, goes back to the size it started on, and exits with the command's exit code.

Inside the sandbox the same commands work without an id. They ask the controller, since the sandbox has no key of its own:

```bash
theseus status                           # what the agent sees and what it would do
theseus grow                             # ask for one size up
theseus run --min-gb 8 -- npm test       # queued, then run on the bigger machine
theseus hold 45                          # no shrinking for 45 minutes
```

## How a resize goes

1. The controller reads `GET /limits` and the sandbox, and decides whether the resize may happen: is the target size in your plan, is the sandbox inside its cooldown and daily budget, are there enough starts left. If not, nothing is touched.
2. Checkpoint. Your hook scripts in `/etc/theseus/hooks/checkpoint.d` run inside the sandbox, then `sync`.
3. Stop. boat saves the disk and removes the machine. theseus waits until boat reports the sandbox stopped.
4. Resume on the new size. If boat refuses that size, theseus resumes on the old size instead. If boat says to wait (start limit, no machine free), it waits and tries again.
5. When the sandbox is ready, the hooks in `/etc/theseus/hooks/resume.d` run.

Each step is saved before it starts. If the controller dies halfway, the next `theseus watch` or `theseus serve` picks the resize up where it stopped.

On real boat a resize takes 8 to 16 seconds. Measured on 2026-12-12 on a sandbox with 22 GB on its disk, eight resizes between `small`, `default` and `large`: the stop took 3 to 12 seconds (the disk is saved in that time), the resume onto the new size 3 to 4 seconds, and the first command ran on the new machine within 100 ms of boat reporting it ready. See [What has been tested](#what-has-been-tested).

## What survives a resize

A resize is a reboot onto a different machine. boat's docs say so plainly, and theseus cannot change it.

| | After a resize |
| - | - |
| Files in `/home/user`, folders you made at `/`, your changes in `/etc`, `/usr`, `/opt`, `/var`, `/root`, `/srv` | Kept |
| Installed packages, enabled systemd services, Docker containers and named volumes | Kept. Enabled services start again, one-shot units included |
| Running processes, memory, open terminals, SSH sessions | Gone |
| `/tmp`, `/var/tmp`, `~/.cache`, the journal, the Docker build cache | Gone |
| IP address and hostname | New. Public URLs from `boat host` stay the same |
| The auto-stop clock | Starts again from the resume, with the same TTL |

So a process comes back only if something starts it: a systemd service, a hook in `resume.d`, or `theseus run`, which records the command and starts it again from the beginning on the new machine. Nothing carries a process's memory across. A test run that was 80% done starts over.

There is one exception, and it matters when a resize falls back. A resume that asks for no new size (or for the size the sandbox already had) gets the machine it was on, with every process still running, as if it had been paused for the stop. boat did this every time I tried, also two minutes after the stop, and did not count it as a start. So when the bigger size is refused and theseus resumes on the old one, nothing was lost and nothing must be started twice: theseus runs `abort.d` instead of `resume.d`, and the `afterResume` hook gets `sameMachine: true`.

One boat detail matters for databases. A normal stop saves files whose size or time changed, and a database that writes through `mmap` can come back corrupt. Set `exactStop` to `true` if the sandbox runs SQLite or similar under load; boat then freezes programs and saves every file exactly. It is a few seconds slower and boat keeps the setting for later stops.

## Hooks

Hooks are executables in three folders inside the sandbox, run in name order:

| Folder | When | Use it to |
| - | - | - |
| `/etc/theseus/hooks/checkpoint.d` | Before the stop | Save state, close a browser, tell a job to pause |
| `/etc/theseus/hooks/resume.d` | On the new machine | Start work again |
| `/etc/theseus/hooks/abort.d` | The resize was cancelled and the machine is still the same | Undo what checkpoint did |

Each script gets `THESEUS_DIRECTION` (`grow` or `shrink`), `THESEUS_FROM`, `THESEUS_TO`, `THESEUS_REASON`, `THESEUS_OP_ID` and `THESEUS_STATE_DIR` (a folder on the disk that survives). Resume hooks also get `THESEUS_RESIZED` (`0` if the sandbox came back on its old size). A script owned by a normal user runs as that user. One script gets 30 seconds and all of them together 60.

A checkpoint hook that exits with code 75 says "not now", and the resize is cancelled. That is ignored when the resize is urgent, because the machine is about to lose the process anyway.

```bash
# /etc/theseus/hooks/resume.d/10-dev-server
#!/bin/sh
cd /home/user/app && nohup npm run dev >/home/user/dev.log 2>&1 &
```

A host app that is the controller can use functions instead of scripts; see [As a library](#as-a-library).

## When it grows and shrinks

On boat, "memory" means the memory of `user.slice`. boat puts everything a user runs there (SSH sessions, commands from the API and their children) and limits it to the machine's RAM minus about 512 MB, with no swap: 3399 MB on `small`, 7424 MB on `default`. A process that crosses the limit is killed while `/proc/meminfo` still shows 15% of RAM available and the swap file unused, so the machine's own numbers never reach a threshold in time. The agent reads the slice's limit and counts whichever is tighter, the machine or the slice (`source.limitCgroup`, default `/sys/fs/cgroup/user.slice`; on a machine where that slice has no limit nothing changes).

The agent samples every 2 seconds, and every half second once memory is tight. It asks to grow when one of these is true:

- The kernel OOM killer fired on the machine. This is the floor: whatever else fails, the retry runs on a bigger machine.
- At the rate memory is going, RAM and swap run out within 15 seconds, and less than 20% of RAM is available.
- `MemAvailable` is at or below 10% and a quarter of swap is in use, for 10 seconds.
- Memory PSI is high (`some` at 25% or `full` at 10%, avg10) for 10 seconds while less than 30% of RAM is available.

I added the second rule after recording real traces. On a machine with fast swap, memory PSI stays under 1% until the moment the kernel kills something (`test/traces/oom-ramp.jsonl`), so PSI alone would have reacted to nothing. The rate rule asked for the bigger machine 10 seconds before the kill on that trace.

It asks to shrink when all of this has held for 15 minutes without a break: memory in use (swap included) fits in 60% of the smaller size, memory PSI is near zero, busy CPU fits in 60% of the smaller size's vCPUs, and nothing holds the size (`theseus hold`, a running `theseus run` job, or your `canShrink` function).

Three things keep it from flapping. The grow and shrink thresholds are far apart (grow near 90% of 4 GB, shrink only under 2.3 GB). There is a cooldown of 5 minutes between resizes, which only a second grow or an urgent grow may skip. And every sandbox has a budget of 12 resizes per 24 hours.

CPU pressure does not grow the machine unless you turn `grow.cpu.enabled` on. A resize ends the job that causes the pressure, and a CPU-bound job would have finished by itself.

### Pausing before the kill

With `freeze.enabled`, the agent pauses (SIGSTOP) the process group that holds the most memory when the kill looks seconds away, then asks for an urgent grow. This buys less than it sounds like:

- The paused process does not continue on the bigger machine. boat does not carry memory across a size change, so there is no SIGCONT after the resize. The process ends with the old machine like everything else.
- What the pause does is stop the allocation. The kernel then does not get to pick a victim (which might be your editor session or the agent harness instead of the test runner), and the sandbox stays responsive enough for checkpoint hooks to run.
- If no resize comes (the controller says no, or does not answer within `freeze.maxSec`, 120 seconds), the agent sends SIGCONT and the process carries on as before.

The agent never pauses a group that contains a process whose name, or whose program on the command line, starts with an entry of `freeze.protect` (systemd, sshd, boat's own agent, Docker, theseus). Add your own agent harness to that list. A paused process misses heartbeats and timeouts, so leave this off unless the heavy process is a batch job. It is off by default.

## Configuration

One policy, as JSON. The controller takes it from `--policy FILE`, from `THESEUS_POLICY`, or from the library call. The agent reads `/etc/theseus/config.json` (`{ "policy": { ... } }`), which `theseus install` writes. `--min`, `--max` and `--dry-run` are shortcuts for the first three rows.

| Option | Default | Meaning |
| - | - | - |
| `minSize` | `small` | Never shrink below this |
| `maxSize` | `default` | Never grow above this. Bigger sizes cost more and depend on the boat plan, so they are opt-in (on the $20 plan I tested with, `/limits` listed `large` as available and `xlarge` as needing the $100 plan). theseus reads what the plan includes from `/limits` and skips a size it does not have without stopping anything |
| `dryRun` | `false` | Report only. No stop, no resume, no pause |
| `grow.onOomKill` | `true` | Grow after a kernel OOM kill |
| `grow.horizonSec` | `15` | Grow when RAM and swap would run out within this many seconds. `0` turns it off |
| `grow.availablePct` | `10` | "Low memory" means `MemAvailable` at or below this percent |
| `grow.swapUsedPct` | `25` | ...with at least this percent of swap in use |
| `grow.psiSomeAvg10` | `25` | Memory PSI `some` avg10 that counts as pressure |
| `grow.psiFullAvg10` | `10` | Memory PSI `full` avg10 that counts as pressure |
| `grow.psiMaxAvailablePct` | `30` | PSI and OOM kills only count while `MemAvailable` is at or below this. Above it, a memory-limited container is hitting its own limit |
| `grow.sustainSec` | `10` | Low memory or pressure must last this long |
| `grow.cpu.enabled` | `false` | Also grow on CPU pressure |
| `grow.cpu.psiSomeAvg60` | `75` | CPU PSI `some` avg60 that counts |
| `grow.cpu.sustainSec` | `180` | ...for this long |
| `shrink.afterIdleMin` | `15` | Idle minutes before a shrink |
| `shrink.fitPct` | `60` | Memory in use must fit in this percent of the smaller size |
| `shrink.psiSomeAvg60` | `1` | Memory PSI must stay at or below this |
| `shrink.cpuBusyPct` | `60` | Busy CPU must fit in this percent of the smaller size's vCPUs |
| `cooldownSec` | `300` | Minimum gap between two resizes. A grow after a grow, and an urgent grow, skip it |
| `maxResizesPerDay` | `12` | Per sandbox, in any 24 hours. Each resize costs one boat start |
| `startReserve` | `10` | Refuse to resize when the account has fewer included starts than this left in the hour or day |
| `payForStarts` | `false` | Allow a resize whose resume would be a paid extra start ($0.03 to $0.07) |
| `exactStop` | `false` | Ask boat for an exact stop |
| `freeze.enabled` | `false` | Pause the heaviest process group before an OOM kill |
| `freeze.horizonSec` | `5` | Pause when memory would run out within this many seconds |
| `freeze.availablePct` | `4` | Or when this little RAM is left and swap is nearly full |
| `freeze.maxSec` | `120` | Let paused processes run again after this long |
| `freeze.minSharePct` | `25` | Only pause a group that holds this share of the memory in use |
| `freeze.protect` | see `src/policy.ts` | Name prefixes that are never paused |
| `timeouts.checkpointSec` | `60` | All checkpoint hooks together |
| `timeouts.hookSec` | `30` | One hook script |
| `timeouts.stopSec` | `360` | Wait this long for the stop, then cancel it |
| `timeouts.resumeSec` | `300` | Keep trying the new size this long, then fall back to the old one |

The agent's config file also takes `sandboxId`, `sampleSec`, `notify.url` and `notify.secret` (where to send requests), `notify.command` (a shell command that gets each request as JSON on stdin), `source.cgroup` (watch one cgroup instead of the machine) and `source.limitCgroup` (the cgroup whose limit caps the workload; `false` turns that off).

`theseus record --seconds 600 --out trace.jsonl` writes what the agent sees, and `theseus replay trace.jsonl --policy p.json` shows what a policy would have done with it. That is the way to tune thresholds for your workload.

## Running the controller

The controller is whatever holds the API key and calls boat. There are four ways to run it.

`theseus watch <id>...` pulls. It reads the agent's status file through boat's command API and acts on what it finds. Add `--metrics` and it also decides from boat's own 30-second metrics, which works with no agent in the sandbox at all, though it is too slow to get ahead of an OOM kill.

`theseus serve --port 8787` receives. The agent POSTs a signed request (HMAC-SHA256) the moment it wants a resize. Install with `theseus install <id> --url https://your-host` and set `THESEUS_SECRET` on the server to the master secret that command prints. Each sandbox gets its own secret, derived from the master, so a sandbox can ask about itself and about no other.

`worker/` is the same receiver as a Cloudflare Worker, with its state in KV and a cron every minute that finishes what a request could not. A Worker may keep working for 30 seconds after it answers, so a slow resize can leave a sandbox stopped for up to a minute until the cron comes round.

A host app can be the controller itself through the library; see [As a library](#as-a-library). [docs/dorks.md](docs/dorks.md) describes how Dorks does it, with the controller in its cloud Worker's job queue and the sampler inside its bridge.

A sandbox that started with a boat network policy can only call the boat API as itself, and an outbound `deny` policy blocks the POST to your receiver. Pull mode works there, because the controller calls boat and nothing has to leave the sandbox.

## Trust and secrets

The boat API key stays with the controller. It is never copied into a sandbox, and every log line, event and stored record goes through a filter that removes anything shaped like a boat key.

What a sandbox can do is ask. The controller decides, with its own policy: an agent cannot force past the cooldown, the budget or the size limits, and with `theseus serve` or the Worker it cannot ask for a different sandbox.

The agent runs as root inside the sandbox, because it has to read kernel counters and signal other users' processes. On boat the sandbox user has passwordless sudo, so that is no new power. The agent still treats the folder where users drop requests and jobs as untrusted: it does not follow links there, it writes its own files in a folder only root can write to, and a job runs as the user who submitted it.

theseus has no telemetry. It talks to the boat API and to the controller URL you configure.

## As a library

```ts
import { Controller, createBoatClient, kvStore } from "@handlemotion/theseus";

const controller = new Controller({
  boat: createBoatClient({ apiKey: env.BOAT_API_KEY }),   // org: "acme" for an organization wallet
  store: kvStore(env.THESEUS_KV),
  policy: (sandboxId) => ({ minSize: "small", maxSize: "default" }),
  hooks: {
    beforeStop: async ({ sandboxId, to }) => { /* save what the new machine needs */ },
    afterResume: async ({ sandboxId, resized, sameMachine }) => { /* carry on, unless sameMachine: then nothing stopped */ },
    canShrink: ({ sandboxId }) => !isBusy(sandboxId),
  },
  onEvent: (e) => console.log(e.sandboxId, e.message),
});

const reply = await controller.request({ sandboxId, direction: "grow", reason: "oom_kill", urgent: true });
if (reply.action === "resizing") await controller.settle(sandboxId);   // or call advance() from a cron or alarm
```

The main export has no Node APIs in it, so it runs in a Worker, Bun or Deno. The agent and a file store are in `@handlemotion/theseus/node`. The decision engine (`step`) is a pure function over samples, if you want to run it somewhere else.

## What it cannot do

- Resize without a restart. Every resize ends every process in the sandbox.
- Get ahead of a fast allocation. On the recorded trace of 150 MB/s into a 1 GB limit with no swap, the request went out 2 seconds before the kill, which is not enough to stop and resume anything. The OOM kill still triggers the grow, so the second attempt gets the bigger machine.
- Tell a climb that stops at 87% from one that does not. It will sometimes grow a machine that would have been fine (`test/traces/plateau-93.jsonl` is such a case).
- Shrink below the data on the disk. boat's docs give `small` and `default` 51 GB and `large` 111 GB (`df` on real sandboxes showed 79 GB and 147 GB file systems, 22 GB of it the base image). boat refuses a resume onto a size that cannot hold the disk; theseus then resumes on the old size.
- Keep the auto-stop deadline. boat restarts the clock at every resume.
- Recover from a refusal that only a person can fix. If boat will not resume the sandbox at all (unpaid account, revoked key), theseus reports it as stranded and stops trying. `boat resume <id>` after fixing the cause brings it back; the disk is kept for at least 14 days.
- Coordinate several controllers. Two controllers for one sandbox need a store that serializes them (a Durable Object does; plain KV or files do not).

## What has been tested

The decision logic runs against six traces recorded from the kernel on a boat sandbox on 2026-12-12 (`scripts/record-traces.sh`): two real OOM kills, a plateau, build-like bursts, an idle machine, and a container hitting its own limit.

The controller runs against a fake boat API (`test/fake-boat.ts`), an HTTP server written from boat's documentation. Those tests cover the normal grow and shrink, a plan without `large`, a size refused at resume time, a disk too big to shrink, start limits before and during a resize, a stop that boat cannot complete, a stop that never finishes, a controller that dies with the sandbox stopped, dry run, the daily budget, the cooldown, and that the API key never shows up in events, stored state or error messages.

The agent's tests run hook scripts, pause and resume a real process group, start and restart jobs, and replay the traces through the whole agent with a stand-in controller.

I installed the agent with `theseus setup` on a real boat sandbox (the `default` size, in dry-run mode) and used the in-sandbox commands there: `status`, `hold`, `release`, `run`, `jobs` and `grow`. After one idle minute it reported that it would shrink the sandbox to `small` with 1368 MB in use.

`npm run demo` puts it all together on one machine with everything real except boat: a cgroup limited to 1 GB, a job that needs 1.5 GB, the agent, signed requests to the controller, and hook scripts. On 2026-12-12 the agent asked to grow 14 seconds in, paused the job at 17 seconds with 1.2% of RAM left, the kernel killed nothing, and the resume hook started the job again on the doubled limit, where it finished.

### Against real boat

On 2026-12-12 the controller and the agent ran against the real boat API, on one throwaway `small` sandbox (22 GB on disk) that was deleted afterwards. What that showed:

| | Result |
| - | - |
| Grow `small` to `default` | 9.6 s: checkpoint 0.2 s, stop 6.2 s, resume 2.9 s |
| Shrink `default` to `small` | 8.6 s: stop 4.2 s, resume 3.1 s |
| Grow `small` to `large`, shrink `large` to `small` | 7.9 s and 11.5 s |
| `run --min-gb 8` | grew in 12 s, ran the command, shrank back in 11 s |
| All eight resizes | stop 3.3 to 12.5 s, resume 2.8 to 4.1 s, first command within 100 ms of ready |
| What survived | `/home/user`, a folder made at `/`, the enabled services (the agent, and a one-shot unit ran again). Gone: `/tmp`, `~/.cache`, every process, the hostname and IP. The hosted URL and the 30 minute auto-stop TTL stayed; the clock restarted |
| `xlarge` on the $20 plan | refused from `/limits` before anything stopped. With `/limits` hidden from the controller: stopped, boat answered 403 `machine_class_plan_required` (`requiredPlanDollars: 100`), theseus resumed on `small` and got the same machine back with its processes |
| Other answers checked | 409 `sandbox_running_stop_first` for a new size on a running sandbox, 400 `invalid_type`, a second stop while one runs (the same operation again), a stop of a stopped sandbox (200), a resume of a running one (200 `running`) |
| Memory pressure, before the fix | a process growing 40 MB/s was killed with 15% of RAM available and swap unused; the agent asked to grow only after the kill (`test/traces/boat-small-ramp.machine.jsonl`) |
| Memory pressure, after the fix | the same process: the agent asked 15 s ahead, the sandbox was on `default` 11 s later, and nothing was killed (`test/traces/boat-small-ramp.jsonl`) |

Four things differed from what I had written from the docs, and are fixed: the `user.slice` limit above, the same machine coming back on a same-size resume, `large` being part of the $20 plan, and the status codes of a few answers in the fake.

Not seen on real boat, still from the docs alone: `type_too_small` (a shrink from `large` with 22 GB went through), `rate_limited` with `Retry-After` at a full start limit, a stop that boat cannot complete, and an exact stop.

## Development

```bash
npm install
npm run check        # lint, typecheck, tests
npm run build        # dist/theseus.mjs (one file) and dist/lib
```

Tests need Node 22.18 or later, because they run the TypeScript sources directly.

To try things without a boat account, `node scripts/fake-boat-server.ts` serves the stand-in API from the tests on port 8790; point the CLI at it with `BOAT_API_BASE`. `scripts/try-worker.sh`, `scripts/try-hooks.sh` and `scripts/try-install.sh` are the manual checks I ran, and `npm run demo` is the end-to-end run.

MIT licence.
