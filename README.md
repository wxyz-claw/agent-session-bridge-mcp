# Agent Session Bridge MCP

Delegate a code review from an MCP host, approve the exact prompt in a terminal, and return later to read the answer or ask a follow-up. Two reviews of the same project can run independently. Cancelling one targets its own native turn.

**Local release candidate 0.3.0-rc.4** · Linux or macOS · Node.js 24.14+ with built-in SQLite · MCP stdio · MIT

The server runs on your machine. It needs no hosted gateway or npm registry packages. The offline self-test needs no model. Real turns use your separately installed [Codex CLI](https://github.com/openai/codex/releases/tag/rust-v0.173.0) with either a **keyless local Responses server** (default) or an **explicitly selected CLI-managed ChatGPT login** (experimental). The second option needs no local model. It sends approved text and prior context online. The bridge provides text review only, with no project editing tools.

## Install and test

Use a terminal with Git and Node.js on your PATH. Pick a new application directory. These commands leave existing installations alone.

```sh
app="$HOME/agent-session-bridge-rc4"
git clone --depth 1 https://github.com/wxyz-claw/agent-session-bridge-mcp.git "$app"
git -C "$app" rev-parse HEAD
bin="$app/src/cli.js"
"$bin" --version
"$bin" self-test
```

Record the commit for rollback. To reproduce a particular build, use a full clone and `git -C "$app" switch --detach REVIEWED_COMMIT` before running it. No build step is required. A successful self-test prints `"result": "pass"`. It starts the real stdio server with temporary state, submits a simulation, checks that the host cannot approve it, approves locally, reconnects and checks the original receipt. A SQLite warning on stderr is harmless.

## Connect a local project

Choose **one** route below. Check [runtime requirements](docs/codex.md#requirements) and [security](SECURITY.md). Use an existing, trusted project as `root` and a new private `state` directory outside it. Its parent must exist. Keep separate state for each project and route.

### Use a dedicated ChatGPT login

Only use this option if your account and organization allow this use of Codex CLI **0.173.0**. Your usage limits, provider terms and any charges apply. Check the location and version of your official executable first.

```sh
root="$HOME/example-project"
state="$HOME/.agent-session-online"
login_dir="$HOME/.agent-session-codex"
codex_bin="$(command -v codex)"
"$codex_bin" --version
```

If you already have a [dedicated CLI home](docs/codex.md#dedicated-login) signed in through ChatGPT, set `login_dir` to that absolute path and skip this next block. Otherwise, from a trusted directory outside any checkout, create a fresh private directory and sign in yourself through the official CLI. Use the command-scoped setting shown here. Never export it globally, copy login files, or point the bridge at your daily CLI profile.

```sh
mkdir -m 700 "$login_dir" &&
  CODEX_HOME="$login_dir" "$codex_bin" login
```

Configure the bridge and bind this project to the current CLI login before connecting your host.

```sh
"$bin" init --state "$state" --project example --root "$root" \
  --codex "$codex_bin" --chatgpt-home "$login_dir"
"$bin" check-login --state "$state"
```

Look for `"state": "ready"` and `"turnSubmitted": false`. The check starts the official CLI and can use the network. It creates no thread and sends no turn. Only the CLI manages credentials. A successful check saves a private salted identity fingerprint and cannot prove model access. See [login errors and limitations](docs/codex.md#dedicated-login) if it fails. Continue at [Connect the host](#connect-the-host).

### Use a local model instead

Install a compatible official CLI and start a trusted keyless local server. Use an already available **local** model and the service's port. The example assumes 11434.

```sh
root="$HOME/example-project"
model="replace-with-your-local-model"
codex_bin="$(command -v codex)"
state="$HOME/.agent-session-example"
"$bin" probe "$model" --codex "$codex_bin"
"$bin" init --state "$state" --project example --root "$root" \
  --codex "$codex_bin" --default-model "$model" --port 11434
```

The local probe checks the native protocol without sending a turn. It cannot establish model access.

### Connect the host

Copy the JSON printed by `init` into your host's local MCP configuration, merging its `mcpServers` entry with any others. Adjust the outer key if necessary. The command and arguments use absolute paths. Restart your host and check that it lists nine tools. To print the same configuration later, run `"$bin" config --state "$state"`.

For another project, repeat setup with a different label and state directory and give each entry a distinct name in your host. The host starts the server over stdio. No HTTP listener or background service is needed. The project alias limits proposals to `example`. The runtime starts in an empty working directory. Only the local operator can attach one selected file as text at approval time.

## Review a task

Ask the host to call `task_start` with this input. Use a fresh operation key for each new request.

```json
{
  "operation": "review-1",
  "workspace": "example",
  "driver": "codex",
  "input": "Review the supplied function for empty input and propose one test."
}
```

The host gets a pending task. In your terminal, substitute its UUID and a **non-sensitive** project-relative UTF-8 file (up to 16 KiB). Omit `--file` from both commands to review just the prompt.

```sh
id="replace-with-task-uuid"
"$bin" review "$id" --state "$state" --file src/example.js
```

Check the full text, project, model, destination (local port or online provider and login directory), CLI and any prior turn. Treat the text as untrusted. If you agree, copy the `confirm` digest from that preview. The following command submits one turn and waits for it to settle.

```sh
"$bin" approve "$id" --state "$state" --file src/example.js --confirm REPLACE_WITH_DIGEST
```

Check `current.state` in the output. A successful command may still report a failed or unknown turn. The original launch receipt's `task.state` stays at `preparing`. If you see `check_task_status` or lose a reply, read `task_status` for that ID before doing anything else. Never repeat a submission to resolve an uncertain result.

To refuse instead, use `"$bin" deny "$id" --state "$state"`. A changed file requires another review. The model can repeat file contents back to the host. No automatic approvals, shell access or project writes are provided.

| In the MCP host | What to send |
| --- | --- |
| Check or wait | `task_status` or `task_wait` with `id`. A wait timeout leaves the task running. |
| Read a session | `session_read` with any task ID as `id`. Use `latestId` for the next turn. |
| Follow up | `task_continue` with `id`, a new `operation` and `input`. Review and approve the new task separately. |
| Start an independent review | `task_start` again with a different operation. Launch it from another terminal. |
| Interrupt | `task_cancel` with `id` and a fresh `operation`. Check the terminal state. Completion may win. |
| Reconnect | `task_list` with `{}` or `operation_status` with `{"operation":"review-1"}`, then `task_status`. Never replay an uncertain submission. |

SQLite receipts and native session history survive an MCP reconnect. Keep the approval terminal open during a turn. If it dies, use [recovery](docs/codex.md#stop-or-recover). The [contract](docs/contract.md) covers pagination, deadlines, persistence and ownership.

## Upgrade, roll back or uninstall

Keep application files separate from private state. Stop new proposals, settle active work, quit the host and close launchers. Back up the complete state directory privately, including native session folders. Never commit it. Online projects keep native threads in the dedicated CLI home. Keep it in place and never copy its credentials into a bridge backup.

Install the next reviewed version alongside the old one and run its self-test. For a configured project, run the new executable's `config --state` with the **same absolute state directory**, replace the host entry, restart and verify a known receipt. Do not run `init` again. This release uses SQLite schema 3. Local rc.3 profiles remain compatible. Online profiles require rc.4 or a compatible later version. Existing unconfigured rc.2 installations can keep using their original command, state and owner. Use a fresh directory for the new project workflow.

To roll back, stop clients and point the host at the prior compatible binary with the latest state. A version predating project approval cannot enforce this workflow. Do not use it to launch configured tasks. Never restore a stale database over newer receipts. To uninstall, remove the host entry and the dedicated application directory. Retain the private state until all outstanding outcomes are accounted for. Removing it permanently discards receipts and any local threads in that store. For online use, the separate CLI login and history remain under your control. If retiring the dedicated login, verify its path and follow [CLI sign-out guidance](docs/codex.md#dedicated-login).

## What is shared?

The [control core](core/README.md) is a small library of rules for retry identity, evidence, recovery, ownership, session updates and concurrency. It has no server or storage of its own. This package includes the core, MCP server, SQLite storage, operator commands and native adapter together. You install only the application.

The project supports [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) with application-level tools. It implements neither ACP nor the optional MCP Tasks extension. The [native interoperability workflow](.github/workflows/native.yml) exercises two official CLI 0.173.0 processes, independent cancellation and cold resume against synthetic local replies on Linux x64. CI also tests the official CLI with an empty login directory. Successful account responses are simulated. Real signed-in execution, inference, model quality and latency remain unverified. This independent project is compatible with Codex CLI and is not affiliated with or endorsed by OpenAI.

## Install from the reviewed source

As an alternative to running the checkout, pack and install in a new, private consumer directory. From the directory containing package.json, run the following commands.

```sh
work="$(mktemp -d "$HOME/bridge-XXXXXXXX")"
archive="$(npm pack --offline --ignore-scripts --silent --pack-destination "$work")"
mkdir "$work/app"
printf '{"name":"example","private":true}\n' > "$work/app/package.json"
npm install --prefix "$work/app" --offline --ignore-scripts --no-audit --no-fund "$work/$archive"
bin="$work/app/node_modules/.bin/agent-session-bridge-mcp"
"$bin" self-test
```

## Exercise receipts without a model

Use a separate temporary store for this simulation. Inspect the result before deciding.

```sh
sample_state="$(mktemp -d)"
bridge_sample_call() { "$bin" call "$1" "$2" --state "$sample_state" --owner sample; }
receipt=$(bridge_sample_call task_start '{"operation":"request-1","driver":"echo","workspace":"docs","input":"hello"}')
id=$(node -p 'JSON.parse(process.argv[1]).task.id' "$receipt")
bridge_sample_call task_status "{\"id\":\"$id\"}"
```

```sh
bridge_sample_call task_decide "{\"id\":\"$id\",\"operation\":\"approve-1\",\"decision\":\"approve\"}"
bridge_sample_call task_step "{\"id\":\"$id\",\"operation\":\"step-1\"}"
bridge_sample_call operation_status '{"operation":"request-1"}'
bridge_sample_call task_status "{\"id\":\"$id\"}"
```

The original receipt still shows `pending`. Current status shows `completed` with result `hello`. See the [contract](docs/contract.md) for idempotency, concurrency, timeouts and recovery. Check [security and data handling](SECURITY.md) before using real input.

## Verify from source

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run bench
npm run core:check
npm run smoke
```

The tests use synthetic subprocesses. The benchmark checks fixed amounts of simulation work and reports five warm samples. The smoke test packs and installs into a fresh empty consumer. The server uses the [control core](core/README.md) directly. Its version is independent of the CLI. Use `node scripts/pack-core.js /absolute/output/directory` from source to build the shared archive with its license. From source, see `docs/decisions.md` for the regression map and `CONTRIBUTING.md` for development guidelines. [MIT license](LICENSE).
