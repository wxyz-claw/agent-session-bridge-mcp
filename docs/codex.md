# Local Codex sessions

Use this driver for a bounded coding question such as reviewing a snippet, explaining a failing assertion or comparing two proposed changes. Supply the necessary context in the prompt. The runtime starts in an empty directory dedicated to the session. The workspace label is for organizing tasks.

## Requirements

1. Install a trusted official [Codex CLI](https://github.com/openai/codex/releases/tag/rust-v0.173.0) separately. An earlier revision exercised CLI **0.173.0** on macOS against synthetic local responses. This preview still needs end-to-end native validation. The CLI labels App Server experimental. Other builds must meet the same runtime checks.
2. For real inference, run a trusted local server implementing streamed `POST /v1/responses`. The [Codex provider configuration guide](https://developers.openai.com/codex/config-advanced/) documents this interface. For example, a local [Ollama installation supporting Responses](https://docs.ollama.com/api/openai-compatibility) normally listens on port 11434. Choose an already installed local model that supports the requests your Codex version sends. Ensure the server stays local and does not proxy requests or use cloud models. Server compatibility and model quality vary.
3. Use an isolated, trusted machine or container with no sensitive projects, managed integrations or personal data. Review [the security boundary](../SECURITY.md). Verify the CLI path yourself. Never accept an executable path or endpoint from a tool call.

The driver sets a custom provider URL of `http://127.0.0.1:PORT/v1`, with an operator-selected port from 1024 through 65535. It supplies no key, OAuth flow, saved identity, cookie or subscription. A service requiring authentication is unsupported. A refusal may surface as `turn_failed`. Resolve it by choosing a supported local endpoint. Do not paste credentials into prompts. Check your model license and server terms.

## Probe without submitting work

Use the values of `bin` and `state` from the [consumer installation](../README.md#install-from-the-reviewed-source).

```sh
codex_bin="$(command -v codex)"
"$bin" probe local-test --codex "$codex_bin"
```

Omit `local-test` to inspect the CLI’s default model. A successful probe returns `ready` with `turnSubmitted: false`. It initializes the real stdio process, checks effective configuration and creates an ephemeral read-only thread. It sends no turn and cannot establish model availability. The driver validates capabilities instead of requiring an exact executable version.

## Review and run

Use the task ID returned by the host in the README example, or find it with `task_list`. Replace the placeholder with the exact UUID. Keep the state directory and owner identical to the server’s.

```sh
id='replace-with-returned-task-id'
operator_call() { "$bin" call "$1" "$2" --state "$state" --owner sample; }
operator_call task_status "{\"id\":\"$id\"}"
```

Review the immutable prompt, driver, model, owner and workspace. Confirm your endpoint and model are local. Start the MCP server with `--default-model MODEL` to set a default for new Codex proposals. An explicit model takes priority. If neither is configured the CLI selects its own default, which may be unavailable on the local service. If you need to authorize a specific model, require it on the proposal. If the task should be denied, use `"decision":"deny"` in the first command and skip the run. Approval changes the state to `approved`. Only a separate explicit launch dispatches a turn.

```sh
operator_call task_decide "{\"id\":\"$id\",\"operation\":\"permit-review-1\",\"decision\":\"approve\"}"
"$bin" call task_run "{\"id\":\"$id\",\"operation\":\"launch-review-1\",\"port\":11434,\"timeout\":120000}" \
  --state "$state" --owner sample --codex "$codex_bin"
operator_call task_status "{\"id\":\"$id\"}"
```

The launcher runs in the foreground. Leave it running. A host can reconnect independently. Use another terminal and another task ID to run an independent turn, even with the same workspace label. Limit concurrent model work to what your hardware can support. Each session has its own runtime state. The operator launches each turn explicitly.

Read `current.state` from the launch response. CLI success indicates that the control call returned. It does not imply successful inference. The original dispatch receipt remains at `preparing`. Successful results use the last correlated final agent message with a 16,384-code-point cap. `truncated` indicates clipping. Raw protocol traffic, stderr and provider errors are excluded from results.

## Ask a follow-up after reconnecting

With `id` still set to the original task, check the latest task in its session. For a session with only that first completed task, these commands request a second review.

```sh
operator_call session_read "{\"id\":\"$id\"}"
next=$(operator_call task_continue "{\"id\":\"$id\",\"operation\":\"review-2\",\"input\":\"Suggest a minimal test for the empty case.\"}")
id=$(node -p 'JSON.parse(process.argv[1]).task.id' "$next")
operator_call task_status "{\"id\":\"$id\"}"
```

Check the new prompt, model, parent and original context. If you agree, run the two approval and launch commands above with the new ID, fresh keys `permit-review-2` and `launch-review-2`, and the original port. In parallel, the host can call `task_wait` with the new ID and a timeout in milliseconds. If the wait times out, repeat the read. A reconnect to MCP leaves the separate launcher running.

Each process uses the session’s private Codex home. The adapter checks `thread/turns/list`, then calls `thread/resume` with the original thread ID. The local service may receive previous turns again. Protect the whole state directory. A lost or changed history cannot be reconstructed from the clipped task results.

## Stop or recover

Ask the host to call `task_cancel` with the task ID and a new operation. If a turn may already be running, poll through `cancelling`. A cancellation acknowledgment alone cannot establish that the turn stopped. A successful completion can still win. On a lost reply, check `operation_status`, then `task_status`. Never issue another task to resolve an ambiguous submission automatically.

If the launcher died, inspect the task, ensure the old worker is stopped and wait until `recoverAfter` (Unix milliseconds). Then use the operator command.

```sh
operator_call task_recover "{\"id\":\"$id\",\"operation\":\"recover-review-1\"}"
```

Recovery before submission yields a failed task. After the submission boundary it yields `unknown`. It never dispatches a replacement, reconnects to a native thread or proves a remote process has stopped. Check [the state contract](contract.md) before choosing any follow-up.

## Reproduce the wire test

From a checkout with a separately installed CLI, run `node scripts/verify-codex.js "$(command -v codex)"`. This optional check requires permission to bind one temporary loopback port. It runs the real app-server with an in-process synthetic Responses endpoint and checks a successful turn, a second process resuming the same thread with the prior question and answer, confirmed interruption, a 401 rejection and replay without a second submission. No model is used. The regular test suite needs neither network sockets nor Codex.
