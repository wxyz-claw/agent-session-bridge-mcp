# Local Codex sessions

Use this driver for a bounded coding question such as reviewing a snippet, explaining a failing assertion or comparing two proposed changes. Supply the necessary context in the prompt. The runtime starts in an empty directory dedicated to the session. Configured projects restrict the workspace label. Only the operator can add a file to the prompt.

## Requirements

1. Install a trusted official [Codex CLI](https://github.com/openai/codex/releases/tag/rust-v0.173.0) separately. The Linux interoperability workflow pins CLI **0.173.0** and checks its release digest before execution. The CLI labels App Server experimental. Use exactly that version for a dedicated login. Other builds in local mode must meet the runtime checks.
2. Choose [a dedicated login](#dedicated-login) or, for the default local route, run a trusted local server implementing streamed `POST /v1/responses`. The [Codex provider configuration guide](https://developers.openai.com/codex/config-advanced/) documents this interface. For example, a local [Ollama installation supporting Responses](https://docs.ollama.com/api/openai-compatibility) normally listens on port 11434. Choose an already installed local model that supports the requests your Codex version sends. Ensure the server stays local and does not proxy requests or use cloud models. Server compatibility and model quality vary.
3. Use an isolated, trusted machine or container with no sensitive projects, managed integrations or personal data. Review [the security boundary](../SECURITY.md). Verify the CLI path yourself. Never accept an executable path or endpoint from a tool call.

In local mode the driver sets a custom provider URL of `http://127.0.0.1:PORT/v1`, with an operator-selected port from 1024 through 65535. It supplies no key, OAuth flow, saved identity, cookie or subscription. A service requiring authentication is unsupported. A refusal may surface as `turn_failed`. Resolve it by choosing a supported local endpoint. Do not paste credentials into prompts. Check your model license and server terms.

## Dedicated login

This optional route uses the built-in OpenAI provider and the operator's own [official CLI authentication](https://developers.openai.com/codex/auth/). Use it only where the account holder, organization and provider permit it. The bridge does not grant account access or provide a hosted proxy. No API keys, token imports, custom endpoints or login commands are accepted through MCP. Never use another person's account. If your policy requires settings this mode rejects, leave them intact and do not use the integration.

Follow [the setup commands](../README.md#use-a-dedicated-chatgpt-login). Assign one canonical, private, owner-only directory (mode 0700) to one account, workspace and project. It must be separate from the state and repository, outside the everyday CLI profile and free of symlinks, remote enrollments, custom instructions, hooks, dotenv files and configuration. Use an absolute physical path, for example the result of `pwd -P` inside that directory. Use `CODEX_HOME` only on the official login command. Do not change sign-in or run other clients against this directory while the bridge uses it.

`check-login` uses the [App Server](https://developers.openai.com/codex/app-server/) over stdio. It checks the version before providing the selected path, checks effective configuration, then requests [account metadata](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L584-L604) with `refreshToken: false`. The CLI can independently refresh its own login and make service requests. The bridge never opens the credential store. The first successful check writes only a random salt and identity digest to `login-binding.json` in private state. It checks the user ID (email fallback) and workspace display name when supplied. Missing or identical display names cannot distinguish all workspaces. This is a change detector. Keep the same account and workspace for the life of the project.

| Result | Next step |
| --- | --- |
| `check_login_first` | Run `check-login --state DIR` before starting the host. Restart a host started too early. |
| `chatgpt_login_required` | Check the dedicated login yourself with the official CLI. An empty or API-key login cannot submit. |
| `login_changed`, `account_identity_unavailable` | Stop. Inspect the selected login separately. For a different account or workspace, use a new dedicated directory, bridge state and new sessions. Never delete the binding to reuse history. |
| `unsupported_cli`, `unexpected_config`, `unsafe_chatgpt_home` | Check the pinned version, paths, directory permissions and managed policies. Prefer an eligible dedicated installation. Never remove organizational safeguards to make this work. |

For every launch the adapter checks the current identity before opening a thread or reading history and again before submitting. A changed login after submission can leave the outcome unknown. There is no automatic fallback to another provider. The online provider can receive approved text, attachments, prior context and CLI-generated instructions or metadata. Usage limits and charges can apply. An empty model selection lets the official CLI choose. For a fixed model use `--default-model MODEL` at setup and review any explicit override.

Online projects keep native thread history and login state together in the dedicated CLI home, separate from the bridge database. Preserve both locations. To retire the login, settle outstanding work and close clients first. Verify the dedicated path and account, then, only if you intend to sign it out, use the official `CODEX_HOME="$login_dir" "$codex_bin" logout`. Signing out does not erase the history.

## Probe without submitting work

Use the values of `bin` and `state` from the [consumer installation](../README.md#install-from-the-reviewed-source).

```sh
codex_bin="$(command -v codex)"
"$bin" probe local-test --codex "$codex_bin"
```

Omit `local-test` to inspect the CLI’s default model. A successful probe returns `ready` with `turnSubmitted: false`. It initializes the real stdio process, checks effective configuration and creates an ephemeral read-only thread. It sends no turn and cannot establish model availability. This probe always uses the local route. For an online project use `check-login` instead.

## Configured projects

Follow [Connect a local project](../README.md#connect-a-local-project). Use a private state directory per project and a trusted local root. The project label is the only workspace this configuration accepts. Multiple host entries need distinct names. Keep the generated command and arguments intact. For configured state, omit `--owner`, `--default-model` and `--codex` on subsequent commands.

```sh
operator_call() { "$bin" call "$1" "$2" --state "$state" --project example; }
operator_call task_list '{}'
id='replace-with-task-id'
operator_call task_status "{\"id\":\"$id\"}"
"$bin" review "$id" --state "$state"
```

The preview contains the exact text for the new turn, selected binary, project, model, local port or online destination, and parent reference. An explicit requested model takes priority over the default. A null model lets the CLI choose. Check prior history with `session_read` before approving any continuation. If necessary, inspect the original session separately. The preview cannot reproduce the entire native transcript or system instructions.

For a trusted text file, append `--file relative/path.js` to **both** preview and approval. Only the operator selects files. The executable re-reads the file and compares a digest of the preview, then submits those exact in-memory bytes as part of the prompt. There is no directory scan. Use a trusted, stable checkout. Do not attach secrets. Inspect the preview, then explicitly choose one action.

```sh
"$bin" approve "$id" --state "$state" --confirm REPLACE_WITH_DIGEST
```

To reject a pending proposal run `"$bin" deny "$id" --state "$state"`. A configured approval launches one turn with a two-minute deadline. A decision and the launch intent are separate durable transitions. If only `approved` is recorded after a crash, confirm the old launcher has exited, review the same input and repeat the same approval. A changed digest cannot dispatch that approved task. Cancel it if necessary. For any later state read status before taking further action.

## Review and run

This lower-level example is only for a separate, unconfigured database created without `init`. Use the same state and owner for both server and terminal. For example, choose a fresh private `state` and launch the host command with `serve --state DIR --owner sample`. Request a task with the host and obtain its UUID. Never point this example at configured state.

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

Check the new prompt, model, parent and original context. For a configured project, preview the new ID and use its new confirmation digest. For unconfigured state use fresh approval and launch keys and the original port. In parallel, the host can call `task_wait` with the new ID and a timeout in milliseconds. If the wait times out, repeat the read. A reconnect to MCP leaves the separate launcher running.

Local sessions have independent Codex homes. Online sessions share the project’s dedicated CLI home and keep independent thread IDs and working directories. The adapter checks `thread/turns/list`, then calls `thread/resume` with the original thread ID. The selected provider may receive previous turns again. Protect the whole state directory. A lost or changed history cannot be reconstructed from the clipped task results.

## Stop or recover

Ask the host to call `task_cancel` with the task ID and a new operation. If a turn may already be running, poll through `cancelling`. A cancellation acknowledgment alone cannot establish that the turn stopped. A successful completion can still win. On a lost reply, check `operation_status`, then `task_status`. Never issue another task to resolve an ambiguous submission automatically.

For a configured project, set the original absolute paths, project label and task ID. The following read does not create missing state.

```sh
"$bin" call task_status "{\"id\":\"$id\"}" --state "$state" --project example
```

If status is `approved`, no launch intent has committed. Once the old launcher is stopped, review again and repeat only the identical approval, or cancel. If status is `preparing`, `active` or `cancelling`, verify the original worker has exited and wait until `recoverAfter` (Unix milliseconds). Then reconcile that launch with a fresh operation key.

```sh
"$bin" call task_recover "{\"id\":\"$id\",\"operation\":\"recover-review-1\"}" \
  --state "$state" --project example
```

For low-level unconfigured state, replace `--project example` in both commands with the original owner flag, for example `--owner sample`.

Recovery before submission yields a failed task. After the submission boundary it yields `unknown`. It never dispatches a replacement, reconnects to a native thread or proves a remote process has stopped. Check [the state contract](contract.md) before choosing any follow-up.

## Reproduce the wire test

From a checkout with a separately installed CLI, run `node scripts/verify-codex.js "$(command -v codex)"`. This optional check requires permission to bind one temporary loopback port. It runs the real app-server with an in-process synthetic Responses endpoint and checks a successful turn, a second process resuming the same thread with the prior question and answer, confirmed interruption, a 401 rejection and replay without a second submission. No model is used. The regular test suite needs neither network sockets nor Codex.

The [native workflow](../.github/workflows/native.yml) also installs a fresh archive, tests a generated MCP host command with one reviewed fixture file and starts two real CLI processes concurrently under the same workspace label. It holds the first synthetic stream open until the second completes, cancels the first and checks that retrying the launch receipts sends no extra requests. To reproduce from the checkout with the separately installed bridge, run `node scripts/verify-parallel.js "$codex_bin" "$bin"`. Use an isolated environment with adequate resources. The same workflow runs `node scripts/verify-no-login.js "$codex_bin" "$bin"` with an empty isolated login directory. It expects two successive signed-out checks to fail before a turn. Successful login responses are covered only by a subprocess double. These tests cannot measure real inference quality, speed or account access.
