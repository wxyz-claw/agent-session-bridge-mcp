# Task contract

## Transport

The server implements the [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) with the [2025-11-25 lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) and [tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). Send one UTF-8 JSON-RPC 2.0 object per newline, at most 65,536 bytes before the newline. Send `initialize` with protocol version, capabilities and client info. Check the returned version, then send `notifications/initialized`. Requests use a string or safe integer ID. The server supports `ping`, `tools/list` and `tools/call`. Close stdin to stop it. There are no batch requests, server-initiated calls, HTTP endpoints or optional MCP Tasks capabilities.

Each tool returns one text item containing JSON. Only the nine rows marked “both” are exposed via MCP. A tool failure returns `isError: true` and a JSON error code. An unknown tool returns a JSON-RPC parameter error. The CLI prints JSON on stdout on success and a code on stderr with nonzero exit on failure. Diagnostics never contain raw arguments.

| Command | Interface | Arguments | Success |
| --- | --- | --- | --- |
| `task_start` | both | `operation, workspace, driver, input[, steps, model]` | Pending task receipt |
| `task_continue` | both | `operation, id, input[, model]` | Pending task linked to the latest session task |
| `session_read` | both | `id[, after]` | `{sessionId, latestId, tasks, next}`, five tasks per page in creation order |
| `task_wait` | both | `id[, timeout]` | `{task, timedOut}`, timeout 0–30,000 ms, default 5,000 |
| `task_status` | both | `id` | `{task}` with current state |
| `task_list` | both | optional `after` | `{tasks, next}` in creation order, up to ten items. Use `next` as `after` until null |
| `task_step` | both | `operation, id` | Receipt for one tick |
| `task_cancel` | both | `operation, id` | Cancellation request receipt |
| `operation_status` | both | `operation` | Original committed action and snapshot |
| `task_decide` | operator CLI | `operation, id, decision` | Approval or denial receipt |
| `task_run` | operator CLI | `operation, id[, port, timeout]` and separate `--codex ABSOLUTE_PATH` | Launch receipt and current snapshot |
| `task_recover` | operator CLI | `operation, id` | Expired launch reconciliation receipt |

Use `agent-session-bridge-mcp call TOOL JSON --state DIR [--owner NAME]`. CLI and stdio default to owner `local`. For trusted embedded use, import `Bridge` from `agent-session-bridge-mcp`, instantiate `new Bridge({ directory, owner, defaultModel })`, then use `await bridge.call(name, args)` (only waits are asynchronous) and operator `decide(args)`, `await bridge.run(args, binary)` and `recover(args)`. Keep the database open until all waits and local workers settle. Omit `directory` for an ephemeral in-memory store. Always call `close()`.

Owner, operation and workspace are case-sensitive labels matching `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`. Use the exact returned task UUID as `id`. Input must be a well-formed string of 1–512 Unicode code points for simulations or 1–8,192 for Codex, without NUL. Simulation steps are an integer from 1 through 20, default 1. Codex requires one step. An optional model label must match `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$`. Simulations reject a model. Unknown fields are rejected. The CLI and launcher select the owner. A tool argument cannot override it.

## Configured operator commands

`init` creates a new private project binding. The generated server arguments require this binding and its existing database. `config` prints the host entry without creating missing state. A command-line lookup of a missing store fails with `state_not_found`. The low-level `serve` and `task_start` interfaces can still initialize unconfigured state.

