# How Dorks uses theseus

Dorks runs each worker in its own boat sandbox and uses theseus so that a box starts on its build's size and grows when a step runs short of memory. An earlier version of this page was a proposal written without the Dorks source. This one describes what Dorks ships, in [handlemotion/dorks](https://github.com/handlemotion/dorks) (`docs/resize.md` there has the Dorks side in full).

## The shape

| Part | Where | What it does |
| - | - | - |
| Controller | The Dorks cloud Worker, which holds the team's boat API key | Decides whether a resize may happen, then stops and resumes the box |
| Sampler and decision engine | Inside the bridge process in the box | Watch memory, ask for a resize |
| Hooks | The Worker and the bridge | Save the turn before the stop, carry it on after the resume |

The boat key stays in the Worker. The box never sees it.

## What differs from the proposal

### The library is vendored

`@dorks/core` is published to npm from a public repository, and theseus is private and unpublished, so a git dependency would not install for anyone outside the team. Dorks keeps a copy of `src/` (without `src/node` and the CLI) in `packages/core/src/theseus`, with the commit it came from in each file's first line. Issue #5 tracks publishing it.

### There is no Durable Object

The Worker runs on D1 and a job queue. A resize is one job kind, `resize`, with its own generation. The job calls `controller.request` once and then `controller.advance` step by step, and can be retried or picked up by the Queue backup: a lease row in D1 keeps two runners apart, and `settle` is not needed because the job reads the stored record each step. The `StateStore` is a D1 table keyed like theseus's own keys (`sandbox:<id>`).

### The agent is not a systemd service

The bridge already runs in every box and already has an authenticated channel to the Worker, so it runs theseus's `Sampler` and `step` in its own process and sends requests over its rpc route. Nothing is installed in the image, and `inBoxHooks` is `false`. The `theseus agent` and `theseus-hook` binaries are unused.

### The policy comes from the build

`minSize` is the build's size. `maxSize` is one size up unless the build says otherwise, capped by `limitsView` of `GET /limits`. Dorks sets `maxResizesPerDay: 8`, `cooldownSec: 120`, `startReserve: 10` and `payForStarts: false`.

### Shrinking is not theseus's job here

Dorks never shrinks a box mid-turn. A worker's box is stopped when the worker sleeps anyway, so the Worker resumes a sleeping box on the build's size at the next wake, which costs no extra start. `shrink.afterIdleMin` is set to a day so the controller never proposes it.

### Requests are checked before they are accepted

The Worker calls `request({dryRun: true})` to answer the bridge at once (`resizing` or `refused` with the reason), marks the session, and only then queues the job that makes the real request.

## Hooks: how a turn survives a resize

- `beforeStop`: the Worker sends the bridge a `checkpoint` command and waits up to 8 seconds (3 when the request was urgent) for its answer. The bridge writes the agent session id, the turn's last text and any held command to a file in its state directory.
- `afterResume` with `sameMachine: true` (boat handed back the machine, or refused the new size): the Worker sends `restore` and the bridge drops the checkpoint. Nothing restarted.
- `afterResume` on a new machine: the Worker starts the bridge, which finds the checkpoint on disk, resumes the agent session and sends it a note that the machine moved and which command to run again. If no checkpoint was saved, the Worker says so in its configure answer and the bridge sends the note anyway.
- `onAbort`: same as the same-machine case.

The known heavy steps (installs, typechecks, test suites, builds, headless browsers) do not wait for pressure. The bridge's Claude Code `PreToolUse` hook sees the command, asks for a box with at least 8 GB (`minMemoryGB`) and holds the command until the machine has moved. This replaces `theseus run --min-gb`, which would need the boat key in the box.

## Measured through Dorks

Real boat, $20 plan, December 2026, three runs of Dorks's `apps/cloud/scripts/resize-e2e.mjs`:

| Step | Time |
| - | - |
| Checkpoint written after the request | 0.7 to 1.1 s |
| Request to the box ready on `default` | 8.8 to 14.6 s |
| Bridge start to ready on the new machine | 1.6 to 2.1 s |
| Wake of a sleeping box on `small` again | 3.3 to 4.8 s |

In each run the agent's turn carried on without a user message and a message sent during the resize was answered after it.

## Still open

- `rate_limited` with Retry-After, `type_too_small` and a stop boat cannot finish have not been seen against real boat, through Dorks or directly.
- The end-to-end run starts the bridge on the test machine. A bridge baked into a Dorks base snapshot restoring a turn in its own box needs a new snapshot.
- Codex and Antigravity have no command hook in the bridge, so they grow on pressure only.
