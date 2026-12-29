# Control decisions and regression checks

If a launch reply goes missing, look up its receipt with `operation_status` in the same store. Read `task_status` for the current outcome. The launch receipt can still say `preparing` after the task has finished. Writing a reply does not prove that the client received it. Reconnect and read the receipt before deciding whether to retry.

## Decisions

### Keep decisions separate from effects

The [control core](../core/index.cjs) evaluates records and policies supplied by its caller. The [bridge](../src/bridge.js) owns SQLite transactions and the [runtime adapter](../src/codex.js) owns the subprocess. This makes the rules testable without a model. An adapter still has to establish identity, persist state and validate runtime observations.

### Commit the receipt with the transition

Within an owner’s namespace, a matching operation key and normalized request return the original receipt. Reusing that key for a changed request raises `operation_conflict`. A failed receipt write rolls back the task change.

The bridge records `preparing` before launch and `active` immediately before sending the turn. A crash after the second commit can leave the submission uncertain even if the process never sent the message. After the recovery deadline, operator recovery records `failed` for a lost preparation and `unknown` for a lost active or cancelling attempt. Inspect possible effects before proposing more work.

### Require an operator decision for each turn

The MCP client can propose and cancel work. The operator approves and launches each Codex turn separately. A delayed worker can update only the matching attempt in an allowed state. Owner labels scope records within a trusted installation. They do not authenticate callers.

Simulations reserve one slot per workspace and at most two per database. Independent Codex sessions use separate directories and can share a label. The operator must budget local runtime capacity. The core also models pairs, shared access and readers for adapters with explicit sharing policies.

### Settle on the matching turn

Stopping a wait leaves the task alone. Acknowledging an interrupt leaves the result open. The adapter checks both thread and turn IDs, including for events received before the start reply. A matching completion can win the race with cancellation. Once it arrives, a late cancellation cannot replace the pending history check with an interrupt. A completed turn without usable final text is a task failure.

The core can reconcile multiple observations of the same run. Failure outranks interruption, which outranks completion. The Codex adapter takes the first matching terminal event. It tracks history verification separately.

### Continue only from the latest task

For a session saved on disk, `task_continue` requires its latest task as the parent. Each continuation creates a new pending task. A denied proposal stays in the list without adding a runtime turn. Read `latestId` from `session_read` to find the latest task. If a deadline expires after the local claim but before sending, the next proposal can use the preceding native turn. An uncertain outcome blocks continuation.

The bridge checks that the port is unchanged. Before resuming the thread, the adapter compares the prior turn ID and status with the latest entry in runtime history. This extra read prevents a stale local view from silently selecting another turn.

### Bind project context at the operator terminal

A host may request a review using an alias. The terminal alone can select one bounded text file. The review digest covers the new prompt plus its destination and session reference. The launcher checks the digest before consent and passes the same in-memory text to the runtime. The project root never becomes the working directory. There is no background approval service. A person controlling the OS account controls the files and commands.

### Keep online account selection with the operator

The CLI can [load a dotenv file before initialization](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/arg0/src/lib.rs#L272-L284). An effective configuration check alone would arrive too late. Use a separate login directory, check it before launch, minimize the environment and require the built-in provider. The [packaged defaults](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/config/defaults.toml) contain a ChatGPT base URL even on an empty installation. Require its exact value and reject overrides. First use pins an observable login fingerprint. Both the history lookup and turn submission depend on a matching identity. Keep the login path and account fields out of task records.

Read-only mode can permit filesystem reads. The pinned experimental API lets us request an empty execution environment list on [new threads](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L145-L153) and [every turn](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L234-L241), including after resume. This is additional protection within a trusted installation.

## Regression map

Run `npm test` from the checkout. The runtime tests use a synthetic subprocess.

| Check | What to look for |
|---|---|
| [Lifecycle](../test/lifecycle.test.js) | Restarted retries, changed requests, owner-scoped cursors, rollback and concurrent admission |
| [Runtime](../test/runtime.test.js) | Single launch on retry, permission denial, early events and cancellation races |
| [Recovery](../test/recovery.test.js) | Worker loss after submission and receipts across a store upgrade |
| [Transport](../test/stdio.test.js) | Operator boundary, cancellation of a wait and progress under backpressure |
| [Core](../test/core.test.js) | Replay windows, stale claims, evidence order, recovery choices, alias collisions and overlapping workspaces |
| [Project](../test/project.test.js) | Generated host command, missing state, approval interruption, changed context, path restrictions and fresh consent |
| [Installed client](../src/smoke.js) | Offline stdio discovery, operator isolation, reconnect and receipts |
| [Account checks](../test/account.test.js) | Simulated login, changed identity, startup guard, route pinning, new consent, no account details in receipts |
| [Empty login](../scripts/verify-no-login.js) | Installed bridge and signed-out official CLI, repeated denial before model use |
| [Native concurrency](../scripts/verify-parallel.js) | Two isolated real processes, complete one, interrupt one, then check both launch receipts |
| [Sessions](../test/session.test.js) | Resume after restart, fresh approval, stale parents, port and history mismatches, owner and cursor scope |

[Hosted CI](../.github/workflows/ci.yml) also runs the demo, a fixed in-memory [benchmark](../scripts/bench.js), and offline install checks for the [core](../scripts/pack-core.js) and [CLI](../scripts/consumer.js). The benchmark checks page counts, ordering and replay. Its timings describe local simulation work.

## When to revisit

- Before sharing working directories, test filesystem aliases and late writes by a previous owner. The core compares paths without resolving symlinks.
- Before enabling receipt expiry in the bridge, define how callers inspect an expired operation safely. The core already recognizes retry deadlines.
- Before claiming runtime compatibility, exercise the installed CLI and selected model with disposable state and synthetic input. Record the versions and observed outcome separately from offline CI.