Use either `--port NUMBER` (default 11434) or `--chatgpt-home DIR` at initialization. Local profiles use format 1. Online profiles use format 2 with a null port. Run the local command `check-login --state DIR` before connecting the online host. It pins a salted identity comparison on first success and returns `{"state":"ready","provider":"openai","turnSubmitted":false}`. Neither the login path nor raw account fields appear in receipts. Online tasks include a route fingerprint. A route mismatch blocks launch and continuation with `session_endpoint_changed`. See [the login contract](codex.md#dedicated-login) for limitations. Database schema 3 is unchanged.

In a configured project use `review`, `approve` and `deny` for native tasks. These commands are local only. `wrong_project` rejects a different workspace. `project_override` rejects runtime flags or a different owner. `unsafe_file` rejects a disallowed attachment. `review_required` means the supplied digest or action cannot authorize this launch. After `check_task_status`, read the current record. The approval digest binds the new prompt, optional file text, model selection, prior turn, project, binary path and local port or online login directory. It cannot certify the executable or listener identity. The database records the digest, the proposal and any returned answer. The CLI and endpoint can retain the full input.

## Codex transitions

See the [operator guide](codex.md) for setup. Each approved launch uses a separate process. Disk-backed sessions have a persistent home, work directory and thread. Online sessions share the CLI login directory while retaining independent thread IDs. In-memory launches use a temporary directory and an ephemeral thread. Multiple independent native sessions can share a workspace label. The simulation concurrency limits below do not apply.

| From | Trigger | To |
| --- | --- | --- |
| new | start or continue | pending |
| pending | decision | approved or denied |
| approved | operator dispatch commits | preparing |
| pending, approved or preparing | cancel before submission | cancelled |
| preparing | commit intent to send one turn | active |
| preparing | setup failure or expired recovery | failed |
| active | deadline expires before the send | failed |
| active | request an interrupt | cancelling |
| active or cancelling | matching terminal event | completed, failed, cancelled or interrupted |
| active or cancelling | missing confirmation, lost process or expired recovery | unknown |

Each disk-backed Codex proposal has a `sessionId`. Read the session by any member task ID, including pending and denied proposals. Pass the returned `next` as `after` to page. A continuation requires the terminal head and obtains the next position in the same write transaction. It inherits the previous proposal’s model unless specified. The initial model comes from the request, then `--default-model`, then the runtime. The actual model is recorded at submission. A replay uses its original selection.

A follow-up requires a known native turn and terminal observation. Denied or withdrawn proposals and confirmed pre-send timeouts retain any earlier resumable turn. A new proposal and approval are still required. The launcher compares the last native turn and status again before resuming. `historyVerified` indicates whether a terminal event was also read back before closing. A missing or mismatched history fails setup. An unknown outcome blocks the session. Never use an unrelated thread as a substitute.

A wait returns on terminal state or timeout and polls at intervals of up to 200 ms. At most 16 waits can be outstanding per stdio connection. Cancelling a wait with `notifications/cancelled` stops that wait. Reconnect with the task ID to resume observing. The host can still issue other requests while a wait is pending.

One operator supplies the binary path, local port (default 11434) and timeout (500–1,800,000 ms, default 120,000). An operation binds those values, including a digest of the path, to one task. Use a trusted executable that remains unchanged. The launch receipt records `preparing`. Its `current` sibling contains the latest snapshot as of the response. A retry can return while the first worker is still running. Review `task_status` for `threadId` and `turnId` when available, final result and any stable failure reason. A second launch with a new operation is rejected.

The driver commits `active` immediately before sending. A crash in that gap can yield `unknown` even if nothing reached the runtime. Cancellation after this point requests an interrupt once the turn ID is known. Only a matching interruption confirms cancellation. Independent timeout interruption is `interrupted`. Completion may still win. A missing final answer is reported as a failed task. If two seconds pass without a terminal notification after timeout or an interrupt request, the worker reports `unknown`. Closing a child cannot prove a model stopped. Status and receipt reads never dispatch, recover or retry anything.

If the operator process disappears, `task_recover` can close an in-flight record only after `recoverAfter`, five seconds past its launch deadline. Verify that the process stopped first. The deadline only checks the wall clock. A stale completion cannot replace recovered state. Never automatically resubmit uncertain work. A JSON-RPC cancel notification does not cancel a task. Use `task_cancel`.

## Simulation transitions and admission

| From | Trigger | To |
| --- | --- | --- |
| new | start | pending |
| pending | decision `approve` and capacity available | running |
| pending | decision `deny` | denied |
| pending or running | cancel | cancelled |
| running | nonfinal tick | running |
| running | final tick | completed or failed |

A task stores `id, workspace, driver, input, steps, state, progress, result`. Input and settings remain immutable. Progress starts at zero. The final tick of `echo` returns its input, `word-count` counts whitespace-delimited tokens, and `fail` returns `simulated_failure`. Otherwise result is null. Terminal states never change. Cancellation is immediate because simulations have no external worker.

At most two simulations may be running per database, with one per workspace across all owners. Pending tasks use no slot. Busy approval leaves the task pending until the operator decides again. No automatic resumption, timeouts, reaping or background dispatch occur. A running task retains its slot across restart. Inspect or cancel it explicitly. Calls serialize on SQLite writes, including across processes. Parallelism here measures admitted tasks.

## Idempotency and recovery

A committed mutation includes `{operation, action, task, replayed}`. Within one owner, the operation key is shared across all mutations. The request includes the command and normalized arguments, including defaults. Identical retries return the original task snapshot with `replayed: true`. Changing the command, task or payload under that key yields `operation_conflict`. Rejections leave no receipt. Reserve a distinct operation key for each intended tick and decision.

SQLite commits the task and receipt together before returning success. The store uses a three-second lock timeout. If a process stops or a write response is lost, reconnect to the same directory and owner, then query `operation_status` with the old key. If absent, retry the identical request with that key. An in-flight writer may still commit. Never invent a fresh operation to resolve uncertainty. Query `task_status` for current state. Listing is a live traversal, so new tasks can appear on later pages.

| Code | Next action |
| --- | --- |
| `invalid_argument`, `invalid_owner`, `invalid_binary`, `usage` | Correct the schema or command syntax |
| `not_found` | Check the exact namespace and ID. Other namespaces also return this code |
| `not_pending`, `not_running`, `not_approved`, `terminal`, `cancel_pending` | Inspect status before acting |
| `not_expired`, `not_in_flight` | Inspect the deadline, worker and current state before recovery |
| `workspace_busy`, `capacity` | Wait for a release, inspect the request again, then decide explicitly |
| `operation_conflict` | Inspect the receipt and distinguish a retry from a new intent |
| `stale_parent`, `session_busy` | Read the session again and wait for the current head |
| `session_uncertain` | Inspect effects independently. No automatic continuation is available |
| `session_endpoint_changed` | Verify the original service and use the original port |
| `not_persistent`, `no_history` | No resumable native turn is available |
| `ambiguous_state`, `unsafe_state`, `invalid_state`, `incompatible_state` | Check directory ownership, permissions and format. Leave unrelated databases alone |
| Storage or I/O error | Resolve local disk or lock issues and check the receipt before retrying |

For a new installation choose a private directory outside the checkout on a local POSIX filesystem. Keep existing version 3 state at its original absolute path. The new filename does not automatically import state from an earlier working title. Keep old state separate and reconcile outstanding tasks before switching. Keep the entire directory together at its original absolute path. The runtime verifies its working directory. Losing this directory also loses the replay ledger. There is no cleanup or retention limit. Stop old clients before upgrading. Back up the whole directory first. Opening a version 1 or 2 database migrates to version 3 transactionally, retaining receipts. Old tasks do not acquire a native history. A single existing `runbridge.sqlite` remains in place. New stores use `agent-session-bridge-mcp.sqlite`. Opening a directory with both fails. Use a matching backup to roll back the format.

## Design boundary

Pure simulation ticks run inside SQLite transactions. Native I/O runs outside them. Store admission and submission boundaries separately, keep runtime IDs and never replay an ambiguous launch automatically.
